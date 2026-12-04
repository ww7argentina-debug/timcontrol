//go:build linux

package input

import (
	"encoding/binary"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"unsafe"

	"github.com/jezek/xgb"
	"github.com/jezek/xgb/xproto"
	"github.com/jezek/xgb/xtest"
	"github.com/timcontrol/timcontrol/pkg/protocol"
	"golang.org/x/sys/unix"
)

// Linux kernel uinput ioctl constants (architecture-independent on x86_64/arm64 Linux).
const (
	uiSetEvBit    = 0x40045564
	uiSetKeyBit   = 0x40045565
	uiSetRelBit   = 0x40045566
	uiSetAbsBit   = 0x40045567
	uiDevCreate   = 0x5501
	uiDevDestroy  = 0x5502
	evSyn         = 0x00
	evKey         = 0x01
	evRel         = 0x02
	evAbs         = 0x03
	synReport     = 0x00
	relWheel      = 0x08
	relHWheel     = 0x06
	absX          = 0x00
	absY          = 0x01
	btnLeft       = 0x110
	btnRight      = 0x111
	btnMiddle     = 0x112
	busVirtual    = 0x06
)

type uinputUserDev struct {
	Name       [80]byte
	ID         struct{ BusType, Vendor, Product, Version uint16 }
	FFEffects  uint32
	AbsMax     [64]int32
	AbsMin     [64]int32
	AbsFuzz    [64]int32
	AbsFlat    [64]int32
}

type linuxInputEvent struct {
	Sec   int64
	Usec  int64
	Type  uint16
	Code  uint16
	Value int32
}

type linuxInjector struct {
	mu         sync.Mutex
	conn       *xgb.Conn
	root       xproto.Window
	xtestReady bool
	uinputFile *os.File
	pressed    map[uint16]bool
}

// NewInjector initializes a hybrid Linux injector:
// - X11 XTest (works on Ubuntu Desktop, GDM, Xorg-dummy, AND Xvfb with exact coordinates)
// - Kernel /dev/uinput fallback (works on Wayland, TTY, and lockscreens when running as root)
func NewInjector() (Injector, error) {
	inj := &linuxInjector{
		pressed: make(map[uint16]bool),
	}
	_ = inj.ensureX11()
	inj.initUInput()
	return inj, nil
}

func (l *linuxInjector) initUInput() {
	f, err := os.OpenFile("/dev/uinput", os.O_WRONLY|unix.O_NONBLOCK, 0)
	if err != nil {
		return
	}
	fd := int(f.Fd())
	_ = unix.IoctlSetInt(fd, uiSetEvBit, evSyn)
	_ = unix.IoctlSetInt(fd, uiSetEvBit, evKey)
	_ = unix.IoctlSetInt(fd, uiSetEvBit, evAbs)
	_ = unix.IoctlSetInt(fd, uiSetEvBit, evRel)
	_ = unix.IoctlSetInt(fd, uiSetAbsBit, absX)
	_ = unix.IoctlSetInt(fd, uiSetAbsBit, absY)
	_ = unix.IoctlSetInt(fd, uiSetRelBit, relWheel)
	_ = unix.IoctlSetInt(fd, uiSetRelBit, relHWheel)
	_ = unix.IoctlSetInt(fd, uiSetKeyBit, btnLeft)
	_ = unix.IoctlSetInt(fd, uiSetKeyBit, btnRight)
	_ = unix.IoctlSetInt(fd, uiSetKeyBit, btnMiddle)
	for kc := 1; kc <= 248; kc++ {
		_ = unix.IoctlSetInt(fd, uiSetKeyBit, kc)
	}

	var dev uinputUserDev
	copy(dev.Name[:], "TimControl Virtual Input")
	dev.ID.BusType = busVirtual
	dev.ID.Vendor = 0x1234
	dev.ID.Product = 0x5678
	dev.ID.Version = 1
	dev.AbsMin[absX] = 0
	dev.AbsMax[absX] = 65535
	dev.AbsMin[absY] = 0
	dev.AbsMax[absY] = 65535

	raw := unsafe.Slice((*byte)(unsafe.Pointer(&dev)), unsafe.Sizeof(dev))
	if _, err := f.Write(raw); err != nil {
		_ = f.Close()
		return
	}
	if _, _, errno := unix.Syscall(unix.SYS_IOCTL, f.Fd(), uiDevCreate, 0); errno != 0 {
		_ = f.Close()
		return
	}
	l.uinputFile = f
}

func (l *linuxInjector) ensureX11() error {
	if l.conn != nil && l.xtestReady {
		return nil
	}
	if l.conn != nil {
		l.conn.Close()
		l.conn = nil
	}
	displays := []string{}
	if env := os.Getenv("DISPLAY"); env != "" {
		displays = append(displays, env)
	}
	if entries, err := os.ReadDir("/tmp/.X11-unix"); err == nil {
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), "X") {
				displays = append(displays, ":"+strings.TrimPrefix(e.Name(), "X"))
			}
		}
	}
	sort.Strings(displays)
	if len(displays) == 0 {
		displays = []string{":0", ":1", ":99"}
	}

	var auths []string
	if a := os.Getenv("XAUTHORITY"); a != "" {
		auths = append(auths, a)
	}
	auths = append(auths, "")
	for _, g := range []string{"/run/user/*/gdm/Xauthority", "/run/gdm3/auth-for-*/database", "/var/run/lightdm/root/*", "/home/*/.Xauthority", "/root/.Xauthority"} {
		if m, err := filepath.Glob(g); err == nil {
			auths = append(auths, m...)
		}
	}

	for _, d := range displays {
		for _, a := range auths {
			if a != "" {
				_ = os.Setenv("XAUTHORITY", a)
			} else {
				_ = os.Unsetenv("XAUTHORITY")
			}
			conn, err := xgb.NewConnDisplay(d)
			if err != nil {
				continue
			}
			if err := xtest.Init(conn); err != nil {
				conn.Close()
				continue
			}
			setup := xproto.Setup(conn)
			if setup == nil || len(setup.Roots) == 0 {
				conn.Close()
				continue
			}
			l.conn = conn
			l.root = setup.DefaultScreen(conn).Root
			l.xtestReady = true
			return nil
		}
	}
	return nil
}

func (l *linuxInjector) emitUInput(typ, code uint16, val int32) {
	if l.uinputFile == nil {
		return
	}
	ev := linuxInputEvent{Type: typ, Code: code, Value: val}
	var buf [24]byte
	binary.LittleEndian.PutUint64(buf[0:8], uint64(ev.Sec))
	binary.LittleEndian.PutUint64(buf[8:16], uint64(ev.Usec))
	binary.LittleEndian.PutUint16(buf[16:18], ev.Type)
	binary.LittleEndian.PutUint16(buf[18:20], ev.Code)
	binary.LittleEndian.PutUint32(buf[20:24], uint32(ev.Value))
	_, _ = l.uinputFile.Write(buf[:])
}

func (l *linuxInjector) syncUInput() {
	l.emitUInput(evSyn, synReport, 0)
}

func (l *linuxInjector) Handle(ev protocol.InputEvent, disp protocol.DisplayInfo) error {
	l.mu.Lock()
	defer l.mu.Unlock()

	_ = l.ensureX11()
	useXTest := l.conn != nil && l.xtestReady

	px := int16(disp.X + int(math.Round(ev.X*float64(disp.Width))))
	py := int16(disp.Y + int(math.Round(ev.Y*float64(disp.Height))))

	switch ev.Kind {
	case "mouse_move":
		if useXTest {
			xtest.FakeInput(l.conn, xproto.MotionNotify, 0, 0, l.root, px, py, 0)
		} else {
			l.emitUInput(evAbs, absX, int32(math.Round(ev.X*65535)))
			l.emitUInput(evAbs, absY, int32(math.Round(ev.Y*65535)))
			l.syncUInput()
		}
	case "mouse_down":
		if useXTest {
			xtest.FakeInput(l.conn, xproto.MotionNotify, 0, 0, l.root, px, py, 0)
			xtest.FakeInput(l.conn, xproto.ButtonPress, x11MouseButton(ev.Button), 0, l.root, 0, 0, 0)
		} else {
			l.emitUInput(evAbs, absX, int32(math.Round(ev.X*65535)))
			l.emitUInput(evAbs, absY, int32(math.Round(ev.Y*65535)))
			l.emitUInput(evKey, evdevMouseButton(ev.Button), 1)
			l.syncUInput()
		}
	case "mouse_up":
		if useXTest {
			xtest.FakeInput(l.conn, xproto.MotionNotify, 0, 0, l.root, px, py, 0)
			xtest.FakeInput(l.conn, xproto.ButtonRelease, x11MouseButton(ev.Button), 0, l.root, 0, 0, 0)
		} else {
			l.emitUInput(evKey, evdevMouseButton(ev.Button), 0)
			l.syncUInput()
		}
	case "mouse_wheel":
		if useXTest {
			if ev.DY < 0 {
				xtest.FakeInput(l.conn, xproto.ButtonPress, 4, 0, l.root, 0, 0, 0)
				xtest.FakeInput(l.conn, xproto.ButtonRelease, 4, 0, l.root, 0, 0, 0)
			} else if ev.DY > 0 {
				xtest.FakeInput(l.conn, xproto.ButtonPress, 5, 0, l.root, 0, 0, 0)
				xtest.FakeInput(l.conn, xproto.ButtonRelease, 5, 0, l.root, 0, 0, 0)
			}
		} else {
			if ev.DY < 0 {
				l.emitUInput(evRel, relWheel, 1)
			} else if ev.DY > 0 {
				l.emitUInput(evRel, relWheel, -1)
			}
			l.syncUInput()
		}
	case "key_down":
		if kc, ok := domCodeToEvdev[ev.Code]; ok {
			if useXTest {
				xtest.FakeInput(l.conn, xproto.KeyPress, byte(kc+8), 0, l.root, 0, 0, 0)
			} else {
				l.emitUInput(evKey, kc, 1)
				l.syncUInput()
			}
			l.pressed[kc] = true
		}
	case "key_up":
		if kc, ok := domCodeToEvdev[ev.Code]; ok {
			if useXTest {
				xtest.FakeInput(l.conn, xproto.KeyRelease, byte(kc+8), 0, l.root, 0, 0, 0)
			} else {
				l.emitUInput(evKey, kc, 0)
				l.syncUInput()
			}
			delete(l.pressed, kc)
		}
	case "text_commit":
		if ev.Text != "" {
			if path, err := exec.LookPath("xdotool"); err == nil {
				cmd := exec.Command(path, "type", "--clearmodifiers", "--delay", "1", ev.Text)
				_ = cmd.Run()
			}
		}
	case "action":
		switch ev.Action {
		case "lock_screen":
			_ = exec.Command("loginctl", "lock-sessions").Start()
		case "release_all":
			l.releaseAllLocked()
		}
	}
	return nil
}

func (l *linuxInjector) releaseAllLocked() {
	useXTest := l.conn != nil && l.xtestReady
	for kc := range l.pressed {
		if useXTest {
			xtest.FakeInput(l.conn, xproto.KeyRelease, byte(kc+8), 0, l.root, 0, 0, 0)
		} else {
			l.emitUInput(evKey, kc, 0)
		}
		delete(l.pressed, kc)
	}
	if !useXTest {
		l.syncUInput()
	}
}

func (l *linuxInjector) ReleaseAll() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.releaseAllLocked()
}

func (l *linuxInjector) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.releaseAllLocked()
	if l.conn != nil {
		l.conn.Close()
		l.conn = nil
	}
	if l.uinputFile != nil {
		_, _, _ = unix.Syscall(unix.SYS_IOCTL, l.uinputFile.Fd(), uiDevDestroy, 0)
		_ = l.uinputFile.Close()
		l.uinputFile = nil
	}
	return nil
}

func x11MouseButton(btn int) byte {
	switch btn {
	case 0:
		return 1
	case 1:
		return 2
	case 2:
		return 3
	default:
		return 1
	}
}

func evdevMouseButton(btn int) uint16 {
	switch btn {
	case 0:
		return btnLeft
	case 1:
		return btnMiddle
	case 2:
		return btnRight
	default:
		return btnLeft
	}
}

// Standard Linux input-event-codes.h evdev keycodes (X11 keycode = evdev + 8).
var domCodeToEvdev = map[string]uint16{
	"Escape":         1,
	"Digit1":         2,
	"Digit2":         3,
	"Digit3":         4,
	"Digit4":         5,
	"Digit5":         6,
	"Digit6":         7,
	"Digit7":         8,
	"Digit8":         9,
	"Digit9":         10,
	"Digit0":         11,
	"Minus":          12,
	"Equal":          13,
	"Backspace":      14,
	"Tab":            15,
	"KeyQ":           16,
	"KeyW":           17,
	"KeyE":           18,
	"KeyR":           19,
	"KeyT":           20,
	"KeyY":           21,
	"KeyU":           22,
	"KeyI":           23,
	"KeyO":           24,
	"KeyP":           25,
	"BracketLeft":    26,
	"BracketRight":   27,
	"Enter":          28,
	"ControlLeft":    29,
	"KeyA":           30,
	"KeyS":           31,
	"KeyD":           32,
	"KeyF":           33,
	"KeyG":           34,
	"KeyH":           35,
	"KeyJ":           36,
	"KeyK":           37,
	"KeyL":           38,
	"Semicolon":      39,
	"Quote":          40,
	"Backquote":      41,
	"ShiftLeft":      42,
	"Backslash":      43,
	"KeyZ":           44,
	"KeyX":           45,
	"KeyC":           46,
	"KeyV":           47,
	"KeyB":           48,
	"KeyN":           49,
	"KeyM":           50,
	"Comma":          51,
	"Period":         52,
	"Slash":          53,
	"ShiftRight":     54,
	"NumpadMultiply": 55,
	"AltLeft":        56,
	"Space":          57,
	"CapsLock":       58,
	"F1":             59,
	"F2":             60,
	"F3":             61,
	"F4":             62,
	"F5":             63,
	"F6":             64,
	"F7":             65,
	"F8":             66,
	"F9":             67,
	"F10":            68,
	"NumLock":        69,
	"ScrollLock":     70,
	"Numpad7":        71,
	"Numpad8":        72,
	"Numpad9":        73,
	"NumpadSubtract": 74,
	"Numpad4":        75,
	"Numpad5":        76,
	"Numpad6":        77,
	"NumpadAdd":      78,
	"Numpad1":        79,
	"Numpad2":        80,
	"Numpad3":        81,
	"Numpad0":        82,
	"NumpadDecimal":  83,
	"F11":            87,
	"F12":            88,
	"NumpadEnter":    96,
	"ControlRight":   97,
	"NumpadDivide":   98,
	"PrintScreen":    99,
	"AltRight":       100,
	"Home":           102,
	"ArrowUp":        103,
	"PageUp":         104,
	"ArrowLeft":      105,
	"ArrowRight":     106,
	"End":            107,
	"ArrowDown":      108,
	"PageDown":       109,
	"Insert":         110,
	"Delete":         111,
	"Pause":          119,
	"MetaLeft":       125,
	"MetaRight":      126,
	"ContextMenu":    127,
}
