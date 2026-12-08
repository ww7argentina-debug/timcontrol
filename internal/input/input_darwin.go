//go:build darwin && cgo

package input

/*
#cgo CFLAGS: -x objective-c -fobjc-arc -mmacosx-version-min=13.0
#cgo LDFLAGS: -framework ApplicationServices -framework CoreGraphics -framework Foundation -mmacosx-version-min=13.0
#include "input_darwin.h"
*/
import "C"

import (
	"math"
	"sync"
	"time"
	"unicode/utf16"

	"github.com/wangcontrol/wangcontrol/internal/capture"
	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

type darwinInjector struct {
	mu          sync.Mutex
	pressed     map[uint16]bool
	heldButton  int // -1 = none, 0 = left, 1 = middle, 2 = right
	lastX       float64
	lastY       float64
	lastClickAt time.Time
	lastClickX  float64
	lastClickY  float64
	lastClickBt int
	clickState  int
}

func NewInjector() (Injector, error) {
	return &darwinInjector{
		pressed:     make(map[uint16]bool),
		heldButton:  -1,
		lastClickBt: -1,
	}, nil
}

func (d *darwinInjector) modFlagsLocked() uint64 {
	var flags uint64
	for vk := range d.pressed {
		flags |= macModifierMaskBit(vk)
	}
	return flags
}

// mapToLogicalPoints maps normalized [0..1] display coordinates into global macOS logical points
// matching CGDisplayBounds (automatically handling 2x Retina / HiDPI scaling without 2x offset!).
func (d *darwinInjector) mapToLogicalPoints(nx, ny float64, disp protocol.DisplayInfo) (float64, float64) {
	if nx < 0 {
		nx = 0
	} else if nx > 1 {
		nx = 1
	}
	if ny < 0 {
		ny = 0
	} else if ny > 1 {
		ny = 1
	}
	details := capture.ListDarwinDisplays()
	if len(details) > 0 {
		idx := disp.Index
		if idx < 0 || idx >= len(details) {
			idx = 0
		}
		dd := details[idx]
		if dd.WidthPt > 0 && dd.HeightPt > 0 {
			return float64(dd.XPt) + nx*float64(dd.WidthPt), float64(dd.YPt) + ny*float64(dd.HeightPt)
		}
	}
	w := float64(disp.Width)
	h := float64(disp.Height)
	if w <= 0 {
		w = 1920
	}
	if h <= 0 {
		h = 1080
	}
	return float64(disp.X) + nx*w, float64(disp.Y) + ny*h
}

func (d *darwinInjector) Handle(ev protocol.InputEvent, disp protocol.DisplayInfo) error {
	d.mu.Lock()
	defer d.mu.Unlock()

	switch ev.Kind {
	case "mouse_move":
		x, y := d.mapToLogicalPoints(ev.X, ev.Y, disp)
		d.lastX, d.lastY = x, y
		C.wc_darwin_mouse_move(C.double(x), C.double(y), C.int(d.heldButton), C.uint64_t(d.modFlagsLocked()))

	case "mouse_down":
		x, y := d.mapToLogicalPoints(ev.X, ev.Y, disp)
		d.lastX, d.lastY = x, y
		now := time.Now()
		if ev.Button == d.lastClickBt &&
			now.Sub(d.lastClickAt) <= 500*time.Millisecond &&
			math.Abs(x-d.lastClickX) <= 6 &&
			math.Abs(y-d.lastClickY) <= 6 {
			d.clickState++
			if d.clickState > 3 {
				d.clickState = 1
			}
		} else {
			d.clickState = 1
		}
		d.lastClickAt = now
		d.lastClickX = x
		d.lastClickY = y
		d.lastClickBt = ev.Button
		d.heldButton = ev.Button
		C.wc_darwin_mouse_button(C.double(x), C.double(y), C.int(ev.Button), 1, C.int(d.clickState), C.uint64_t(d.modFlagsLocked()))

	case "mouse_up":
		x, y := d.mapToLogicalPoints(ev.X, ev.Y, disp)
		d.lastX, d.lastY = x, y
		if d.heldButton == ev.Button {
			d.heldButton = -1
		}
		cs := d.clickState
		if cs < 1 {
			cs = 1
		}
		C.wc_darwin_mouse_button(C.double(x), C.double(y), C.int(ev.Button), 0, C.int(cs), C.uint64_t(d.modFlagsLocked()))

	case "mouse_wheel":
		// macOS scroll wheel pixel units: positive dy scrolls up, negative scrolls down
		dy := int32(math.Round(-ev.DY))
		dx := int32(math.Round(-ev.DX))
		if dy == 0 && ev.DY != 0 {
			if ev.DY > 0 {
				dy = -12
			} else {
				dy = 12
			}
		}
		if dx == 0 && ev.DX != 0 {
			if ev.DX > 0 {
				dx = -12
			} else {
				dx = 12
			}
		}
		if dx != 0 || dy != 0 {
			C.wc_darwin_mouse_wheel(C.int32_t(dx), C.int32_t(dy), C.uint64_t(d.modFlagsLocked()))
		}

	case "text_commit":
		if ev.Text != "" {
			u16 := utf16.Encode([]rune(ev.Text))
			if len(u16) > 0 {
				C.wc_darwin_type_unicode((*C.uint16_t)(&u16[0]), C.int(len(u16)))
			}
		}

	case "key_down":
		if vk, ok := domCodeToMacVK(ev.Code); ok {
			d.pressed[vk] = true
			C.wc_darwin_key_event(C.uint16_t(vk), 1, C.uint64_t(d.modFlagsLocked()))
		}

	case "key_up":
		if vk, ok := domCodeToMacVK(ev.Code); ok {
			delete(d.pressed, vk)
			C.wc_darwin_key_event(C.uint16_t(vk), 0, C.uint64_t(d.modFlagsLocked()))
		}

	case "action":
		switch ev.Action {
		case "lock_screen":
			C.wc_darwin_lock_screen()
		case "release_all":
			d.releaseAllLocked()
		}
	}
	return nil
}

func (d *darwinInjector) releaseAllLocked() {
	if d.heldButton >= 0 {
		C.wc_darwin_mouse_button(C.double(d.lastX), C.double(d.lastY), C.int(d.heldButton), 0, 1, 0)
		d.heldButton = -1
	}
	for vk := range d.pressed {
		delete(d.pressed, vk)
		C.wc_darwin_key_event(C.uint16_t(vk), 0, 0)
	}
}

func (d *darwinInjector) ReleaseAll() {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.releaseAllLocked()
}

func (d *darwinInjector) Close() error {
	d.ReleaseAll()
	return nil
}
