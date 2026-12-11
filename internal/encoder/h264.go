package encoder

import (
	"bufio"
	"bytes"
	"fmt"
	"image"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	probeMu           sync.Mutex
	cachedFFmpeg      string
	cachedEncoder     string
	lastProbeMiss     time.Time
	cachedHEVCEncoder string
	hevcProbed        bool
	cachedDDAGrab     bool
	ddaGrabProbed     bool
	cachedAMFCapture  bool
	amfCaptureProbed  bool
	cachedX11Grab     bool
	x11GrabProbed     bool
)

// tailBuffer keeps the last N bytes written to it (thread-safe) for capturing FFmpeg stderr diagnostics.
type tailBuffer struct {
	mu  sync.Mutex
	buf []byte
	max int
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.buf = append(t.buf, p...)
	if len(t.buf) > t.max {
		t.buf = append(t.buf[:0], t.buf[len(t.buf)-t.max:]...)
	}
	return len(p), nil
}

func (t *tailBuffer) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return strings.TrimSpace(string(bytes.ReplaceAll(t.buf, []byte{'\r'}, []byte{' '})))
}

// findFFmpeg locates ffmpeg in PATH or common system/user install locations so background
// Windows LocalSystem services still discover winget/scoop/ProgramData ffmpeg installations.
func findFFmpeg() string {
	if p, err := exec.LookPath("ffmpeg"); err == nil && p != "" {
		return p
	}
	var candidates []string
	if exe, err := os.Executable(); err == nil {
		dir := filepath.Dir(exe)
		if runtime.GOOS == "windows" {
			candidates = append(candidates,
				filepath.Join(dir, "ffmpeg.exe"),
				filepath.Join(dir, "bin", "ffmpeg.exe"),
			)
		} else {
			candidates = append(candidates, filepath.Join(dir, "ffmpeg"))
		}
	}
	if runtime.GOOS == "windows" {
		candidates = append(candidates,
			`C:\ProgramData\WangControl\ffmpeg.exe`,
			`C:\ProgramData\WangControl\bin\ffmpeg.exe`,
			`C:\ffmpeg\bin\ffmpeg.exe`,
			`C:\Program Files\ffmpeg\bin\ffmpeg.exe`,
			`C:\ProgramData\chocolatey\bin\ffmpeg.exe`,
		)
		for _, pat := range []string{
			`C:\Users\*\AppData\Local\Microsoft\WinGet\Links\ffmpeg.exe`,
			`C:\Users\*\AppData\Local\Microsoft\WinGet\Packages\Gyan.FFmpeg*\*\bin\ffmpeg.exe`,
			`C:\Users\*\scoop\shims\ffmpeg.exe`,
		} {
			if matches, err := filepath.Glob(pat); err == nil {
				candidates = append(candidates, matches...)
			}
		}
	} else {
		candidates = append(candidates, "/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/opt/homebrew/bin/ffmpeg")
	}
	for _, c := range candidates {
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			return c
		}
	}
	return ""
}

// ProbeH264 detects whether ffmpeg and a low-latency H.264 encoder are available on this host.
// Once found it caches permanently; if absent it re-checks at most once per 60s so installing
// ffmpeg takes effect automatically without needing a service restart.
func ProbeH264() (bool, string) {
	probeMu.Lock()
	defer probeMu.Unlock()

	if cachedEncoder != "" && cachedFFmpeg != "" {
		return true, cachedEncoder
	}
	if !lastProbeMiss.IsZero() && time.Since(lastProbeMiss) < 60*time.Second {
		return false, ""
	}

	path := findFFmpeg()
	if path == "" {
		lastProbeMiss = time.Now()
		return false, ""
	}

	probeCmd := exec.Command(path, "-hide_banner", "-encoders")
	hideConsoleWindow(probeCmd)
	out, err := probeCmd.Output()
	if err != nil {
		lastProbeMiss = time.Now()
		return false, ""
	}
	text := string(out)
	var candidates []string
	if runtime.GOOS == "windows" {
		// Prefer discrete hardware encoders first (NVIDIA NVENC, AMD AMF), then Intel QSV, Windows MF, libx264
		candidates = []string{"h264_nvenc", "h264_amf", "h264_qsv", "h264_mf", "libx264"}
	} else {
		// Linux: NVIDIA NVENC, Intel QSV, AMD/Intel VAAPI, then ultrafast libx264
		candidates = []string{"h264_nvenc", "h264_qsv", "h264_vaapi", "libx264"}
	}
	for _, enc := range candidates {
		if bytes.Contains([]byte(text), []byte(" "+enc+" ")) {
			// Quick 1-frame self-test (256x256 satisfies NVENC minimum width >= 145px!)
			if testEncoder(path, enc) {
				cachedFFmpeg = path
				cachedEncoder = enc
				return true, enc
			}
		}
	}
	lastProbeMiss = time.Now()
	return false, ""
}

// HasFFmpeg reports whether an ffmpeg binary is currently discoverable on this host.
func HasFFmpeg() bool {
	return findFFmpeg() != ""
}

// ResetProbeCache clears negative probe throttling so a newly installed ffmpeg binary is
// discovered immediately on the next ProbeH264 call without restarting the agent.
func ResetProbeCache() {
	probeMu.Lock()
	lastProbeMiss = time.Time{}
	hevcProbed = false
	ddaGrabProbed = false
	amfCaptureProbed = false
	x11GrabProbed = false
	probeMu.Unlock()
}

// ProbeHEVC detects whether ffmpeg and a hardware low-latency HEVC (H.265) encoder are available.
// Intentionally hardware-only (never software libx265) so 4K encoding stays at 0% CPU.
func ProbeHEVC() (bool, string) {
	ok, _ := ProbeH264()
	if !ok {
		return false, ""
	}
	probeMu.Lock()
	defer probeMu.Unlock()
	if hevcProbed {
		return cachedHEVCEncoder != "", cachedHEVCEncoder
	}
	hevcProbed = true
	if cachedFFmpeg == "" {
		return false, ""
	}
	probeCmd := exec.Command(cachedFFmpeg, "-hide_banner", "-encoders")
	hideConsoleWindow(probeCmd)
	out, err := probeCmd.Output()
	if err != nil {
		return false, ""
	}
	text := string(out)
	var candidates []string
	if runtime.GOOS == "windows" {
		candidates = []string{"hevc_nvenc", "hevc_amf", "hevc_qsv", "hevc_mf"}
	} else {
		candidates = []string{"hevc_nvenc", "hevc_qsv", "hevc_vaapi"}
	}
	for _, enc := range candidates {
		if bytes.Contains([]byte(text), []byte(" "+enc+" ")) {
			if testEncoder(cachedFFmpeg, enc) {
				cachedHEVCEncoder = enc
				return true, enc
			}
		}
	}
	return false, ""
}

// ProbeDDAGrab reports whether ffmpeg supports Windows zero-copy DXGI Desktop Duplication (ddagrab).
func ProbeDDAGrab() bool {
	if runtime.GOOS != "windows" {
		return false
	}
	ok, _ := ProbeH264()
	if !ok {
		return false
	}
	probeMu.Lock()
	defer probeMu.Unlock()
	if ddaGrabProbed {
		return cachedDDAGrab
	}
	ddaGrabProbed = true
	if cachedFFmpeg == "" {
		return false
	}
	cmd := exec.Command(cachedFFmpeg, "-hide_banner", "-filters")
	hideConsoleWindow(cmd)
	out, err := cmd.Output()
	if err != nil {
		return false
	}
	cachedDDAGrab = bytes.Contains(out, []byte(" ddagrab "))
	cachedAMFCapture = bytes.Contains(out, []byte(" vsrc_amf ")) && bytes.Contains(out, []byte(" vpp_amf "))
	amfCaptureProbed = true
	return cachedDDAGrab
}

// ProbeAMFCapture reports whether ffmpeg supports native AMD AMF zero-copy screen capture
// (vsrc_amf -> vpp_amf=format=nv12 -> h264_amf/hevc_amf), avoiding D3D11 BGRA AMF_DIRECTX_FAILED (error 18).
func ProbeAMFCapture() bool {
	if runtime.GOOS != "windows" {
		return false
	}
	ok, _ := ProbeH264()
	if !ok {
		return false
	}
	probeMu.Lock()
	defer probeMu.Unlock()
	if amfCaptureProbed {
		return cachedAMFCapture
	}
	amfCaptureProbed = true
	if cachedFFmpeg == "" {
		return false
	}
	cmd := exec.Command(cachedFFmpeg, "-hide_banner", "-filters")
	hideConsoleWindow(cmd)
	out, err := cmd.Output()
	if err != nil {
		return false
	}
	cachedAMFCapture = bytes.Contains(out, []byte(" vsrc_amf ")) && bytes.Contains(out, []byte(" vpp_amf "))
	if !ddaGrabProbed {
		cachedDDAGrab = bytes.Contains(out, []byte(" ddagrab "))
		ddaGrabProbed = true
	}
	return cachedAMFCapture
}

// ProbeX11Grab reports whether ffmpeg supports Linux X11 MIT-SHM direct screen capture (x11grab).
func ProbeX11Grab() bool {
	if runtime.GOOS != "linux" {
		return false
	}
	ok, _ := ProbeH264()
	if !ok {
		return false
	}
	probeMu.Lock()
	defer probeMu.Unlock()
	if x11GrabProbed {
		return cachedX11Grab
	}
	x11GrabProbed = true
	if cachedFFmpeg == "" {
		return false
	}
	for _, flag := range []string{"-devices", "-demuxers"} {
		cmd := exec.Command(cachedFFmpeg, "-hide_banner", flag)
		hideConsoleWindow(cmd)
		out, err := cmd.Output()
		if err == nil && bytes.Contains(out, []byte(" x11grab")) {
			cachedX11Grab = true
			return true
		}
	}
	cachedX11Grab = false
	return false
}

// NormalizeMonitorRefreshHz rounds common NTSC/fractional Windows monitor refresh rates
// (e.g. 59.94Hz reported as 59, 119.88Hz as 119, 143.9Hz as 143) to clean integer streaming targets.
func NormalizeMonitorRefreshHz(hz int) int {
	switch {
	case hz <= 0:
		return 0
	case hz >= 58 && hz <= 60:
		return 60
	case hz >= 118 && hz <= 120:
		return 120
	case hz >= 142 && hz <= 144:
		return 144
	case hz >= 163 && hz <= 165:
		return 165
	case hz >= 238 && hz <= 240:
		return 240
	default:
		return hz
	}
}

// ClampH264Level52FPS limits H.264 capture framerate so the bitstream stays strictly within
// H.264 Level 5.2 (max 2,073,600 macroblocks/sec -> 4K@60fps, 1440p@120fps, 1080p@144fps).
// Exceeding Level 5.2 (e.g. 4K@120fps -> Level 6.0 avc1.64003C) breaks Apple VideoToolbox H.264
// hardware decoding on macOS and forces CPU software decode or JPEG fallback.
// HEVC (H.265) Level 5.2 natively supports 4K@120fps and does NOT need this clamp.
func ClampH264Level52FPS(width, height, fps int) int {
	if fps <= 0 {
		fps = 30
	}
	if width <= 0 || height <= 0 {
		return fps
	}
	mbW := (width + 15) / 16
	mbH := (height + 15) / 16
	mbsPerFrame := mbW * mbH
	if mbsPerFrame <= 0 {
		return fps
	}
	const maxMBPerSecL52 = 2073600
	maxFPS := maxMBPerSecL52 / mbsPerFrame
	// Snap 64 (exact 4K L5.2 limit) down to standard 60Hz so NVENC stays firmly inside Level 5.2.
	if maxFPS >= 60 && maxFPS < 75 {
		maxFPS = 60
	}
	if maxFPS < 15 {
		maxFPS = 15
	}
	if fps > maxFPS {
		return maxFPS
	}
	return fps
}

// encoderExtraArgs returns vendor-specific ultra-low-latency H.264/HEVC encoder flags shared by
// ProbeH264/ProbeHEVC self-tests, NewH264Stream, and zero-copy DirectVideoStream.
func encoderExtraArgs(enc string) []string {
	switch enc {
	case "libx264":
		return []string{
			"-preset", "ultrafast",
			"-tune", "zerolatency",
			"-profile:v", "baseline",
			"-x264-params", "repeat-headers=1:annexb=1:bframes=0:aud=1:rc-lookahead=0:sync-lookahead=0:sliced-threads=1",
		}
	case "h264_nvenc":
		return []string{
			"-profile:v", "high",
			"-preset", "p1",
			"-tune", "ull",
			"-zerolatency", "1",
			"-delay", "0",
			"-aud", "1",
			"-forced-idr", "1",
		}
	case "hevc_nvenc":
		return []string{
			"-profile:v", "main",
			"-preset", "p1",
			"-tune", "ull",
			"-zerolatency", "1",
			"-delay", "0",
			"-aud", "1",
			"-forced-idr", "1",
		}
	case "h264_amf":
		// AMD RDNA/RDNA4 (e.g. Radeon RX / AI PRO R9700):
		// - profile high avoids invalid Main+constraint_set5 (avc1.4D0434) rejected by WebCodecs/VideoToolbox
		// - preanalysis 0 + forced_idr 1 + force_key_frames ensures true NAL_5 IDR every 1s under ultralowlatency
		// - async_depth 1 disables AMD's default 16-frame buffering lag
		return []string{
			"-profile:v", "high",
			"-usage", "ultralowlatency",
			"-latency", "1",
			"-quality", "speed",
			"-rc", "vbr_latency",
			"-preencode", "0",
			"-preanalysis", "0",
			"-async_depth", "1",
			"-forced_idr", "1",
			"-aud", "1",
		}
	case "hevc_amf":
		// Note: omit -header_insertion_mode (conflicts with ultralowlatency -> AMF_INVALID_ARG error 5 on RDNA4);
		// annexBAssembler already caches VPS/SPS/PPS and prepends them to every HEVC IDR automatically!
		return []string{
			"-profile:v", "main",
			"-usage", "ultralowlatency",
			"-latency", "1",
			"-quality", "speed",
			"-rc", "vbr_latency",
			"-preencode", "0",
			"-preanalysis", "0",
			"-async_depth", "1",
			"-forced_idr", "1",
			"-aud", "1",
		}
	case "h264_qsv", "hevc_qsv":
		// Intel Quick Sync (iGPU / Arc): disable lookahead and async frame buffering for instant frame emit.
		return []string{
			"-preset", "veryfast",
			"-async_depth", "1",
			"-look_ahead", "0",
			"-forced_idr", "1",
			"-aud", "1",
		}
	case "h264_vaapi", "hevc_vaapi":
		return []string{"-rc_mode", "CBR", "-aud", "1"}
	case "h264_mf", "hevc_mf":
		return []string{"-rate_control", "cbr", "-scenario", "display_remoting"}
	default:
		return nil
	}
}

func testEncoder(ffmpegPath, enc string) bool {
	var args []string
	if enc == "h264_vaapi" || enc == "hevc_vaapi" {
		if _, err := os.Stat("/dev/dri/renderD128"); err != nil {
			return false
		}
		args = []string{
			"-hide_banner", "-loglevel", "error",
			"-vaapi_device", "/dev/dri/renderD128",
			"-f", "lavfi", "-i", "color=c=black:s=640x360:d=0.05:r=20",
			"-frames:v", "1",
			"-vf", "format=nv12,hwupload",
			"-c:v", enc,
			"-b:v", "2000k",
			"-bf", "0",
		}
	} else {
		pixFmt := "yuv420p"
		if enc == "h264_amf" || enc == "hevc_amf" {
			pixFmt = "nv12"
		}
		// 640x360 + explicit bitrate satisfies hardware minimum dimensions & vbr_latency RC constraints (e.g. RDNA4 hevc_amf)
		args = []string{
			"-hide_banner", "-loglevel", "error",
			"-f", "lavfi", "-i", "color=c=black:s=640x360:d=0.05:r=20",
			"-frames:v", "1",
			"-pix_fmt", pixFmt,
			"-c:v", enc,
			"-b:v", "2000k",
		}
		if enc != "hevc_amf" {
			args = append(args, "-bf", "0")
		}
	}
	args = append(args, encoderExtraArgs(enc)...)
	args = append(args, "-f", "null", "-")
	cmd := exec.Command(ffmpegPath, args...)
	hideConsoleWindow(cmd)
	return cmd.Run() == nil
}

// H264Stream wraps a persistent zero-latency ffmpeg H.264 Annex-B encoder.
type H264Stream struct {
	width       int
	height      int
	fps         int
	bitrateKbps int
	encoderName string

	cmd     *exec.Cmd
	stdin   io.WriteCloser
	stdout  io.ReadCloser
	outCh   chan H264Unit
	closeCh chan struct{}
	once    sync.Once
}

type H264Unit struct {
	Data     []byte
	Keyframe bool
	HEVC     bool
}

func NewH264Stream(width, height, fps, bitrateKbps int) (*H264Stream, error) {
	ok, enc := ProbeH264()
	if !ok {
		return nil, fmt.Errorf("no H.264 encoder available")
	}
	// H.264 yuv420p requires even dimensions
	width &= ^1
	height &= ^1
	if width < 64 || height < 64 {
		return nil, fmt.Errorf("frame too small: %dx%d", width, height)
	}
	if fps <= 0 {
		fps = 30
	}
	fps = ClampH264Level52FPS(width, height, fps)
	if bitrateKbps <= 0 {
		bitrateKbps = 2500
	}

	args := []string{"-hide_banner", "-loglevel", "error"}
	if enc == "h264_vaapi" {
		args = append(args, "-vaapi_device", "/dev/dri/renderD128")
	}
	args = append(args,
		"-fflags", "nobuffer",
		"-probesize", "32",
		"-analyzeduration", "0",
		"-f", "rawvideo",
		"-pix_fmt", "rgba",
		"-s", fmt.Sprintf("%dx%d", width, height),
		"-r", strconv.Itoa(fps),
		"-i", "pipe:0",
		"-an",
	)
	if enc == "h264_vaapi" {
		args = append(args, "-vf", "format=nv12,hwupload")
	} else if enc == "h264_amf" {
		// AMD AMF prefers NV12 (raw RGBA can fail with AMF_DIRECTX_FAILED on RDNA/RDNA4 drivers)
		args = append(args, "-pix_fmt", "nv12")
	} else if enc != "h264_nvenc" {
		// NVENC converts RGBA->NV12 in GPU hardware; other encoders expect yuv420p
		args = append(args, "-pix_fmt", "yuv420p")
	}
	bufSize := bitrateKbps / 2
	if bufSize < 1000 {
		bufSize = bitrateKbps
	}
	args = append(args,
		"-c:v", enc,
		"-g", strconv.Itoa(fps*2),
		"-bf", "0",
		"-b:v", fmt.Sprintf("%dk", bitrateKbps),
		"-maxrate", fmt.Sprintf("%dk", bitrateKbps*4/3),
		"-bufsize", fmt.Sprintf("%dk", bufSize),
	)
	if enc == "h264_nvenc" || enc == "h264_amf" {
		args = append(args, "-level:v", "5.2")
	}
	if enc == "h264_amf" {
		args = append(args, "-header_spacing", strconv.Itoa(fps), "-force_key_frames", "expr:gte(t,n_forced*1)")
	}

	args = append(args, encoderExtraArgs(enc)...)
	args = append(args, "-flush_packets", "1", "-f", "h264", "pipe:1")

	cmd := exec.Command(cachedFFmpeg, args...)
	hideConsoleWindow(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		return nil, err
	}

	s := &H264Stream{
		width:       width,
		height:      height,
		fps:         fps,
		bitrateKbps: bitrateKbps,
		encoderName: enc,
		cmd:         cmd,
		stdin:       stdin,
		stdout:      stdout,
		outCh:       make(chan H264Unit, 8),
		closeCh:     make(chan struct{}),
	}
	go s.readLoop()
	return s, nil
}

func (s *H264Stream) Width() int       { return s.width }
func (s *H264Stream) Height() int      { return s.height }
func (s *H264Stream) BitrateKbps() int { return s.bitrateKbps }
func (s *H264Stream) Encoder() string  { return s.encoderName }
func (s *H264Stream) Frames() <-chan H264Unit { return s.outCh }

// PushFrame writes an RGBA frame matching stream dimensions into ffmpeg.
func (s *H264Stream) PushFrame(img *image.RGBA) error {
	if img == nil {
		return nil
	}
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	if w < s.width || h < s.height {
		return fmt.Errorf("dimension mismatch: got %dx%d want %dx%d", w, h, s.width, s.height)
	}
	rowBytes := s.width * 4
	if img.Stride == rowBytes && h == s.height {
		_, err := s.stdin.Write(img.Pix[:rowBytes*s.height])
		return err
	}
	buf := make([]byte, rowBytes*s.height)
	for y := 0; y < s.height; y++ {
		copy(buf[y*rowBytes:(y+1)*rowBytes], img.Pix[y*img.Stride:y*img.Stride+rowBytes])
	}
	_, err := s.stdin.Write(buf)
	return err
}

func (s *H264Stream) Close() error {
	s.once.Do(func() {
		close(s.closeCh)
		_ = s.stdin.Close()
		_ = s.stdout.Close()
		if s.cmd.Process != nil {
			_ = s.cmd.Process.Kill()
		}
		_ = s.cmd.Wait()
	})
	return nil
}

// annexBAssembler merges H.264 or HEVC (H.265) Annex-B NAL units into complete single-picture Access Units.
// Critically, multi-core encoders such as `libx264 -tune zerolatency` (sliced-threads) split each
// IDR/P frame into N slice NALUs; Apple VideoToolbox / WebCodecs requires ALL slices of a picture
// inside ONE EncodedVideoChunk. We delimit Access Units per ITU-T H.264 §7.4.1.2.4 / H.265 §7.4.2.4.4
// using AUD, parameter sets (VPS/SPS/PPS/SEI), and first-slice markers.
type annexBAssembler struct {
	hevc      bool
	acc       []byte
	curAU     []byte
	curHasVCL bool
	curIsKey  bool
	curHasVPS bool
	curHasSPS bool
	curHasPPS bool
	lastVPS   []byte
	lastSPS   []byte
	lastPPS   []byte
}

func (a *annexBAssembler) feed(chunk []byte, emit func(data []byte, keyframe bool)) {
	if len(chunk) > 0 {
		a.acc = append(a.acc, chunk...)
	}
	for {
		start, scLen := findStartCode(a.acc, 0)
		if start < 0 {
			return
		}
		next, _ := findStartCode(a.acc, start+scLen)
		if next < 0 {
			// Preserve from start code onward so we don't keep garbage prefix bytes
			if start > 0 {
				a.acc = append(a.acc[:0], a.acc[start:]...)
			}
			return
		}
		nal := a.acc[start:next]
		a.pushNAL(nal, scLen, emit)
		// Advance acc in-place to avoid unbounded slice growth
		rem := len(a.acc) - next
		copy(a.acc[:rem], a.acc[next:])
		a.acc = a.acc[:rem]
	}
}

// flushIdle emits a completed trailing Access Unit when pipe output pauses (e.g. >= 3ms after
// FFmpeg's -flush_packets 1 wrote the full frame), removing the classic 1-frame lookahead lag
// and ensuring ddagrab dup_frames=0 flushes the first & final frames on static desktops immediately.
func (a *annexBAssembler) flushIdle(emit func(data []byte, keyframe bool)) {
	if start, scLen := findStartCode(a.acc, 0); start >= 0 && start+scLen < len(a.acc) {
		a.pushNAL(a.acc[start:], scLen, emit)
		a.acc = a.acc[:0]
	}
	if a.curHasVCL {
		a.flushCur(emit)
	}
}

func (a *annexBAssembler) flushEOF(emit func(data []byte, keyframe bool)) {
	if start, scLen := findStartCode(a.acc, 0); start >= 0 && start+scLen < len(a.acc) {
		a.pushNAL(a.acc[start:], scLen, emit)
	}
	a.acc = nil
	a.flushCur(emit)
}

func (a *annexBAssembler) flushCur(emit func(data []byte, keyframe bool)) {
	if a.curHasVCL && len(a.curAU) > 0 {
		// Ensure every IDR keyframe carries inline parameter sets regardless of vendor encoder flags
		// (critical for NVIDIA NVENC / AMD AMF / Intel QSV + Apple VideoToolbox / WebCodecs).
		if a.hevc {
			if a.curIsKey && (!a.curHasVPS || !a.curHasSPS || !a.curHasPPS) &&
				len(a.lastVPS) > 0 && len(a.lastSPS) > 0 && len(a.lastPPS) > 0 {
				combined := make([]byte, 0, len(a.lastVPS)+len(a.lastSPS)+len(a.lastPPS)+len(a.curAU))
				if !a.curHasVPS {
					combined = append(combined, a.lastVPS...)
				}
				if !a.curHasSPS {
					combined = append(combined, a.lastSPS...)
				}
				if !a.curHasPPS {
					combined = append(combined, a.lastPPS...)
				}
				combined = append(combined, a.curAU...)
				emit(combined, true)
			} else {
				emit(a.curAU, a.curIsKey)
			}
		} else if a.curIsKey && (!a.curHasSPS || !a.curHasPPS) && len(a.lastSPS) > 0 && len(a.lastPPS) > 0 {
			combined := make([]byte, 0, len(a.lastSPS)+len(a.lastPPS)+len(a.curAU))
			if !a.curHasSPS {
				combined = append(combined, a.lastSPS...)
			}
			if !a.curHasPPS {
				combined = append(combined, a.lastPPS...)
			}
			combined = append(combined, a.curAU...)
			emit(combined, true)
		} else {
			emit(a.curAU, a.curIsKey)
		}
	}
	a.curAU = a.curAU[:0]
	a.curHasVCL = false
	a.curIsKey = false
	a.curHasVPS = false
	a.curHasSPS = false
	a.curHasPPS = false
}

func (a *annexBAssembler) pushNAL(nal []byte, scLen int, emit func(data []byte, keyframe bool)) {
	if len(nal) <= scLen {
		return
	}
	if a.hevc {
		if len(nal) <= scLen+1 {
			return
		}
		nalType := (nal[scLen] >> 1) & 0x3F
		switch {
		case nalType == 35: // HEVC AUD
			if a.curHasVCL {
				a.flushCur(emit)
			}
		case nalType == 32 || nalType == 33 || nalType == 34 || nalType == 39 || nalType == 40: // VPS, SPS, PPS, SEI
			if a.curHasVCL {
				a.flushCur(emit)
			}
			switch nalType {
			case 32:
				a.lastVPS = append(a.lastVPS[:0], nal...)
				a.curHasVPS = true
			case 33:
				a.lastSPS = append(a.lastSPS[:0], nal...)
				a.curHasSPS = true
			case 34:
				a.lastPPS = append(a.lastPPS[:0], nal...)
				a.curHasPPS = true
			}
			a.curAU = append(a.curAU, nal...)
		case nalType <= 21: // VCL slice segment (0..9 non-IRAP, 16..21 IRAP/IDR/CRA)
			// In HEVC slice_segment_header(), first_slice_segment_in_pic_flag is MSB (0x80) of byte after 2B NAL header.
			isFirstSlice := len(nal) > scLen+2 && (nal[scLen+2]&0x80) != 0
			if a.curHasVCL && isFirstSlice {
				a.flushCur(emit)
			}
			a.curAU = append(a.curAU, nal...)
			a.curHasVCL = true
			if nalType >= 16 && nalType <= 21 {
				a.curIsKey = true
			}
		}
		return
	}

	nalType := nal[scLen] & 0x1F
	switch nalType {
	case 9: // Access Unit Delimiter — marks exact start of a new frame
		if a.curHasVCL {
			a.flushCur(emit)
		}
		// Strip AUD bytes: WebCodecs/VideoToolbox prefers AU starting cleanly with SPS/PPS/Slice
	case 7, 8, 6: // SPS, PPS, SEI — precede VCL slices of the upcoming frame
		if a.curHasVCL {
			a.flushCur(emit)
		}
		if nalType == 7 {
			a.lastSPS = append(a.lastSPS[:0], nal...)
			a.curHasSPS = true
		} else if nalType == 8 {
			a.lastPPS = append(a.lastPPS[:0], nal...)
			a.curHasPPS = true
		}
		a.curAU = append(a.curAU, nal...)
	case 5, 1: // IDR (5) or Non-IDR (1) VCL slice
		// In H.264 slice_header(), first_mb_in_slice is ue(v). Value 0 encodes as leading bit '1' (0x80).
		isFirstSlice := len(nal) > scLen+1 && (nal[scLen+1]&0x80) != 0
		if a.curHasVCL && isFirstSlice {
			a.flushCur(emit)
		}
		a.curAU = append(a.curAU, nal...)
		a.curHasVCL = true
		if nalType == 5 {
			a.curIsKey = true
		}
	}
}

// readAnnexBLoop reads raw Annex-B H.264/HEVC stream from ffmpeg stdout, groups all NALUs of each picture
// into complete Access Units, and flushes completed frames within 3ms of write completion (eliminating 1-frame lag).
func readAnnexBLoop(stdout io.ReadCloser, outCh chan H264Unit, closeCh chan struct{}, hevc bool) {
	defer close(outCh)
	rawCh := make(chan []byte, 16)
	go func() {
		defer close(rawCh)
		reader := bufio.NewReaderSize(stdout, 256*1024)
		tmp := make([]byte, 64*1024)
		for {
			n, err := reader.Read(tmp)
			if n > 0 {
				cp := make([]byte, n)
				copy(cp, tmp[:n])
				select {
				case rawCh <- cp:
				case <-closeCh:
					return
				}
			}
			if err != nil {
				return
			}
		}
	}()

	asm := annexBAssembler{hevc: hevc}
	emit := func(data []byte, key bool) {
		if len(data) == 0 {
			return
		}
		cp := make([]byte, len(data))
		copy(cp, data)
		select {
		case outCh <- H264Unit{Data: cp, Keyframe: key, HEVC: hevc}:
		case <-closeCh:
		}
	}

	const idleFlushDur = 3 * time.Millisecond
	idleTimer := time.NewTimer(idleFlushDur)
	if !idleTimer.Stop() {
		select {
		case <-idleTimer.C:
		default:
		}
	}
	defer idleTimer.Stop()
	timerArmed := false

	for {
		select {
		case <-closeCh:
			return
		case chunk, ok := <-rawCh:
			if !ok {
				asm.flushEOF(emit)
				return
			}
			asm.feed(chunk, emit)
			if len(asm.acc) > 0 || asm.curHasVCL {
				if !idleTimer.Stop() && timerArmed {
					select {
					case <-idleTimer.C:
					default:
					}
				}
				idleTimer.Reset(idleFlushDur)
				timerArmed = true
			} else if timerArmed {
				if !idleTimer.Stop() {
					select {
					case <-idleTimer.C:
					default:
					}
				}
				timerArmed = false
			}
		case <-idleTimer.C:
			timerArmed = false
			asm.flushIdle(emit)
		}
	}
}

// readLoop reads raw Annex-B H.264 stream from ffmpeg stdout and groups all NALUs of each picture
// into complete Access Units before emitting to WebCodecs clients.
func (s *H264Stream) readLoop() {
	readAnnexBLoop(s.stdout, s.outCh, s.closeCh, false)
}

func findStartCode(b []byte, from int) (idx int, length int) {
	for i := from; i+3 < len(b); i++ {
		if b[i] == 0 && b[i+1] == 0 {
			if b[i+2] == 1 {
				return i, 3
			}
			if i+4 <= len(b) && b[i+2] == 0 && b[i+3] == 1 {
				return i, 4
			}
		}
	}
	return -1, 0
}
