package encoder

import (
	"bufio"
	"bytes"
	"fmt"
	"image"
	"io"
	"os/exec"
	"runtime"
	"strconv"
	"sync"
)

var (
	probeOnce      sync.Once
	cachedFFmpeg   string
	cachedEncoder  string
)

// ProbeH264 detects whether ffmpeg and a low-latency H.264 encoder are available on this host.
func ProbeH264() (bool, string) {
	probeOnce.Do(func() {
		path, err := exec.LookPath("ffmpeg")
		if err != nil {
			return
		}
		cachedFFmpeg = path

		out, err := exec.Command(path, "-hide_banner", "-encoders").Output()
		if err != nil {
			return
		}
		text := string(out)
		var candidates []string
		if runtime.GOOS == "windows" {
			// Prefer hardware encoders first, then built-in Windows Media Foundation, then ultrafast libx264
			candidates = []string{"h264_nvenc", "h264_qsv", "h264_amf", "h264_mf", "libx264"}
		} else {
			candidates = []string{"h264_nvenc", "h264_qsv", "libx264"}
		}
		for _, enc := range candidates {
			if bytes.Contains([]byte(text), []byte(" "+enc+" ")) {
				// Quick 1-frame self-test to ensure GPU hardware actually initializes (e.g. VM without NVIDIA GPU)
				if testEncoder(path, enc) {
					cachedEncoder = enc
					return
				}
			}
		}
	})
	return cachedEncoder != "", cachedEncoder
}

func testEncoder(ffmpegPath, enc string) bool {
	args := []string{
		"-hide_banner", "-loglevel", "error",
		"-f", "lavfi", "-i", "color=c=black:s=64x64:d=0.05:r=20",
		"-frames:v", "1",
		"-pix_fmt", "yuv420p",
		"-c:v", enc,
		"-f", "null", "-",
	}
	return exec.Command(ffmpegPath, args...).Run() == nil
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
	if bitrateKbps <= 0 {
		bitrateKbps = 2500
	}

	args := []string{
		"-hide_banner", "-loglevel", "error",
		"-f", "rawvideo",
		"-pix_fmt", "rgba",
		"-s", fmt.Sprintf("%dx%d", width, height),
		"-r", strconv.Itoa(fps),
		"-i", "pipe:0",
		"-an",
		"-pix_fmt", "yuv420p",
		"-c:v", enc,
		"-g", strconv.Itoa(fps * 2),
		"-bf", "0",
		"-b:v", fmt.Sprintf("%dk", bitrateKbps),
		"-maxrate", fmt.Sprintf("%dk", bitrateKbps*3/2),
		"-bufsize", fmt.Sprintf("%dk", bitrateKbps),
	}

	switch enc {
	case "libx264":
		args = append(args,
			"-preset", "ultrafast",
			"-tune", "zerolatency",
			"-profile:v", "baseline",
			"-x264-params", "repeat-headers=1:annexb=1:bframes=0",
		)
	case "h264_nvenc":
		args = append(args, "-preset", "p1", "-tune", "ull", "-zerolatency", "1", "-repeat-headers", "1")
	case "h264_mf":
		args = append(args, "-rate_control", "cbr", "-scenario", "display_remoting")
	}

	args = append(args, "-f", "h264", "pipe:1")

	cmd := exec.Command(cachedFFmpeg, args...)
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

// readLoop reads raw Annex-B H.264 stream from ffmpeg stdout and groups NALUs into Access Units.
// Every SPS(7)+PPS(8)+IDR(5) is emitted as one Keyframe AU; every non-IDR slice(1) as a Delta AU.
func (s *H264Stream) readLoop() {
	defer close(s.outCh)
	reader := bufio.NewReaderSize(s.stdout, 256*1024)
	tmp := make([]byte, 64*1024)
	var acc []byte
	var pendingPrefix []byte // holds SPS/PPS until IDR arrives

	emit := func(data []byte, key bool) {
		if len(data) == 0 {
			return
		}
		cp := make([]byte, len(data))
		copy(cp, data)
		select {
		case s.outCh <- H264Unit{Data: cp, Keyframe: key}:
		case <-s.closeCh:
		}
	}

	for {
		n, err := reader.Read(tmp)
		if n > 0 {
			acc = append(acc, tmp[:n]...)
			// Extract complete NAL units delimited by Annex-B start codes
			for {
				start, scLen := findStartCode(acc, 0)
				if start < 0 {
					break
				}
				next, _ := findStartCode(acc, start+scLen)
				if next < 0 {
					break
				}
				nal := acc[start:next]
				acc = acc[next:]
				if len(nal) <= scLen {
					continue
				}
				nalType := nal[scLen] & 0x1F
				switch nalType {
				case 7, 8, 6, 9: // SPS, PPS, SEI, AUD — attach to upcoming slice
					pendingPrefix = append(pendingPrefix, nal...)
				case 5: // IDR Keyframe!
					au := append(pendingPrefix, nal...)
					pendingPrefix = nil
					emit(au, true)
				case 1: // Non-IDR Delta frame
					au := append(pendingPrefix, nal...)
					pendingPrefix = nil
					emit(au, false)
				}
			}
		}
		if err != nil {
			return
		}
	}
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
