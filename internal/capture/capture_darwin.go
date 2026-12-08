//go:build darwin && cgo

package capture

/*
#cgo CFLAGS: -x objective-c -fobjc-arc -mmacosx-version-min=13.0
#cgo LDFLAGS: -framework AppKit -framework ApplicationServices -framework CoreFoundation -framework CoreGraphics -framework CoreMedia -framework CoreVideo -framework Foundation -framework IOKit -framework IOSurface -framework ScreenCaptureKit -framework VideoToolbox -mmacosx-version-min=13.0
#include "screen_darwin.h"
#include <stdlib.h>
*/
import "C"

import (
	"fmt"
	"image"
	"log"
	"strings"
	"sync"
	"sync/atomic"
	"unsafe"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

// DarwinDisplayDetail exposes both logical points (CGEvent space) and physical pixels (ScreenCaptureKit space).
type DarwinDisplayDetail struct {
	DisplayID uint32
	XPt       int
	YPt       int
	WidthPt   int
	HeightPt  int
	WidthPx   int
	HeightPx  int
	RefreshHz int
	Primary   bool
	Virtual   bool
	Name      string
}

// DarwinVideoUnit holds one hardware-encoded H.264 or HEVC Annex-B Access Unit from Apple VideoToolbox.
type DarwinVideoUnit struct {
	Data     []byte
	Keyframe bool
	HEVC     bool
}

var (
	darwinStreamMu      sync.Mutex
	darwinStreamSeq     atomic.Uint64
	darwinActiveStreams = make(map[uint64]*DarwinVideoStream)
)

// HasDarwinScreenPermission reports whether TCC Screen Recording permission is currently granted.
func HasDarwinScreenPermission() bool {
	return C.wc_darwin_has_screen_permission() != 0
}

// RequestDarwinScreenPermission triggers macOS's native Screen Recording authorization prompt.
func RequestDarwinScreenPermission() bool {
	return C.wc_darwin_request_screen_permission() != 0
}

// HasDarwinAccessibilityPermission reports whether TCC Accessibility permission is currently granted.
func HasDarwinAccessibilityPermission() bool {
	return C.wc_darwin_has_accessibility_permission() != 0
}

// RequestDarwinAccessibilityPermission prompts macOS Accessibility trust dialog.
func RequestDarwinAccessibilityPermission() bool {
	return C.wc_darwin_request_accessibility_permission() != 0
}

// WakeDarwinDisplay wakes sleeping macOS displays (useful for headless / idle Mac mini).
func WakeDarwinDisplay() {
	C.wc_darwin_wake_display()
}

// ApplyDarwinVirtualDisplay configures or destroys a headless Mac mini CGVirtualDisplay.
// In "auto" mode it creates a 1920x1080 HiDPI virtual display only when 0 physical displays are active.
func ApplyDarwinVirtualDisplay(mode string) (uint32, error) {
	w, h, hidpi, kind := ParseVirtualDisplayPreset(mode)
	switch kind {
	case "off":
		C.wc_darwin_destroy_virtual_display()
		log.Printf("[capture:darwin] virtual display disabled")
		return 0, nil
	case "auto":
		// Check whether any physical display is currently active
		cur := ListDarwinDisplays()
		physicalCount := 0
		for _, d := range cur {
			if !d.Virtual {
				physicalCount++
			}
		}
		if physicalCount > 0 {
			// Real monitor or HDMI dummy plug detected — remove any temporary auto virtual display
			if C.wc_darwin_get_virtual_display_id() != 0 {
				C.wc_darwin_destroy_virtual_display()
			}
			return 0, nil
		}
		// Headless Mac mini with 0 physical monitors! Automatically create 1920x1080 HiDPI virtual display.
		hi := C.int(0)
		if hidpi {
			hi = 1
		}
		did := uint32(C.wc_darwin_set_virtual_display(C.int(w), C.int(h), hi))
		if did == 0 {
			return 0, fmt.Errorf("failed to create auto virtual display (%dx%d)", w, h)
		}
		log.Printf("[capture:darwin] headless Mac detected -> created %dx%d (HiDPI=%v) virtual display ID=%d", w, h, hidpi, did)
		return did, nil
	default:
		hi := C.int(0)
		if hidpi {
			hi = 1
		}
		did := uint32(C.wc_darwin_set_virtual_display(C.int(w), C.int(h), hi))
		if did == 0 {
			return 0, fmt.Errorf("failed to create virtual display (%dx%d)", w, h)
		}
		log.Printf("[capture:darwin] activated %dx%d (HiDPI=%v) virtual display ID=%d", w, h, hidpi, did)
		return did, nil
	}
}

// ListDarwinDisplays returns active macOS displays (main display first).
func ListDarwinDisplays() []DarwinDisplayDetail {
	var raw [16]C.wc_darwin_display_t
	n := int(C.wc_darwin_list_displays(&raw[0], 16))
	if n <= 0 {
		return nil
	}
	out := make([]DarwinDisplayDetail, 0, n)
	for i := 0; i < n; i++ {
		d := raw[i]
		out = append(out, DarwinDisplayDetail{
			DisplayID: uint32(d.display_id),
			XPt:       int(d.x),
			YPt:       int(d.y),
			WidthPt:   int(d.width_pt),
			HeightPt:  int(d.height_pt),
			WidthPx:   int(d.width_px),
			HeightPx:  int(d.height_px),
			RefreshHz: int(d.refresh_hz),
			Primary:   d.is_primary != 0,
			Virtual:   d.is_virtual != 0,
			Name:      C.GoString(&d.name[0]),
		})
	}
	return out
}

// DarwinVideoStream manages a continuous ScreenCaptureKit -> VideoToolbox hardware H.264/HEVC stream.
type DarwinVideoStream struct {
	handle    uint64
	cPtr      unsafe.Pointer
	width     int
	height    int
	fps       int
	hevc      bool
	outCh     chan DarwinVideoUnit
	errCh     chan error
	closeOnce sync.Once
	closed    atomic.Bool
}

// StartDarwinVideoStream opens a native zero-copy ScreenCaptureKit + VideoToolbox hardware stream.
func StartDarwinVideoStream(displayID uint32, dstW, dstH, fps, bitrateKbps int, preferHEVC bool) (*DarwinVideoStream, error) {
	if dstW <= 0 || dstH <= 0 {
		return nil, fmt.Errorf("invalid target dimensions %dx%d", dstW, dstH)
	}
	dstW &= ^1
	dstH &= ^1
	if fps <= 0 {
		fps = 60
	}
	if fps > 120 {
		fps = 120
	}

	handle := darwinStreamSeq.Add(1)
	s := &DarwinVideoStream{
		handle: handle,
		width:  dstW,
		height: dstH,
		fps:    fps,
		hevc:   preferHEVC,
		outCh:  make(chan DarwinVideoUnit, 16),
		errCh:  make(chan error, 1),
	}

	darwinStreamMu.Lock()
	darwinActiveStreams[handle] = s
	darwinStreamMu.Unlock()

	var errBuf [256]C.char
	useHEVC := C.int(0)
	if preferHEVC {
		useHEVC = 1
	}
	ptr := C.wc_darwin_stream_start(
		C.uint64_t(handle),
		C.uint32_t(displayID),
		C.int(dstW),
		C.int(dstH),
		C.int(fps),
		C.int(bitrateKbps),
		useHEVC,
		&errBuf[0],
		C.int(len(errBuf)),
	)
	if ptr == nil {
		darwinStreamMu.Lock()
		delete(darwinActiveStreams, handle)
		darwinStreamMu.Unlock()
		return nil, fmt.Errorf("%s", strings.TrimSpace(C.GoString(&errBuf[0])))
	}
	s.cPtr = ptr
	return s, nil
}

func (s *DarwinVideoStream) Width() int                    { return s.width }
func (s *DarwinVideoStream) Height() int                   { return s.height }
func (s *DarwinVideoStream) FPS() int                      { return s.fps }
func (s *DarwinVideoStream) IsHEVC() bool                  { return s.hevc }
func (s *DarwinVideoStream) Frames() <-chan DarwinVideoUnit { return s.outCh }
func (s *DarwinVideoStream) Err() <-chan error             { return s.errCh }

func (s *DarwinVideoStream) ForceKeyframe() {
	if s.closed.Load() || s.cPtr == nil {
		return
	}
	C.wc_darwin_stream_force_keyframe(s.cPtr)
}

func (s *DarwinVideoStream) Close() error {
	s.closeOnce.Do(func() {
		s.closed.Store(true)
		darwinStreamMu.Lock()
		delete(darwinActiveStreams, s.handle)
		darwinStreamMu.Unlock()
		if s.cPtr != nil {
			C.wc_darwin_stream_stop(s.cPtr)
			s.cPtr = nil
		}
		close(s.outCh)
	})
	return nil
}

//export wcDarwinOnVideoPacket
func wcDarwinOnVideoPacket(handle C.uint64_t, data unsafe.Pointer, length C.int, isKey C.int, isHEVC C.int) {
	if data == nil || length <= 0 {
		return
	}
	darwinStreamMu.Lock()
	s := darwinActiveStreams[uint64(handle)]
	darwinStreamMu.Unlock()
	if s == nil || s.closed.Load() {
		return
	}
	payload := C.GoBytes(data, length)
	unit := DarwinVideoUnit{
		Data:     payload,
		Keyframe: isKey != 0,
		HEVC:     isHEVC != 0,
	}
	// Non-blocking send on backpressure (drop stale delta if consumer paused, preserve keyframes)
	select {
	case s.outCh <- unit:
	default:
		if unit.Keyframe {
			select {
			case <-s.outCh:
			default:
			}
			select {
			case s.outCh <- unit:
			default:
			}
		}
	}
}

//export wcDarwinOnStreamError
func wcDarwinOnStreamError(handle C.uint64_t, msg *C.char) {
	darwinStreamMu.Lock()
	s := darwinActiveStreams[uint64(handle)]
	darwinStreamMu.Unlock()
	if s == nil || s.closed.Load() {
		return
	}
	text := "ScreenCaptureKit stream stopped"
	if msg != nil {
		if m := strings.TrimSpace(C.GoString(msg)); m != "" {
			text = m
		}
	}
	select {
	case s.errCh <- fmt.Errorf("%s", text):
	default:
	}
}

// --- Capturer Implementation for macOS ---

type darwinCapturer struct {
	mu      sync.Mutex
	details []DarwinDisplayDetail
}

func NewCapturer() (Capturer, error) {
	c := &darwinCapturer{}
	c.refreshLocked()
	return c, nil
}

func (c *darwinCapturer) refreshLocked() {
	c.details = ListDarwinDisplays()
}

func (c *darwinCapturer) Displays() []protocol.DisplayInfo {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.refreshLocked()
	if len(c.details) == 0 {
		return []protocol.DisplayInfo{{
			Index:       0,
			Name:        "macOS Headless (请在菜单栏启用虚拟显示器)",
			Width:       1920,
			Height:      1080,
			RefreshRate: 60,
			Primary:     true,
		}}
	}
	out := make([]protocol.DisplayInfo, len(c.details))
	for i, d := range c.details {
		out[i] = protocol.DisplayInfo{
			Index:       i,
			Name:        d.Name,
			X:           d.XPt,
			Y:           d.YPt,
			Width:       d.WidthPx,
			Height:      d.HeightPx,
			RefreshRate: d.RefreshHz,
			Primary:     d.Primary,
		}
	}
	return out
}

func (c *darwinCapturer) DisplayDetail(idx int) (DarwinDisplayDetail, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.refreshLocked()
	if len(c.details) == 0 {
		return DarwinDisplayDetail{}, false
	}
	if idx < 0 || idx >= len(c.details) {
		idx = 0
	}
	return c.details[idx], true
}

func (c *darwinCapturer) DesktopStatus() string {
	if !HasDarwinScreenPermission() {
		return "macOS (需要授予屏幕录制权限)"
	}
	if !HasDarwinAccessibilityPermission() {
		return "macOS (需要授予辅助功能权限)"
	}
	if C.wc_darwin_get_virtual_display_id() != 0 {
		return "macOS Virtual Display"
	}
	return "macOS Desktop"
}

func (c *darwinCapturer) Capture(displayIdx int) (*image.RGBA, protocol.DisplayInfo, error) {
	d, ok := c.DisplayDetail(displayIdx)
	if !ok {
		disp := protocol.DisplayInfo{Index: 0, Name: "macOS Headless", Width: 1280, Height: 720, Primary: true}
		return PlaceholderFrame(1280, 720), disp, nil
	}
	disp := protocol.DisplayInfo{
		Index:       displayIdx,
		Name:        d.Name,
		X:           d.XPt,
		Y:           d.YPt,
		Width:       d.WidthPx,
		Height:      d.HeightPx,
		RefreshRate: d.RefreshHz,
		Primary:     d.Primary,
	}

	var rawPtr *C.uint8_t
	var w, h C.int
	var errBuf [256]C.char
	rc := C.wc_darwin_capture_rgba(C.uint32_t(d.DisplayID), &rawPtr, &w, &h, &errBuf[0], C.int(len(errBuf)))
	if rc != 0 || rawPtr == nil || w <= 0 || h <= 0 {
		msg := strings.TrimSpace(C.GoString(&errBuf[0]))
		if msg == "" {
			msg = fmt.Sprintf("macOS capture failed (%d)", int(rc))
		}
		return PlaceholderFrame(1280, 720), disp, fmt.Errorf("%s", msg)
	}
	defer C.free(unsafe.Pointer(rawPtr))

	iw, ih := int(w), int(h)
	pix := C.GoBytes(unsafe.Pointer(rawPtr), C.int(iw*ih*4))
	img := &image.RGBA{
		Pix:    pix,
		Stride: iw * 4,
		Rect:   image.Rect(0, 0, iw, ih),
	}
	disp.Width = iw
	disp.Height = ih
	return img, disp, nil
}

func (c *darwinCapturer) Close() error {
	C.wc_darwin_set_prevent_sleep(0)
	return nil
}
