//go:build linux

package input

import (
	"bytes"
	"encoding/binary"
	"log"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/jezek/xgb"
	"github.com/jezek/xgb/xproto"
	"github.com/jezek/xgb/xtest"
	"github.com/timcontrol/timcontrol/pkg/protocol"
	"golang.org/x/sys/unix"
)

// Linux kernel uinput ioctl constants (architecture-independent on x86_64/arm64 Linux).
const (
	uiSetEvBit   = 0x40045564
	uiSetKeyBit  = 0x40045565
	uiSetRelBit  = 0x40045566
	uiSetAbsBit  = 0x40045567
	uiDevCreate  = 0x5501
	uiDevDestroy = 0x5502
	evSyn        = 0x00
	evKey        = 0x01
	evRel        = 0x02
	evAbs        = 0x03
	synReport    = 0x00
	relWheel     = 0x08
	relHWheel    = 0x06
	absX         = 0x00
	absY         = 0x01
	btnLeft      = 0x110
	btnRight     = 0x111
	btnMiddle    = 0x112
	busUSB       = 0x03
)

type uinputUserDev struct {
	Name      [80]byte
	ID        struct{ BusType, Vendor, Product, Version uint16 }
	FFEffects uint32
	AbsMax    [64]int32
	AbsMin    [64]int32
	AbsFuzz   [64]int32
	AbsFlat   [64]int32
}

type linuxInputEvent struct {
	Sec   int64
	Usec  int64
	Type  uint16
	Code  uint16
	Value int32
}

type linuxInjector struct {
	mu            sync.Mutex
	conn          *xgb.Conn
	root          xproto.Window
	screenW       int
	screenH       int
	displayName   string
	xauthPath     string
	xtestReady    bool
	waylandMode   bool
	lastProbeAt   time.Time
	uinputPtr     *os.File // Separate pure absolute pointer/tablet device for libinput compatibility
	uinputKbd     *os.File // Separate pure keyboard device for libinput compatibility
	pressed       map[uint16]bool
	loggedErrOnce bool
	loggedMoveCnt int
	loggedActCnt  int
}

// NewInjector initializes a hybrid Linux injector:
// - X11 XTest (fixed xproto.WindowNone root for clicks/keys + checked auto-reconnect)
// - Separate kernel /dev/uinput Virtual Pointer + Virtual Keyboard (works natively on Wayland, X11, GDM, lockscreens)
func NewInjector() (Injector, error) {
	inj := &linuxInjector{
		pressed: make(map[uint16]bool),
	}
	inj.initUInputDevices()
	_ = inj.ensureX11()
	return inj, nil
}

func (l *linuxInjector) initUInputDevices() {
	// 1. Pure Virtual Absolute Pointer (matches QEMU usb-tablet without INPUT_PROP_DIRECT so udev sets ID_INPUT_MOUSE=1
	// and libinput classifies it as a true absolute pointer instead of a touchscreen on BOTH Wayland & X11!)
	if f, err := os.OpenFile("/dev/uinput", os.O_WRONLY|unix.O_NONBLOCK, 0); err == nil {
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

		var dev uinputUserDev
		copy(dev.Name[:], "TimControl Virtual Pointer")
		dev.ID.BusType = busUSB
		dev.ID.Vendor = 0x1234
		dev.ID.Product = 0x5678
		dev.ID.Version = 2
		dev.AbsMin[absX] = 0
		dev.AbsMax[absX] = 65535
		dev.AbsMin[absY] = 0
		dev.AbsMax[absY] = 65535

		raw := unsafe.Slice((*byte)(unsafe.Pointer(&dev)), unsafe.Sizeof(dev))
		if _, err := f.Write(raw); err == nil {
			if _, _, errno := unix.Syscall(unix.SYS_IOCTL, f.Fd(), uiDevCreate, 0); errno == 0 {
				l.uinputPtr = f
			} else {
				log.Printf("[input:linux] uinput pointer UI_DEV_CREATE failed: %v", errno)
				_ = f.Close()
			}
		} else {
			log.Printf("[input:linux] uinput pointer write dev failed: %v", err)
			_ = f.Close()
		}
	} else {
		log.Printf("[input:linux] /dev/uinput unavailable for pointer: %v", err)
	}

	// 2. Pure Virtual Keyboard (separated from pointer so udev/libinput cleanly assigns ID_INPUT_KEYBOARD=1)
	if f, err := os.OpenFile("/dev/uinput", os.O_WRONLY|unix.O_NONBLOCK, 0); err == nil {
		fd := int(f.Fd())
		_ = unix.IoctlSetInt(fd, uiSetEvBit, evSyn)
		_ = unix.IoctlSetInt(fd, uiSetEvBit, evKey)
		for kc := 1; kc <= 248; kc++ {
			_ = unix.IoctlSetInt(fd, uiSetKeyBit, kc)
		}

		var dev uinputUserDev
		copy(dev.Name[:], "TimControl Virtual Keyboard")
		dev.ID.BusType = busUSB
		dev.ID.Vendor = 0x1234
		dev.ID.Product = 0x5679
		dev.ID.Version = 2

		raw := unsafe.Slice((*byte)(unsafe.Pointer(&dev)), unsafe.Sizeof(dev))
		if _, err := f.Write(raw); err == nil {
			if _, _, errno := unix.Syscall(unix.SYS_IOCTL, f.Fd(), uiDevCreate, 0); errno == 0 {
				l.uinputKbd = f
			} else {
				log.Printf("[input:linux] uinput keyboard UI_DEV_CREATE failed: %v", errno)
				_ = f.Close()
			}
		} else {
			log.Printf("[input:linux] uinput keyboard write dev failed: %v", err)
			_ = f.Close()
		}
	}
	log.Printf("[input:linux] uinput initialized (ptr=%v kbd=%v)", l.uinputPtr != nil, l.uinputKbd != nil)
}

type desktopEnvProbe struct {
	display   string
	xauth     string
	isWayland bool
	uid       uint32
	pid       int
}

func probeActiveDesktopEnv() []desktopEnvProbe {
	procs, err := os.ReadDir("/proc")
	if err != nil {
		return nil
	}
	wantNames := map[string]bool{
		"gnome-shell":   true,
		"gnome-session": true,
		"xfce4-session": true,
		"plasmashell":   true,
		"mate-session":  true,
		"cinnamon":      true,
		"lxsession":     true,
		"openbox":       true,
	}
	var out []desktopEnvProbe
	for _, p := range procs {
		if !p.IsDir() || len(p.Name()) == 0 || p.Name()[0] < '0' || p.Name()[0] > '9' {
			continue
		}
		pid, err := strconv.Atoi(p.Name())
		if err != nil {
			continue
		}
		procDir := filepath.Join("/proc", p.Name())
		commBytes, err := os.ReadFile(filepath.Join(procDir, "comm"))
		if err != nil {
			continue
		}
		comm := strings.TrimSpace(string(commBytes))
		if !wantNames[comm] {
			continue
		}
		var uid uint32
		if fi, err := os.Stat(procDir); err == nil {
			if st, ok := fi.Sys().(*syscall.Stat_t); ok {
				uid = st.Uid
			}
		}
		envBytes, err := os.ReadFile(filepath.Join(procDir, "environ"))
		if err != nil {
			continue
		}
		var disp, xauth, sessType, waylandDisp string
		for _, kv := range bytes.Split(envBytes, []byte{0}) {
			s := string(kv)
			if strings.HasPrefix(s, "DISPLAY=") {
				disp = strings.TrimPrefix(s, "DISPLAY=")
			} else if strings.HasPrefix(s, "XAUTHORITY=") {
				xauth = strings.TrimPrefix(s, "XAUTHORITY=")
			} else if strings.HasPrefix(s, "XDG_SESSION_TYPE=") {
				sessType = strings.TrimPrefix(s, "XDG_SESSION_TYPE=")
			} else if strings.HasPrefix(s, "WAYLAND_DISPLAY=") {
				waylandDisp = strings.TrimPrefix(s, "WAYLAND_DISPLAY=")
			}
		}
		if disp != "" || waylandDisp != "" {
			out = append(out, desktopEnvProbe{
				display:   disp,
				xauth:     xauth,
				isWayland: strings.EqualFold(sessType, "wayland") || waylandDisp != "",
				uid:       uid,
				pid:       pid,
			})
		}
	}
	// Real logged-in user sessions (UID >= 1000) ALWAYS beat GDM/LightDM greeters (UID < 1000)
	sort.Slice(out, func(i, j int) bool {
		hi := out[i].uid >= 1000
		hj := out[j].uid >= 1000
		if hi != hj {
			return hi
		}
		return out[i].pid > out[j].pid
	})
	return out
}

func (l *linuxInjector) resetX11Locked() {
	if l.conn != nil {
		l.conn.Close()
		l.conn = nil
	}
	l.xtestReady = false
	l.displayName = ""
	l.xauthPath = ""
}

func (l *linuxInjector) ensureX11() error {
	// Throttle /proc + X11 probes so 60Hz mouse movement never blocks on filesystem scans.
	if !l.lastProbeAt.IsZero() && time.Since(l.lastProbeAt) < 3*time.Second {
		return nil
	}
	l.lastProbeAt = time.Now()

	probes := probeActiveDesktopEnv()
	if len(probes) > 0 {
		l.waylandMode = probes[0].isWayland
	} else {
		l.waylandMode = false
	}

	if l.conn != nil && l.xtestReady {
		wantDisp := os.Getenv("DISPLAY")
		if len(probes) > 0 && probes[0].display != "" {
			wantDisp = probes[0].display
		}
		if wantDisp == "" || wantDisp == l.displayName {
			return nil
		}
		// Active display changed (e.g. GDM :0 -> User :1)! Reconnect cleanly.
		l.resetX11Locked()
	}

	type cand struct{ disp, auth string }
	var cands []cand
	seen := make(map[string]bool)
	add := func(d, a string) {
		if d == "" {
			return
		}
		k := d + "|" + a
		if !seen[k] {
			seen[k] = true
			cands = append(cands, cand{d, a})
		}
	}

	// 1. Prefer the exact active logged-in desktop session (UID >= 1000 first)
	for _, p := range probes {
		if p.display != "" {
			add(p.display, p.xauth)
		}
	}
	if d := os.Getenv("DISPLAY"); d != "" {
		add(d, os.Getenv("XAUTHORITY"))
	}

	// 2. Fallback scan of /tmp/.X11-unix (higher display numbers first so :1 user session beats :0 GDM)
	var displays []string
	if entries, err := os.ReadDir("/tmp/.X11-unix"); err == nil {
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), "X") {
				displays = append(displays, ":"+strings.TrimPrefix(e.Name(), "X"))
			}
		}
	}
	sort.Sort(sort.Reverse(sort.StringSlice(displays)))
	if len(displays) == 0 {
		displays = []string{":1", ":0", ":99"}
	}

	var auths []string
	for _, g := range []string{
		"/run/user/*/gdm/Xauthority",
		"/run/user/*/.mutter-Xwaylandauth.*",
		"/home/*/.Xauthority",
		"/run/gdm3/auth-for-*/database",
		"/var/run/lightdm/root/*",
		"/root/.Xauthority",
	} {
		if m, err := filepath.Glob(g); err == nil {
			auths = append(auths, m...)
		}
	}
	auths = append(auths, "")

	for _, d := range displays {
		for _, a := range auths {
			add(d, a)
		}
	}

	for _, c := range cands {
		if c.auth != "" {
			_ = os.Setenv("XAUTHORITY", c.auth)
		} else {
			_ = os.Unsetenv("XAUTHORITY")
		}
		conn, err := xgb.NewConnDisplay(c.disp)
		if err != nil {
			continue
		}
		if err := xtest.Init(conn); err != nil {
			conn.Close()
			continue
		}
		// Complete XTEST version handshake & mark client impervious to server grabs
		_, _ = xtest.GetVersion(conn, 2, 2).Reply()
		xtest.GrabControl(conn, true)
		setup := xproto.Setup(conn)
		if setup == nil || len(setup.Roots) == 0 {
			conn.Close()
			continue
		}
		scr := setup.DefaultScreen(conn)
		l.conn = conn
		l.root = scr.Root
		l.screenW = int(scr.WidthInPixels)
		l.screenH = int(scr.HeightInPixels)
		l.displayName = c.disp
		l.xauthPath = c.auth
		l.xtestReady = true
		log.Printf("[input:linux] connected XTest on %s (%dx%d wayland=%v uinputPtr=%v uinputKbd=%v)",
			c.disp, l.screenW, l.screenH, l.waylandMode, l.uinputPtr != nil, l.uinputKbd != nil)
		return nil
	}
	return nil
}

func writeUInputEvent(f *os.File, typ, code uint16, val int32) bool {
	if f == nil {
		return false
	}
	ev := linuxInputEvent{Type: typ, Code: code, Value: val}
	var buf [24]byte
	binary.LittleEndian.PutUint64(buf[0:8], uint64(ev.Sec))
	binary.LittleEndian.PutUint64(buf[8:16], uint64(ev.Usec))
	binary.LittleEndian.PutUint16(buf[16:18], ev.Type)
	binary.LittleEndian.PutUint16(buf[18:20], ev.Code)
	binary.LittleEndian.PutUint32(buf[20:24], uint32(ev.Value))
	if _, err := f.Write(buf[:]); err != nil {
		log.Printf("[input:linux] uinput write(type=%d code=%d val=%d) failed: %v", typ, code, val, err)
		return false
	}
	return true
}

func syncUInput(f *os.File) bool {
	return writeUInputEvent(f, evSyn, synReport, 0)
}

func (l *linuxInjector) sendXTestChecked(typ byte, detail byte, root xproto.Window, rx, ry int16) bool {
	if l.conn == nil || !l.xtestReady {
		return false
	}
	if err := xtest.FakeInputChecked(l.conn, typ, detail, 0, root, rx, ry, 0).Check(); err != nil {
		if !l.loggedErrOnce {
			l.loggedErrOnce = true
			log.Printf("[input:linux] XTest FakeInput(type=%d detail=%d) failed on %s: %v (resetting & falling back to uinput)",
				typ, detail, l.displayName, err)
		}
		l.resetX11Locked()
		return false
	}
	return true
}

func (l *linuxInjector) Handle(ev protocol.InputEvent, disp protocol.DisplayInfo) error {
	l.mu.Lock()
	defer l.mu.Unlock()

	_ = l.ensureX11()

	// Prefer native kernel /dev/uinput Virtual Pointer + Virtual Keyboard whenever available:
	// works universally across X11 Xorg (via libinput), Wayland (Mutter/KWin), GDM login & lockscreens!
	// Fall back to checked XTest automatically when /dev/uinput is unavailable (e.g. unprivileged containers/Xvfb).
	preferUInputPtr := l.uinputPtr != nil
	preferUInputKbd := l.uinputKbd != nil
	useXTest := l.conn != nil && l.xtestReady

	nx := math.Max(0, math.Min(1, ev.X))
	ny := math.Max(0, math.Min(1, ev.Y))
	pxF := float64(disp.X) + nx*float64(max(1, disp.Width-1))
	pyF := float64(disp.Y) + ny*float64(max(1, disp.Height-1))
	px := int16(math.Round(pxF))
	py := int16(math.Round(pyF))

	// Normalize against total X11 virtual desktop if known (for multi-monitor accuracy), else normalized 0..1
	absNX, absNY := nx, ny
	if l.screenW > 1 && l.screenH > 1 && disp.Width > 0 && disp.Height > 0 {
		absNX = math.Max(0, math.Min(1, pxF/float64(l.screenW-1)))
		absNY = math.Max(0, math.Min(1, pyF/float64(l.screenH-1)))
	}
	absPosX := int32(math.Round(absNX * 65535))
	absPosY := int32(math.Round(absNY * 65535))

	if ev.Kind == "mouse_move" {
		if l.loggedMoveCnt < 2 {
			l.loggedMoveCnt++
			log.Printf("[input:linux] rx %s nx=%.3f ny=%.3f -> abs=(%d,%d) px=(%d,%d) uinputPtr=%v xtest=%v",
				ev.Kind, nx, ny, absPosX, absPosY, px, py, preferUInputPtr, useXTest)
		}
	} else if l.loggedActCnt < 10 {
		l.loggedActCnt++
		log.Printf("[input:linux] rx %s btn=%d code=%q text=%q -> abs=(%d,%d) px=(%d,%d) uinput=(%v,%v) xtest=%v",
			ev.Kind, ev.Button, ev.Code, ev.Text, absPosX, absPosY, px, py, preferUInputPtr, preferUInputKbd, useXTest)
	}

	switch ev.Kind {
	case "mouse_move":
		if preferUInputPtr &&
			writeUInputEvent(l.uinputPtr, evAbs, absX, absPosX) &&
			writeUInputEvent(l.uinputPtr, evAbs, absY, absPosY) &&
			syncUInput(l.uinputPtr) {
			return nil
		}
		if useXTest {
			l.sendXTestChecked(xproto.MotionNotify, 0, l.root, px, py)
		}

	case "mouse_down":
		if preferUInputPtr &&
			writeUInputEvent(l.uinputPtr, evAbs, absX, absPosX) &&
			writeUInputEvent(l.uinputPtr, evAbs, absY, absPosY) &&
			writeUInputEvent(l.uinputPtr, evKey, evdevMouseButton(ev.Button), 1) &&
			syncUInput(l.uinputPtr) {
			return nil
		}
		if useXTest {
			_ = l.sendXTestChecked(xproto.MotionNotify, 0, l.root, px, py) &&
				l.sendXTestChecked(xproto.ButtonPress, x11MouseButton(ev.Button), xproto.WindowNone, 0, 0)
		}

	case "mouse_up":
		if preferUInputPtr &&
			writeUInputEvent(l.uinputPtr, evAbs, absX, absPosX) &&
			writeUInputEvent(l.uinputPtr, evAbs, absY, absPosY) &&
			writeUInputEvent(l.uinputPtr, evKey, evdevMouseButton(ev.Button), 0) &&
			syncUInput(l.uinputPtr) {
			return nil
		}
		if useXTest {
			_ = l.sendXTestChecked(xproto.MotionNotify, 0, l.root, px, py) &&
				l.sendXTestChecked(xproto.ButtonRelease, x11MouseButton(ev.Button), xproto.WindowNone, 0, 0)
		}

	case "mouse_wheel":
		if preferUInputPtr {
			ok := true
			if ev.DY < 0 {
				ok = writeUInputEvent(l.uinputPtr, evRel, relWheel, 1)
			} else if ev.DY > 0 {
				ok = writeUInputEvent(l.uinputPtr, evRel, relWheel, -1)
			}
			if ok && ev.DX < 0 {
				ok = writeUInputEvent(l.uinputPtr, evRel, relHWheel, -1)
			} else if ok && ev.DX > 0 {
				ok = writeUInputEvent(l.uinputPtr, evRel, relHWheel, 1)
			}
			if ok && syncUInput(l.uinputPtr) {
				return nil
			}
		}
		if useXTest {
			ok := true
			if ev.DY < 0 {
				ok = l.sendXTestChecked(xproto.ButtonPress, 4, xproto.WindowNone, 0, 0) &&
					l.sendXTestChecked(xproto.ButtonRelease, 4, xproto.WindowNone, 0, 0)
			} else if ev.DY > 0 {
				ok = l.sendXTestChecked(xproto.ButtonPress, 5, xproto.WindowNone, 0, 0) &&
					l.sendXTestChecked(xproto.ButtonRelease, 5, xproto.WindowNone, 0, 0)
			}
			if ok && ev.DX < 0 {
				_ = l.sendXTestChecked(xproto.ButtonPress, 6, xproto.WindowNone, 0, 0) &&
					l.sendXTestChecked(xproto.ButtonRelease, 6, xproto.WindowNone, 0, 0)
			} else if ok && ev.DX > 0 {
				_ = l.sendXTestChecked(xproto.ButtonPress, 7, xproto.WindowNone, 0, 0) &&
					l.sendXTestChecked(xproto.ButtonRelease, 7, xproto.WindowNone, 0, 0)
			}
		}

	case "key_down":
		if kc, ok := domCodeToEvdev[ev.Code]; ok {
			if !(preferUInputKbd && writeUInputEvent(l.uinputKbd, evKey, kc, 1) && syncUInput(l.uinputKbd)) {
				if useXTest {
					l.sendXTestChecked(xproto.KeyPress, byte(kc+8), xproto.WindowNone, 0, 0)
				}
			}
			l.pressed[kc] = true
		}

	case "key_up":
		if kc, ok := domCodeToEvdev[ev.Code]; ok {
			if !(preferUInputKbd && writeUInputEvent(l.uinputKbd, evKey, kc, 0) && syncUInput(l.uinputKbd)) {
				if useXTest {
					l.sendXTestChecked(xproto.KeyRelease, byte(kc+8), xproto.WindowNone, 0, 0)
				}
			}
			delete(l.pressed, kc)
		}

	case "text_commit":
		if ev.Text != "" {
			if path, err := exec.LookPath("xdotool"); err == nil {
				cmd := exec.Command(path, "type", "--clearmodifiers", "--delay", "1", ev.Text)
				env := os.Environ()
				if l.displayName != "" {
					env = append(env, "DISPLAY="+l.displayName)
				}
				if l.xauthPath != "" {
					env = append(env, "XAUTHORITY="+l.xauthPath)
				}
				cmd.Env = env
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
	preferUInputKbd := l.uinputKbd != nil
	useXTest := l.conn != nil && l.xtestReady
	releasedAny := false
	for kc := range l.pressed {
		if preferUInputKbd && writeUInputEvent(l.uinputKbd, evKey, kc, 0) {
			releasedAny = true
		} else if useXTest {
			l.sendXTestChecked(xproto.KeyRelease, byte(kc+8), xproto.WindowNone, 0, 0)
		}
		delete(l.pressed, kc)
	}
	if releasedAny {
		syncUInput(l.uinputKbd)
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
	l.resetX11Locked()
	if l.uinputPtr != nil {
		_, _, _ = unix.Syscall(unix.SYS_IOCTL, l.uinputPtr.Fd(), uiDevDestroy, 0)
		_ = l.uinputPtr.Close()
		l.uinputPtr = nil
	}
	if l.uinputKbd != nil {
		_, _, _ = unix.Syscall(unix.SYS_IOCTL, l.uinputKbd.Fd(), uiDevDestroy, 0)
		_ = l.uinputKbd.Close()
		l.uinputKbd = nil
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
