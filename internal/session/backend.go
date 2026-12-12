package session

import (
	"context"
	"encoding/base64"
	"image"
	"io/fs"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/wangcontrol/wangcontrol/internal/audio"
	"github.com/wangcontrol/wangcontrol/internal/capture"
	"github.com/wangcontrol/wangcontrol/internal/clipboard"
	"github.com/wangcontrol/wangcontrol/internal/input"
	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

// RawCapturer is an optional interface implemented by backends that can expose raw RGBA frames
// directly for zero-latency H.264 hardware/software streaming.
type RawCapturer interface {
	CaptureRGBA(displayIdx int, scale float64) (*image.RGBA, protocol.DisplayInfo, error)
}

// H264Packet holds a single encoded H.264 Annex-B Access Unit produced by a session worker.
type H264Packet struct {
	Width    uint16
	Height   uint16
	Display  uint8
	Keyframe bool
	Data     []byte
}

// H264EncoderBackend is an optional interface for backends that run H.264 encoding directly
// inside an interactive graphical session worker (e.g. Windows Session 1 worker), avoiding
// Session 0 WDDM/NVENC/AMF/QSV driver isolation and multi-megabyte raw RGBA IPC copies.
type H264EncoderBackend interface {
	ProbeH264() (bool, string)
	CaptureH264(sessionID string, displayIdx int, scale float64, maxFPS int, bitrateKbps int, forceKeyframe bool) (*H264Packet, error)
	StopH264(sessionID string)
}

// VideoCapabilities reports H.264, HEVC (H.265), and zero-copy GPU capture support.
type VideoCapabilities struct {
	H264OK   bool   `json:"h264_ok"`
	H264Enc  string `json:"h264_encoder,omitempty"`
	HEVCOK   bool   `json:"hevc_ok"`
	HEVCEnc  string `json:"hevc_encoder,omitempty"`
	ZeroCopy bool   `json:"zero_copy"`
}

// VideoPacket holds one encoded H.264 or HEVC Annex-B Access Unit pushed from a continuous video stream.
type VideoPacket struct {
	Width    uint16
	Height   uint16
	Display  uint8
	Keyframe bool
	HEVC     bool
	Data     []byte
}

// VideoStreamBackend is an optional interface for backends that support continuous push-based
// zero-copy GPU screen capture + hardware H.264/HEVC encoding (e.g. Windows DXGI ddagrab -> NVENC/AMF).
type VideoStreamBackend interface {
	ProbeVideo() VideoCapabilities
	StreamVideo(
		ctx context.Context,
		sessionID string,
		displayIdx int,
		scale float64,
		maxFPS int,
		bitrateKbps int,
		preferHEVC bool,
		onPacket func(*VideoPacket) error,
	) error
}

// AudioStreamBackend is an optional interface for backends that support live low-latency
// system audio loopback capture + native AAC-LC encoding (WASAPI+MF on Windows, ScreenCaptureKit+AudioToolbox on macOS, Pulse/PipeWire on Linux).
type AudioStreamBackend interface {
	ProbeAudio() audio.Capabilities
	StreamAudio(
		ctx context.Context,
		sessionID string,
		preferAAC bool,
		muteRemoteSpeaker bool,
		onPacket func(*protocol.AudioPacket) error,
	) error
}

// WindowAtPointInfo describes the interactive top-level window directly under a physical screen pixel.
type WindowAtPointInfo struct {
	TopHWND        uint64 `json:"top_hwnd"`
	ClassName      string `json:"class_name"`
	Title          string `json:"title"`
	ActiveTabTitle string `json:"active_tab_title"`
}

// WindowInspector is implemented by desktop backends that can inspect the window under (px, py)
// inside the active interactive user desktop session.
type WindowInspector interface {
	WindowAtPoint(px, py int) (WindowAtPointInfo, error)
}

// DisplayScaleController is implemented by desktop backends that can query and change
// live OS display DPI scaling (e.g. Windows 10/11 100%..350%).
type DisplayScaleController interface {
	GetDisplayScale(displayIdx int) (DisplayScaleInfo, error)
	SetDisplayScale(displayIdx int, scalePct int) (DisplayScaleInfo, error)
}

// DesktopBackend abstracts desktop capture, input injection, and clipboard access
// so both in-process mode and Windows Session-0 Service <-> Active-Session Worker mode share one session engine.
type DesktopBackend interface {
	Displays() []protocol.DisplayInfo
	DesktopStatus() string
	CaptureFrame(displayIdx int, quality int, scale float64, forceKeyframe bool) (*protocol.FramePacket, error)
	InjectInput(ev protocol.InputEvent, displayIdx int) error
	ReadClipboard() (protocol.ClipboardMsg, error)
	WriteClipboard(msg protocol.ClipboardMsg) error
	ResetDiffer()
	Close() error
}

// LocalBackend executes capture/input/clipboard directly in the current desktop session.
type LocalBackend struct {
	mu       sync.Mutex
	capturer capture.Capturer
	injector input.Injector
	differ   *capture.Differ
	displays []protocol.DisplayInfo
}

func NewLocalBackend() (*LocalBackend, error) {
	capEngine, err := capture.NewCapturer()
	if err != nil {
		return nil, err
	}
	injEngine, err := input.NewInjector()
	if err != nil {
		_ = capEngine.Close()
		return nil, err
	}
	return &LocalBackend{
		capturer: capEngine,
		injector: injEngine,
		differ:   capture.NewDiffer(),
		displays: capEngine.Displays(),
	}, nil
}

func (b *LocalBackend) Displays() []protocol.DisplayInfo {
	disps := b.capturer.Displays()
	b.mu.Lock()
	b.displays = disps
	b.mu.Unlock()
	return disps
}

func (b *LocalBackend) DesktopStatus() string {
	return b.capturer.DesktopStatus()
}

func (b *LocalBackend) CaptureFrame(displayIdx int, quality int, scale float64, forceKeyframe bool) (*protocol.FramePacket, error) {
	img, disp, err := b.capturer.Capture(displayIdx)
	if err != nil && img == nil {
		return nil, err
	}
	b.mu.Lock()
	if displayIdx >= 0 && displayIdx < len(b.displays) {
		b.displays[displayIdx] = disp
	}
	b.mu.Unlock()
	return b.differ.EncodeDiff(img, disp.Index, quality, scale, forceKeyframe)
}

func (b *LocalBackend) CaptureRGBA(displayIdx int, scale float64) (*image.RGBA, protocol.DisplayInfo, error) {
	img, disp, err := b.capturer.Capture(displayIdx)
	if err != nil && img == nil {
		return nil, disp, err
	}
	b.mu.Lock()
	if displayIdx >= 0 && displayIdx < len(b.displays) {
		b.displays[displayIdx] = disp
	}
	b.mu.Unlock()
	if scale > 0.25 && scale < 0.99 {
		img = capture.DownscaleRGBA(img, scale)
	}
	return img, disp, nil
}

func (b *LocalBackend) InjectInput(ev protocol.InputEvent, displayIdx int) error {
	b.mu.Lock()
	var disp protocol.DisplayInfo
	if displayIdx >= 0 && displayIdx < len(b.displays) {
		disp = b.displays[displayIdx]
	} else if len(b.displays) > 0 {
		disp = b.displays[0]
	} else {
		disp = protocol.DisplayInfo{Width: 1920, Height: 1080}
	}
	b.mu.Unlock()
	return b.injector.Handle(ev, disp)
}

func buildClipboardFilesMsg(paths []string) protocol.ClipboardMsg {
	const (
		maxScanEntries = 4000
		maxScanDur     = 250 * time.Millisecond
	)
	deadline := time.Now().Add(maxScanDur)
	msg := protocol.ClipboardMsg{}
	scannedEntries := 0

	for _, rawPath := range paths {
		info, err := os.Stat(rawPath)
		if err != nil {
			continue
		}
		ref := protocol.ClipboardFileRef{
			Path:  rawPath,
			Name:  filepath.Base(rawPath),
			IsDir: info.IsDir(),
		}
		if !info.IsDir() {
			ref.Size = info.Size()
			ref.FileCount = 1
			msg.TotalBytes += info.Size()
			msg.TotalFiles++
		} else {
			var dirBytes int64
			var dirFiles int
			_ = filepath.WalkDir(rawPath, func(_ string, d fs.DirEntry, walkErr error) error {
				if walkErr != nil {
					return nil
				}
				scannedEntries++
				if scannedEntries > maxScanEntries || time.Now().After(deadline) {
					msg.Truncated = true
					return fs.SkipAll
				}
				if d.IsDir() {
					return nil
				}
				fi, err := d.Info()
				if err == nil {
					dirBytes += fi.Size()
					dirFiles++
				}
				return nil
			})
			ref.Size = dirBytes
			ref.FileCount = dirFiles
			msg.TotalBytes += dirBytes
			msg.TotalFiles += dirFiles
		}
		msg.Files = append(msg.Files, ref)
	}
	return msg
}

func (b *LocalBackend) ReadClipboard() (protocol.ClipboardMsg, error) {
	c, err := clipboard.ReadContent()
	if err != nil {
		return protocol.ClipboardMsg{}, err
	}
	if len(c.FilePaths) > 0 {
		msg := buildClipboardFilesMsg(c.FilePaths)
		if len(msg.Files) > 0 {
			return msg, nil
		}
	}
	if len(c.ImagePNG) > 0 {
		return protocol.ClipboardMsg{
			ImageBase64: base64.StdEncoding.EncodeToString(c.ImagePNG),
			ImageMime:   "image/png",
		}, nil
	}
	return protocol.ClipboardMsg{Text: c.Text}, nil
}

func (b *LocalBackend) WriteClipboard(msg protocol.ClipboardMsg) error {
	if len(msg.Files) > 0 {
		paths := make([]string, 0, len(msg.Files))
		for _, f := range msg.Files {
			if f.Path != "" {
				paths = append(paths, f.Path)
			}
		}
		if len(paths) > 0 {
			return clipboard.WriteContent(clipboard.Content{FilePaths: paths})
		}
	}
	if msg.ImageBase64 != "" {
		raw, err := base64.StdEncoding.DecodeString(msg.ImageBase64)
		if err != nil {
			return err
		}
		return clipboard.WriteContent(clipboard.Content{ImagePNG: raw})
	}
	if msg.Text != "" {
		return clipboard.WriteContent(clipboard.Content{Text: msg.Text})
	}
	return nil
}

func (b *LocalBackend) ResetDiffer() {
	b.differ.Reset()
}

func (b *LocalBackend) WindowAtPoint(px, py int) (WindowAtPointInfo, error) {
	return InspectWindowAtPoint(px, py)
}

func (b *LocalBackend) GetDisplayScale(displayIdx int) (DisplayScaleInfo, error) {
	return GetWindowsDisplayScale(displayIdx)
}

func (b *LocalBackend) SetDisplayScale(displayIdx int, scalePct int) (DisplayScaleInfo, error) {
	return SetWindowsDisplayScale(displayIdx, scalePct)
}

func (b *LocalBackend) ProbeAudio() audio.Capabilities {
	return audio.ProbeCapabilities()
}

func (b *LocalBackend) StreamAudio(
	ctx context.Context,
	sessionID string,
	preferAAC bool,
	muteRemoteSpeaker bool,
	onPacket func(*protocol.AudioPacket) error,
) error {
	_ = sessionID
	return audio.StreamSystemAudio(ctx, audio.StreamOptions{
		PreferAAC:         preferAAC,
		MuteRemoteSpeaker: muteRemoteSpeaker,
	}, func(codec uint8, channels uint8, sampleRate uint32, data []byte) error {
		return onPacket(&protocol.AudioPacket{
			Codec:      codec,
			Channels:   channels,
			SampleRate: sampleRate,
			Data:       data,
		})
	})
}

func (b *LocalBackend) Close() error {
	b.injector.ReleaseAll()
	_ = b.injector.Close()
	return b.capturer.Close()
}
