//go:build windows

package input

import (
	"fmt"
	"math"
	"runtime"
	"sync"
	"unicode/utf16"
	"unsafe"

	"github.com/timcontrol/timcontrol/internal/capture"
	"github.com/timcontrol/timcontrol/pkg/protocol"
	"golang.org/x/sys/windows"
)

var (
	user32              = windows.NewLazySystemDLL("user32.dll")
	sasDLL              = windows.NewLazySystemDLL("sas.dll")
	procSendInput       = user32.NewProc("SendInput")
	procGetSystemMetrics = user32.NewProc("GetSystemMetrics")
	procMapVirtualKeyW  = user32.NewProc("MapVirtualKeyW")
	procLockWorkStation = user32.NewProc("LockWorkStation")
	procSendSAS         = sasDLL.NewProc("SendSAS")
)

const (
	inputMouse    = 0
	inputKeyboard = 1

	mouseEventFMove        = 0x0001
	mouseEventFLeftDown    = 0x0002
	mouseEventFLeftUp      = 0x0004
	mouseEventFRightDown   = 0x0008
	mouseEventFRightUp     = 0x0010
	mouseEventFMiddleDown  = 0x0020
	mouseEventFMiddleUp    = 0x0040
	mouseEventFWheel       = 0x0800
	mouseEventFHWheel      = 0x1000
	mouseEventFVirtualDesk = 0x4000
	mouseEventFAbsolute    = 0x8000

	keyEventFExtendedKey = 0x0001
	keyEventFKeyUp       = 0x0002
	keyEventFUnicode     = 0x0004

	smXVirtualScreen  = 76
	smYVirtualScreen  = 77
	smCXVirtualScreen = 78
	smCYVirtualScreen = 79
)

// On 64-bit Windows, INPUT struct size is 40 bytes (4-byte Type + 4-byte padding + 32-byte union).
type mouseInput struct {
	Dx          int32
	Dy          int32
	MouseData   uint32
	DwFlags     uint32
	Time        uint32
	DwExtraInfo uintptr
}

type keybdInput struct {
	WVk         uint16
	WScan       uint16
	DwFlags     uint32
	Time        uint32
	DwExtraInfo uintptr
	_           [8]byte // pad to match mouseInput union size
}

type inputUnionMouse struct {
	Type uint32
	_    uint32
	Mi   mouseInput
}

type inputUnionKeybd struct {
	Type uint32
	_    uint32
	Ki   keybdInput
}

type inputCmd struct {
	ev     protocol.InputEvent
	disp   protocol.DisplayInfo
	respCh chan error
}

type winInjector struct {
	cmdCh   chan inputCmd
	closeCh chan struct{}
	once    sync.Once
	pressed map[uint16]bool
}

func NewInjector() (Injector, error) {
	inj := &winInjector{
		cmdCh:   make(chan inputCmd, 64),
		closeCh: make(chan struct{}),
		pressed: make(map[uint16]bool),
	}
	go inj.loop()
	return inj, nil
}

func (w *winInjector) loop() {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	for {
		select {
		case <-w.closeCh:
			w.releaseAllOnThread()
			return
		case cmd := <-w.cmdCh:
			// Switch thread desktop so input works on UAC prompts & Winlogon lock screen!
			capture.SwitchToInputDesktop()
			err := w.execOnThread(cmd.ev, cmd.disp)
			if cmd.respCh != nil {
				cmd.respCh <- err
			}
		}
	}
}

func (w *winInjector) Handle(ev protocol.InputEvent, disp protocol.DisplayInfo) error {
	resp := make(chan error, 1)
	select {
	case <-w.closeCh:
		return fmt.Errorf("injector closed")
	case w.cmdCh <- inputCmd{ev: ev, disp: disp, respCh: resp}:
		return <-resp
	}
}

func (w *winInjector) ReleaseAll() {
	_ = w.Handle(protocol.InputEvent{Kind: "action", Action: "release_all"}, protocol.DisplayInfo{})
}

func (w *winInjector) Close() error {
	w.once.Do(func() {
		close(w.closeCh)
	})
	return nil
}

func (w *winInjector) execOnThread(ev protocol.InputEvent, disp protocol.DisplayInfo) error {
	switch ev.Kind {
	case "mouse_move":
		w.moveMouse(ev.X, ev.Y, disp)
	case "mouse_down":
		w.moveMouse(ev.X, ev.Y, disp)
		var flag uint32
		switch ev.Button {
		case 0:
			flag = mouseEventFLeftDown
		case 1:
			flag = mouseEventFMiddleDown
		case 2:
			flag = mouseEventFRightDown
		}
		if flag != 0 {
			sendMouseInput(0, 0, 0, flag)
		}
	case "mouse_up":
		w.moveMouse(ev.X, ev.Y, disp)
		var flag uint32
		switch ev.Button {
		case 0:
			flag = mouseEventFLeftUp
		case 1:
			flag = mouseEventFMiddleUp
		case 2:
			flag = mouseEventFRightUp
		}
		if flag != 0 {
			sendMouseInput(0, 0, 0, flag)
		}
	case "mouse_wheel":
		if ev.DY != 0 {
			// Smoothly scale macOS trackpad continuous pixel deltas vs discrete mouse notches
			scaled := -ev.DY
			if math.Abs(scaled) < 40 {
				scaled *= 2.5
			}
			delta := int32(math.Round(scaled))
			if delta == 0 {
				if ev.DY > 0 {
					delta = -30
				} else {
					delta = 30
				}
			}
			sendMouseInput(0, 0, uint32(delta), mouseEventFWheel)
		}
		if ev.DX != 0 {
			delta := int32(math.Round(ev.DX))
			sendMouseInput(0, 0, uint32(delta), mouseEventFHWheel)
		}
	case "text_commit":
		// Direct Unicode IME commit (OpenUU-inspired): type Chinese/Unicode directly from Mac IME
		// into Windows via KEYEVENTF_UNICODE with zero remote IME conflicts!
		if ev.Text != "" {
			sendUnicodeText(ev.Text)
		}
	case "key_down":
		if vk, ext, ok := domCodeToWinVK(ev.Code); ok {
			sendKeyInput(vk, ext, false)
			w.pressed[vk] = true
		}
	case "key_up":
		if vk, ext, ok := domCodeToWinVK(ev.Code); ok {
			sendKeyInput(vk, ext, true)
			delete(w.pressed, vk)
		}
	case "action":
		switch ev.Action {
		case "ctrl_alt_del":
			if procSendSAS.Find() == nil {
				_, _, _ = procSendSAS.Call(0) // AsUser = FALSE (requires LocalSystem + SoftwareSASGeneration)
			}
		case "lock_screen":
			_, _, _ = procLockWorkStation.Call()
		case "task_manager":
			sendKeyInput(0xA2, false, false) // LCtrl
			sendKeyInput(0xA0, false, false) // LShift
			sendKeyInput(0x1B, false, false) // Esc
			sendKeyInput(0x1B, false, true)
			sendKeyInput(0xA0, false, true)
			sendKeyInput(0xA2, false, true)
		case "release_all":
			w.releaseAllOnThread()
		}
	}
	return nil
}

func (w *winInjector) releaseAllOnThread() {
	for vk := range w.pressed {
		sendKeyInput(vk, isExtendedVK(vk), true)
		delete(w.pressed, vk)
	}
}

func (w *winInjector) moveMouse(nx, ny float64, disp protocol.DisplayInfo) {
	if nx < 0 {
		nx = 0
	}
	if nx > 1 {
		nx = 1
	}
	if ny < 0 {
		ny = 0
	}
	if ny > 1 {
		ny = 1
	}
	vx := int(int32(getMetric(smXVirtualScreen)))
	vy := int(int32(getMetric(smYVirtualScreen)))
	vw := int(int32(getMetric(smCXVirtualScreen)))
	vh := int(int32(getMetric(smCYVirtualScreen)))
	if vw <= 1 || vh <= 1 {
		return
	}

	px := float64(disp.X) + nx*float64(disp.Width)
	py := float64(disp.Y) + ny*float64(disp.Height)
	absX := int32(math.Round(((px - float64(vx)) * 65535.0) / float64(vw-1)))
	absY := int32(math.Round(((py - float64(vy)) * 65535.0) / float64(vh-1)))
	sendMouseInput(absX, absY, 0, mouseEventFMove|mouseEventFAbsolute|mouseEventFVirtualDesk)
}

func getMetric(idx uintptr) uintptr {
	r, _, _ := procGetSystemMetrics.Call(idx)
	return r
}

func sendMouseInput(dx, dy int32, data, flags uint32) {
	in := inputUnionMouse{
		Type: inputMouse,
		Mi: mouseInput{
			Dx:        dx,
			Dy:        dy,
			MouseData: data,
			DwFlags:   flags,
		},
	}
	_, _, _ = procSendInput.Call(1, uintptr(unsafe.Pointer(&in)), unsafe.Sizeof(in))
}

func sendKeyInput(vk uint16, extended bool, keyUp bool) {
	scan, _, _ := procMapVirtualKeyW.Call(uintptr(vk), 0)
	var flags uint32
	if extended {
		flags |= keyEventFExtendedKey
	}
	if keyUp {
		flags |= keyEventFKeyUp
	}
	in := inputUnionKeybd{
		Type: inputKeyboard,
		Ki: keybdInput{
			WVk:     vk,
			WScan:   uint16(scan),
			DwFlags: flags,
		},
	}
	_, _, _ = procSendInput.Call(1, uintptr(unsafe.Pointer(&in)), unsafe.Sizeof(in))
}

func sendUnicodeText(text string) {
	u16 := utf16.Encode([]rune(text))
	if len(u16) == 0 {
		return
	}
	inputs := make([]inputUnionKeybd, 0, len(u16)*2)
	for _, code := range u16 {
		inputs = append(inputs,
			inputUnionKeybd{
				Type: inputKeyboard,
				Ki:   keybdInput{WVk: 0, WScan: code, DwFlags: keyEventFUnicode},
			},
			inputUnionKeybd{
				Type: inputKeyboard,
				Ki:   keybdInput{WVk: 0, WScan: code, DwFlags: keyEventFUnicode | keyEventFKeyUp},
			},
		)
	}
	_, _, _ = procSendInput.Call(
		uintptr(len(inputs)),
		uintptr(unsafe.Pointer(&inputs[0])),
		unsafe.Sizeof(inputs[0]),
	)
}

func isExtendedVK(vk uint16) bool {
	switch vk {
	case 0xA3, 0xA5, 0x5B, 0x5C, 0x2D, 0x2E, 0x24, 0x23, 0x21, 0x22, 0x25, 0x26, 0x27, 0x28:
		return true
	}
	return false
}

// domCodeToWinVK maps standard DOM KeyboardEvent.code values to Windows Virtual Keys.
func domCodeToWinVK(code string) (uint16, bool, bool) {
	if len(code) == 4 && code[:3] == "Key" && code[3] >= 'A' && code[3] <= 'Z' {
		return uint16(code[3]), false, true
	}
	if len(code) == 6 && code[:5] == "Digit" && code[5] >= '0' && code[5] <= '9' {
		return uint16(code[5]), false, true
	}
	if vk, ok := winCodeMap[code]; ok {
		return vk, isExtendedVK(vk), true
	}
	return 0, false, false
}

var winCodeMap = map[string]uint16{
	"Backspace":      0x08,
	"Tab":            0x09,
	"Enter":          0x0D,
	"NumpadEnter":    0x0D,
	"ShiftLeft":      0xA0,
	"ShiftRight":     0xA1,
	"ControlLeft":    0xA2,
	"ControlRight":   0xA3,
	"AltLeft":        0xA4,
	"AltRight":       0xA5,
	"Pause":          0x13,
	"CapsLock":       0x14,
	"Escape":         0x1B,
	"Space":          0x20,
	"PageUp":         0x21,
	"PageDown":       0x22,
	"End":            0x23,
	"Home":           0x24,
	"ArrowLeft":      0x25,
	"ArrowUp":        0x26,
	"ArrowRight":     0x27,
	"ArrowDown":      0x28,
	"PrintScreen":    0x2C,
	"Insert":         0x2D,
	"Delete":         0x2E,
	"MetaLeft":       0x5B,
	"MetaRight":      0x5C,
	"ContextMenu":    0x5D,
	"Numpad0":        0x60,
	"Numpad1":        0x61,
	"Numpad2":        0x62,
	"Numpad3":        0x63,
	"Numpad4":        0x64,
	"Numpad5":        0x65,
	"Numpad6":        0x66,
	"Numpad7":        0x67,
	"Numpad8":        0x68,
	"Numpad9":        0x69,
	"NumpadMultiply": 0x6A,
	"NumpadAdd":      0x6B,
	"NumpadSubtract": 0x6D,
	"NumpadDecimal":  0x6E,
	"NumpadDivide":   0x6F,
	"F1":             0x70,
	"F2":             0x71,
	"F3":             0x72,
	"F4":             0x73,
	"F5":             0x74,
	"F6":             0x75,
	"F7":             0x76,
	"F8":             0x77,
	"F9":             0x78,
	"F10":            0x79,
	"F11":            0x7A,
	"F12":            0x7B,
	"NumLock":        0x90,
	"ScrollLock":     0x91,
	"Semicolon":      0xBA,
	"Equal":          0xBB,
	"Comma":          0xBC,
	"Minus":          0xBD,
	"Period":         0xBE,
	"Slash":          0xBF,
	"Backquote":      0xC0,
	"BracketLeft":    0xDB,
	"Backslash":      0xDC,
	"BracketRight":   0xDD,
	"Quote":          0xDE,
}
