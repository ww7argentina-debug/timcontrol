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
	AdapterIdx        int
	OutputIdx         int
	SrcWidth          int
	SrcHeight         int
	DstWidth          int // 0 or equal to SrcWidth for pure zero-copy native resolution
	DstHeight         int
	MonitorRefreshHz  int // Actual monitor hardware refresh rate (0 = unknown); prevents useless duplicate-frame flooding!
	FPS               int
	BitrateKbps       int
	PreferHEVC        bool
	DisableAMFCapture bool // Force ddagrab->nv12 fallback when vsrc_amf fails on virtual/unusual displays
}

// DirectVideoStream wraps a persistent zero-copy GPU capture -> hardware encoder stream.
type DirectVideoStream struct {
	width          int
	height         int
	fps            int
	bitrateKbps    int
	encoderName    string
	hevc           bool
	usesAMFCapture bool

	cmd     *exec.Cmd
	stdout  io.ReadCloser
	stderr  *tailBuffer
	outCh   chan H264Unit
	closeCh chan struct{}
	once    sync.Once
}

type directVideoSpec struct {
	Args           []string
	OutWidth       int
	OutHeight      int
	FPS            int
	BitrateKbps    int
	UsesAMFCapture bool
}

func buildDirectVideoArgs(opts DirectVideoOptions, enc string, useHEVC bool, hasAMFCapture bool) directVideoSpec {
	fps := opts.FPS
	if fps <= 0 {
		fps = 60
	}
	if fps > 144 {
		fps = 144
	}
	// Never capture & duplicate faster than the physical monitor's actual refresh rate!
	// E.g. on a 59/60Hz 4K monitor, capturing at 120fps with dup_frames=1 only wastes 2x bandwidth,
	// AES-GCM CPU, Electron IPC, and Mac GPU draws with zero extra real frames.
	if monHz := NormalizeMonitorRefreshHz(opts.MonitorRefreshHz); monHz >= 30 && fps > monHz {
		fps = monHz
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

	// For H.264, strictly stay inside Level 5.2 (4K@60fps, 1440p@120fps, 1080p@144fps) so Apple
	// VideoToolbox hardware decoding NEVER rejects Level 6.0 (avc1.64003C) and drops to JPEG!
	// HEVC (H.265) Level 5.2 natively supports 4K@120fps.
	if !useHEVC {
		fps = ClampH264Level52FPS(outW, outH, fps)
	}

	isNVENC := enc == "h264_nvenc" || enc == "hevc_nvenc"
	isAMF := enc == "h264_amf" || enc == "hevc_amf"
	useAMFCap := isAMF && hasAMFCapture && !opts.DisableAMFCapture

	// Tight anti-burst VBV leaky bucket (200ms window, capped at 3500k = ~437 KB) prevents
	// 1-second IDR keyframes from dumping megabyte bursts into Wi-Fi AP TX queues!
	bufSize := bitrate / 5
	if bufSize < 800 {
		bufSize = 800
	}
	if bufSize > 3500 {
		bufSize = 3500
	}
	if bufSize > bitrate {
		bufSize = bitrate
	}
	maxRate := bitrate * 11 / 10
	if maxRate < bitrate+200 {
		maxRate = bitrate + 200
	}

	var args []string
	if useAMFCap {
		// 100% pure AMD GPU VRAM zero-copy: vsrc_amf -> vpp_amf (hardware scale + BGRA->NV12) -> h264_amf/hevc_amf!
		// Directly avoids ddagrab D3D11 BGRA -> AMF SubmitInput() error 18 (AMF_DIRECTX_FAILED) on RDNA/RDNA4!
		vppSpec := "vpp_amf=format=nv12"
		if needScale {
			vppSpec = fmt.Sprintf("vpp_amf=w=%d:h=%d:format=nv12", outW, outH)
		}
		filterGraph := fmt.Sprintf("vsrc_amf=monitor_index=%d:framerate=%d:capture_mode=keep_framerate,%s", opts.OutputIdx, fps, vppSpec)
		args = []string{
			"-hide_banner", "-loglevel", "error",
			"-init_hw_device", "amf=amf",
			"-filter_hw_device", "amf",
			"-filter_complex", filterGraph,
		}
	} else {
		// dup_frames=1 keeps a steady D3D11 VRAM cadence (zero CPU cost: reuses existing VRAM texture,
		// static 4K60 P-frames are only ~30KB/s); output_fmt=bgra:allow_fallback=1 cleanly handles HDR displays!
		ddaSpec := fmt.Sprintf("ddagrab=output_idx=%d:framerate=%d:draw_mouse=1:output_fmt=bgra:allow_fallback=1:dup_frames=1", opts.OutputIdx, fps)
		var filterGraph string
		switch {
		case isNVENC && !needScale:
			// 100% pure NVIDIA GPU VRAM zero-copy: ddagrab (D3D11 BGRA) -> NVENC hardware RGB->YUV420 + encode!
			filterGraph = ddaSpec
		case isNVENC && needScale:
			filterGraph = fmt.Sprintf("%s,hwdownload,format=bgra,scale=%d:%d:flags=fast_bilinear", ddaSpec, outW, outH)
		case isAMF && !needScale:
			// Fallback for older FFmpeg without vsrc_amf (or virtual displays): convert BGRA -> NV12 before AMF
			// so AMD AMF never hits SubmitInput() error 18 (AMF_DIRECTX_FAILED).
			filterGraph = fmt.Sprintf("%s,hwdownload,format=bgra,format=nv12", ddaSpec)
		case isAMF && needScale:
			filterGraph = fmt.Sprintf("%s,hwdownload,format=bgra,scale=%d:%d:flags=fast_bilinear,format=nv12", ddaSpec, outW, outH)
		case needScale:
			filterGraph = fmt.Sprintf("%s,hwdownload,format=bgra,scale=%d:%d:flags=fast_bilinear,format=yuv420p", ddaSpec, outW, outH)
		default:
			// Native resolution for encoders that require system-memory yuv420p (QSV / MF / libx264)
			filterGraph = fmt.Sprintf("%s,hwdownload,format=bgra,format=yuv420p", ddaSpec)
		}
		args = []string{
			"-hide_banner", "-loglevel", "error",
			"-init_hw_device", fmt.Sprintf("d3d11va=d3d:%d", opts.AdapterIdx),
			"-filter_hw_device", "d3d",
			"-filter_complex", filterGraph,
		}
	}

	gopFrames := fps
	if isAMF {
		// Under -usage ultralowlatency, AMD AMF turns regular -g keyframes into non-IDR NAL_1 frames;
		// using -force_key_frames every 1s with -forced_idr 1 guarantees exact 1s true IDR (NAL_5) cadence
		// while setting -g to 2*fps avoids double-keyframe bursts!
		gopFrames = fps * 2
	}

	args = append(args,
		"-an",
		"-c:v", enc,
		"-colorspace", "bt709",
		"-color_primaries", "bt709",
		"-color_trc", "bt709",
		"-g", strconv.Itoa(gopFrames),
	)
	if enc != "hevc_amf" {
		args = append(args, "-bf", "0")
	}
	args = append(args,
		"-b:v", fmt.Sprintf("%dk", bitrate),
		"-maxrate", fmt.Sprintf("%dk", maxRate),
		"-bufsize", fmt.Sprintf("%dk", bufSize),
	)
	if enc == "h264_nvenc" || enc == "h264_amf" {
		args = append(args, "-level:v", "5.2")
	}
	if enc == "h264_amf" {
		args = append(args, "-header_spacing", strconv.Itoa(fps))
	}
	if isAMF {
		args = append(args, "-force_key_frames", "expr:gte(t,n_forced*1)")
	}
	args = append(args, encoderExtraArgs(enc)...)
	outFmt := "h264"
	if useHEVC {
		outFmt = "hevc"
	}
	args = append(args, "-flush_packets", "1", "-f", outFmt, "pipe:1")

	return directVideoSpec{
		Args:           args,
		OutWidth:       outW,
		OutHeight:      outH,
		FPS:            fps,
		BitrateKbps:    bitrate,
		UsesAMFCapture: useAMFCap,
	}
}

// NewDirectVideoStream spawns an ultra-low-latency Windows zero-copy GPU capture & encode stream.
// At native resolution on NVIDIA NVENC (ddagrab D3D11) and AMD AMF (vsrc_amf -> vpp_amf), frames stay
// 100% inside GPU VRAM from capture through H.264/HEVC encoding (0 CPU pixel copies, 60~144fps at ~0% CPU!).
func NewDirectVideoStream(opts DirectVideoOptions) (*DirectVideoStream, error) {
	hasDDA := ProbeDDAGrab()
	hasAMFCap := ProbeAMFCapture()
	if !hasDDA && !hasAMFCap {
		return nil, fmt.Errorf("ffmpeg ddagrab/vsrc_amf capture filter unavailable")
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

	isAMF := enc == "h264_amf" || enc == "hevc_amf"
	if !hasDDA && (!isAMF || !hasAMFCap || opts.DisableAMFCapture) {
		return nil, fmt.Errorf("ffmpeg ddagrab filter unavailable")
	}

	spec := buildDirectVideoArgs(opts, enc, useHEVC, hasAMFCap)

	cmd := exec.Command(ffPath, spec.Args...)
	hideConsoleWindow(cmd)
	stderrTail := &tailBuffer{max: 1024}
	cmd.Stderr = stderrTail
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		_ = stdout.Close()
		return nil, err
	}

	s := &DirectVideoStream{
		width:          spec.OutWidth,
		height:         spec.OutHeight,
		fps:            spec.FPS,
		bitrateKbps:    spec.BitrateKbps,
		encoderName:    enc,
		hevc:           useHEVC,
		usesAMFCapture: spec.UsesAMFCapture,
		cmd:            cmd,
		stdout:         stdout,
		stderr:         stderrTail,
		outCh:          make(chan H264Unit, 16),
		closeCh:        make(chan struct{}),
	}
	go readAnnexBLoop(s.stdout, s.outCh, s.closeCh, useHEVC)
	return s, nil
}

func (s *DirectVideoStream) Width() int              { return s.width }
func (s *DirectVideoStream) Height() int             { return s.height }
func (s *DirectVideoStream) FPS() int                { return s.fps }
func (s *DirectVideoStream) Encoder() string         { return s.encoderName }
func (s *DirectVideoStream) IsHEVC() bool            { return s.hevc }
func (s *DirectVideoStream) UsesAMFCapture() bool    { return s.usesAMFCapture }
func (s *DirectVideoStream) Frames() <-chan H264Unit { return s.outCh }
func (s *DirectVideoStream) StderrTail() string {
	if s.stderr == nil {
		return ""
	}
	return s.stderr.String()
}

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
