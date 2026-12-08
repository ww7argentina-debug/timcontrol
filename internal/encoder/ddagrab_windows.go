//go:build windows

package encoder

import (
	"fmt"
	"io"
	"os/exec"
	"strconv"
	"sync"
)

// DirectVideoOptions configures a Windows zero-copy GPU capture+encode FFmpeg pipeline
// using DXGI Desktop Duplication (ddagrab) -> D3D11 VRAM -> NVENC/AMF/QSV.
type DirectVideoOptions struct {
	AdapterIdx  int
	OutputIdx   int
	SrcWidth    int
	SrcHeight   int
	DstWidth    int // 0 or equal to SrcWidth for pure zero-copy native resolution
	DstHeight   int
	FPS         int
	BitrateKbps int
	PreferHEVC  bool
}

// DirectVideoStream wraps a persistent zero-copy ddagrab -> GPU hardware encoder stream.
type DirectVideoStream struct {
	width       int
	height      int
	fps         int
	bitrateKbps int
	encoderName string
	hevc        bool

	cmd     *exec.Cmd
	stdout  io.ReadCloser
	outCh   chan H264Unit
	closeCh chan struct{}
	once    sync.Once
}

// NewDirectVideoStream spawns an ultra-low-latency Windows zero-copy GPU capture & encode stream.
// At native resolution on NVIDIA NVENC / AMD AMF, frames stay 100% inside GPU VRAM from DXGI capture
// through H.264/HEVC encoding (0 CPU pixel copies, 0 RAM readback, 60~144fps at ~0% CPU!).
func NewDirectVideoStream(opts DirectVideoOptions) (*DirectVideoStream, error) {
	if !ProbeDDAGrab() {
		return nil, fmt.Errorf("ffmpeg ddagrab filter unavailable")
	}

	var enc string
	useHEVC := false
	if opts.PreferHEVC {
		if ok, hevcEnc := ProbeHEVC(); ok && hevcEnc != "" {
			enc = hevcEnc
			useHEVC = true
		}
	}
	if enc == "" {
		ok, h264Enc := ProbeH264()
		if !ok || h264Enc == "" {
			return nil, fmt.Errorf("no hardware video encoder available")
		}
		enc = h264Enc
	}

	probeMu.Lock()
	ffPath := cachedFFmpeg
	probeMu.Unlock()
	if ffPath == "" {
		return nil, fmt.Errorf("ffmpeg path missing")
	}

	fps := opts.FPS
	if fps <= 0 {
		fps = 60
	}
	if fps > 144 {
		fps = 144
	}
	bitrate := opts.BitrateKbps
	if bitrate <= 0 {
		bitrate = 15000
	}

	outW := opts.DstWidth
	outH := opts.DstHeight
	if outW <= 0 || outH <= 0 {
		outW = opts.SrcWidth
		outH = opts.SrcHeight
	}
	outW &= ^1
	outH &= ^1
	needScale := opts.SrcWidth > 0 && opts.SrcHeight > 0 && outW > 0 && outH > 0 &&
		(outW != (opts.SrcWidth&^1) || outH != (opts.SrcHeight&^1))

	supportsDirectD3D11 := enc == "h264_nvenc" || enc == "hevc_nvenc" || enc == "h264_amf" || enc == "hevc_amf"
	supportsDirectBGRA := supportsDirectD3D11

	// dup_frames=1 keeps a steady 60/120fps D3D11 VRAM cadence (zero CPU cost: reuses existing VRAM
	// texture pointer, static P-skip frames are ~200B) so NVENC never stalls on a static desktop!
	ddaSpec := fmt.Sprintf("ddagrab=output_idx=%d:framerate=%d:draw_mouse=1:dup_frames=1", opts.OutputIdx, fps)
	filterGraph := ddaSpec
	if !needScale && supportsDirectD3D11 {
		// 100% pure GPU VRAM zero-copy: ddagrab (D3D11 BGRA) -> NVENC/AMF hardware RGB->YUV420 + encode!
		filterGraph = ddaSpec
	} else if needScale {
		if supportsDirectBGRA {
			filterGraph = fmt.Sprintf("%s,hwdownload,format=bgra,scale=%d:%d:flags=fast_bilinear", ddaSpec, outW, outH)
		} else {
			filterGraph = fmt.Sprintf("%s,hwdownload,format=bgra,scale=%d:%d:flags=fast_bilinear,format=yuv420p", ddaSpec, outW, outH)
		}
	} else {
		// Native resolution for encoders that require system-memory yuv420p (QSV / MF / libx264)
		filterGraph = fmt.Sprintf("%s,hwdownload,format=bgra,format=yuv420p", ddaSpec)
	}

	args := []string{
		"-hide_banner", "-loglevel", "error",
		"-init_hw_device", fmt.Sprintf("d3d11va=d3d:%d", opts.AdapterIdx),
		"-filter_hw_device", "d3d",
		"-filter_complex", filterGraph,
		"-an",
		"-c:v", enc,
		"-colorspace", "bt709",
		"-color_primaries", "bt709",
		"-color_trc", "bt709",
		"-g", strconv.Itoa(fps * 2),
		"-bf", "0",
		"-b:v", fmt.Sprintf("%dk", bitrate),
		"-maxrate", fmt.Sprintf("%dk", bitrate*3/2),
		"-bufsize", fmt.Sprintf("%dk", bitrate),
	}
	args = append(args, encoderExtraArgs(enc)...)
	outFmt := "h264"
	if useHEVC {
		outFmt = "hevc"
	}
	args = append(args, "-flush_packets", "1", "-f", outFmt, "pipe:1")

	cmd := exec.Command(ffPath, args...)
	hideConsoleWindow(cmd)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		_ = stdout.Close()
		return nil, err
	}

	s := &DirectVideoStream{
		width:       outW,
		height:      outH,
		fps:         fps,
		bitrateKbps: bitrate,
		encoderName: enc,
		hevc:        useHEVC,
		cmd:         cmd,
		stdout:      stdout,
		outCh:       make(chan H264Unit, 16),
		closeCh:     make(chan struct{}),
	}
	go readAnnexBLoop(s.stdout, s.outCh, s.closeCh, useHEVC)
	return s, nil
}

func (s *DirectVideoStream) Width() int              { return s.width }
func (s *DirectVideoStream) Height() int             { return s.height }
func (s *DirectVideoStream) Encoder() string         { return s.encoderName }
func (s *DirectVideoStream) IsHEVC() bool            { return s.hevc }
func (s *DirectVideoStream) Frames() <-chan H264Unit { return s.outCh }

func (s *DirectVideoStream) Close() error {
	s.once.Do(func() {
		close(s.closeCh)
		_ = s.stdout.Close()
		if s.cmd.Process != nil {
			_ = s.cmd.Process.Kill()
		}
		_ = s.cmd.Wait()
	})
	return nil
}
