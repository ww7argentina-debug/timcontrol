//go:build linux

package capture

import (
	"bytes"
	"fmt"
	"image"
	"log"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"

	"github.com/jezek/xgb"
	"github.com/jezek/xgb/randr"
	"github.com/jezek/xgb/xfixes"
	"github.com/jezek/xgb/xproto"
	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

type linuxCapturer struct {
	mu            sync.Mutex
	conn          *xgb.Conn
	root          xproto.Window
	displayName   string
	xauthPath     string
	connectedUID  uint32
	displays      []protocol.DisplayInfo
	desktopStatus string
	randrReady    bool
	xfixesReady   bool
}

// NewCapturer creates a pure-Go X11 capturer that auto-discovers active displays
// (including Ubuntu 24.04 GNOME/GDM, XFCE/LightDM, and headless Xorg-dummy/Xvfb sessions when run as root).
func NewCapturer() (Capturer, error) {
	c := &linuxCapturer{
		desktopStatus: "Initializing X11",
	}
	_ = c.ensureConnected()
	return c, nil
}

func (c *linuxCapturer) ensureConnected() error {
	if c.conn != nil {
		return nil
	}
	candidates := discoverX11Displays()
	var lastErr error
	for _, cand := range candidates {
		if cand.xauth != "" {
			_ = os.Setenv("XAUTHORITY", cand.xauth)
		} else {
			_ = os.Unsetenv("XAUTHORITY")
		}
		conn, err := xgb.NewConnDisplay(cand.display)
		if err != nil {
			lastErr = err
			continue
		}
		setup := xproto.Setup(conn)
		if setup == nil || len(setup.Roots) == 0 {
			conn.Close()
			continue
		}
		c.conn = conn
		c.root = setup.DefaultScreen(conn).Root
		c.displayName = cand.display
		c.xauthPath = cand.xauth
		c.connectedUID = cand.uid
		c.randrReady = randr.Init(conn) == nil
		c.xfixesReady = false
		if xfixes.Init(conn) == nil {
			if _, err := xfixes.QueryVersion(conn, 4, 0).Reply(); err == nil {
				c.xfixesReady = true
			}
		}
		c.desktopStatus = "X11 " + cand.display
		c.displays = c.queryDisplaysLocked()
		// Export the verified active desktop DISPLAY/XAUTHORITY so input (xdotool) & clipboard (xclip) stay aligned.
		_ = os.Setenv("DISPLAY", cand.display)
		if cand.xauth != "" {
			_ = os.Setenv("XAUTHORITY", cand.xauth)
		}
		log.Printf("[capture:linux] connected X11 display=%s uid=%d xauth=%q xfixes=%v", cand.display, cand.uid, cand.xauth, c.xfixesReady)
		return nil
	}
	c.desktopStatus = "Headless (no X11 display; run setup-headless-desktop.sh)"
	c.displays = []protocol.DisplayInfo{{Index: 0, Name: "Headless", Width: 1280, Height: 720, Primary: true}}
	if lastErr != nil {
		return lastErr
	}
	return fmt.Errorf("no X11 display found")
}

type x11Candidate struct {
	display string
	xauth   string
	uid     uint32
	pid     int
}

// discoverDesktopSessionEnv scans running desktop compositor/session processes in /proc
// (e.g. gnome-shell, xfce4-session, plasmashell) to obtain the exact logged-in user's DISPLAY & XAUTHORITY.
// Real logged-in user sessions (UID >= 1000) are always prioritized above GDM/LightDM greeters (UID < 1000).
func discoverDesktopSessionEnv() []x11Candidate {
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
	var out []x11Candidate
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
		var disp, xauth string
		for _, kv := range bytes.Split(envBytes, []byte{0}) {
			s := string(kv)
			if strings.HasPrefix(s, "DISPLAY=") {
				disp = strings.TrimPrefix(s, "DISPLAY=")
			} else if strings.HasPrefix(s, "XAUTHORITY=") {
				xauth = strings.TrimPrefix(s, "XAUTHORITY=")
			}
		}
		if disp != "" {
			out = append(out, x11Candidate{display: disp, xauth: xauth, uid: uid, pid: pid})
		}
	}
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

func discoverX11Displays() []x11Candidate {
	var out []x11Candidate
	seen := make(map[string]struct{})
	add := func(disp, auth string, uid uint32) {
		key := disp + "|" + auth
		if _, ok := seen[key]; ok {
			return
		}
		seen[key] = struct{}{}
		out = append(out, x11Candidate{display: disp, xauth: auth, uid: uid})
	}

	// 1. Highest priority: active logged-in desktop session discovered from /proc (UID >= 1000 first)
	for _, c := range discoverDesktopSessionEnv() {
		add(c.display, c.xauth, c.uid)
	}

	envDisp := os.Getenv("DISPLAY")
	envAuth := os.Getenv("XAUTHORITY")
	if envDisp != "" {
		add(envDisp, envAuth, 0)
	}

	// 2. Active X11 unix sockets (prefer higher display numbers like :1 user session before :0 GDM greeter)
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

	// 3. Candidate Xauthority files (user sessions first, then GDM/LightDM/root)
	var auths []string
	globs := []string{
		"/run/user/*/gdm/Xauthority",
		"/run/user/*/.mutter-Xwaylandauth.*",
		"/home/*/.Xauthority",
		"/run/gdm3/auth-for-*/database",
		"/var/run/lightdm/root/*",
		"/root/.Xauthority",
		"/tmp/xauth_*",
	}
	for _, g := range globs {
		if matches, err := filepath.Glob(g); err == nil {
			auths = append(auths, matches...)
		}
	}

	for _, d := range displays {
		for _, a := range auths {
			add(d, a, 0)
		}
		add(d, "", 0)
	}
	return out
}

func (c *linuxCapturer) queryDisplaysLocked() []protocol.DisplayInfo {
	if c.conn == nil {
		return []protocol.DisplayInfo{{Index: 0, Name: "Headless", Width: 1280, Height: 720, Primary: true}}
	}
	var list []protocol.DisplayInfo
	if c.randrReady {
		if res, err := randr.GetScreenResourcesCurrent(c.conn, c.root).Reply(); err == nil {
			modeHz := make(map[randr.Mode]int, len(res.Modes))
			for _, m := range res.Modes {
				denom := uint64(m.Htotal) * uint64(m.Vtotal)
				if denom > 0 && m.DotClock > 0 {
					hz := int(math.Round(float64(m.DotClock) / float64(denom)))
					if hz >= 24 && hz <= 360 {
						modeHz[randr.Mode(m.Id)] = hz
					}
				}
			}
			for _, crtc := range res.Crtcs {
				info, err := randr.GetCrtcInfo(c.conn, crtc, 0).Reply()
				if err != nil || info.Width == 0 || info.Height == 0 {
					continue
				}
				list = append(list, protocol.DisplayInfo{
					Index:       len(list),
					Name:        fmt.Sprintf("Display %d (%dx%d)", len(list)+1, info.Width, info.Height),
					X:           int(info.X),
					Y:           int(info.Y),
					Width:       int(info.Width),
					Height:      int(info.Height),
					RefreshRate: modeHz[info.Mode],
					Primary:     len(list) == 0,
				})
			}
		}
	}
	if len(list) == 0 {
		if geom, err := xproto.GetGeometry(c.conn, xproto.Drawable(c.root)).Reply(); err == nil && geom.Width > 0 && geom.Height > 0 {
			list = append(list, protocol.DisplayInfo{
				Index:   0,
				Name:    "X11 " + c.displayName,
				X:       0,
				Y:       0,
				Width:   int(geom.Width),
				Height:  int(geom.Height),
				Primary: true,
			})
		}
	}
	if len(list) == 0 {
		list = []protocol.DisplayInfo{{Index: 0, Name: "Headless", Width: 1280, Height: 720, Primary: true}}
	}
	return list
}

func (c *linuxCapturer) Displays() []protocol.DisplayInfo {
	c.mu.Lock()
	defer c.mu.Unlock()
	// If we initially connected to GDM greeter (uid < 1000) before user login, auto-upgrade to the logged-in user session!
	if c.conn != nil && c.connectedUID < 1000 {
		for _, sess := range discoverDesktopSessionEnv() {
			if sess.uid >= 1000 && (sess.display != c.displayName || sess.xauth != c.xauthPath) {
				c.conn.Close()
				c.conn = nil
				break
			}
		}
	}
	if c.conn == nil {
		_ = c.ensureConnected()
	} else {
		c.displays = c.queryDisplaysLocked()
	}
	out := make([]protocol.DisplayInfo, len(c.displays))
	copy(out, c.displays)
	return out
}

func (c *linuxCapturer) DesktopStatus() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.desktopStatus
}

// X11SessionInfo returns the active X11 DISPLAY and XAUTHORITY discovered for the desktop session,
// automatically upgrading from a GDM/LightDM greeter (UID < 1000) once a real user logs in.
// Returns empty strings on headless servers without an active X11 display.
func (c *linuxCapturer) X11SessionInfo() (display, xauth string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.conn != nil && c.connectedUID < 1000 {
		for _, sess := range discoverDesktopSessionEnv() {
			if sess.uid >= 1000 && (sess.display != c.displayName || sess.xauth != c.xauthPath) {
				c.conn.Close()
				c.conn = nil
				break
			}
		}
	}
	if c.conn == nil {
		_ = c.ensureConnected()
	}
	if c.conn == nil {
		return "", ""
	}
	return c.displayName, c.xauthPath
}

func (c *linuxCapturer) Capture(displayIdx int) (*image.RGBA, protocol.DisplayInfo, error) {
	c.mu.Lock()
	defer c.mu.Unlock()

	if c.conn == nil {
		if err := c.ensureConnected(); err != nil {
			disp := protocol.DisplayInfo{Index: 0, Name: "Headless", Width: 1280, Height: 720, Primary: true}
			return PlaceholderFrame(1280, 720), disp, nil
		}
	}

	c.displays = c.queryDisplaysLocked()
	if displayIdx < 0 || displayIdx >= len(c.displays) {
		displayIdx = 0
	}
	disp := c.displays[displayIdx]
	if disp.Width <= 0 || disp.Height <= 0 {
		return PlaceholderFrame(1280, 720), disp, nil
	}

	reply, err := xproto.GetImage(
		c.conn,
		xproto.ImageFormatZPixmap,
		xproto.Drawable(c.root),
		int16(disp.X),
		int16(disp.Y),
		uint16(disp.Width),
		uint16(disp.Height),
		0xffffffff,
	).Reply()
	if err != nil {
		// X server may have restarted (e.g., GDM -> User session); reset and retry next frame.
		c.conn.Close()
		c.conn = nil
		return nil, disp, fmt.Errorf("x11 GetImage failed: %w", err)
	}

	img := image.NewRGBA(image.Rect(0, 0, disp.Width, disp.Height))
	src := reply.Data
	dst := img.Pix
	expected := disp.Width * disp.Height * 4
	if len(src) >= expected {
		// X11 ZPixmap on little-endian x86_64/arm64 is BGRX; parallelize across CPU cores for fast fallback.
		workers := runtime.NumCPU()
		if workers > 8 {
			workers = 8
		}
		if workers <= 1 || disp.Height < 256 {
			for i := 0; i < expected; i += 4 {
				dst[i] = src[i+2]
				dst[i+1] = src[i+1]
				dst[i+2] = src[i]
				dst[i+3] = 255
			}
		} else {
			rowBytes := disp.Width * 4
			rowsPerWorker := (disp.Height + workers - 1) / workers
			var wg sync.WaitGroup
			for w := 0; w < workers; w++ {
				yStart := w * rowsPerWorker
				if yStart >= disp.Height {
					break
				}
				yEnd := yStart + rowsPerWorker
				if yEnd > disp.Height {
					yEnd = disp.Height
				}
				wg.Add(1)
				go func(startOff, endOff int) {
					defer wg.Done()
					for i := startOff; i < endOff; i += 4 {
						dst[i] = src[i+2]
						dst[i+1] = src[i+1]
						dst[i+2] = src[i]
						dst[i+3] = 255
					}
				}(yStart*rowBytes, yEnd*rowBytes)
			}
			wg.Wait()
		}
	}
	c.drawCursorLocked(img, disp)
	return img, disp, nil
}

// drawCursorLocked composites the live X11 mouse cursor bitmap (premultiplied ARGB) onto the captured frame.
func (c *linuxCapturer) drawCursorLocked(img *image.RGBA, disp protocol.DisplayInfo) {
	if !c.xfixesReady || c.conn == nil {
		return
	}
	cur, err := xfixes.GetCursorImage(c.conn).Reply()
	if err != nil || cur == nil || cur.Width == 0 || cur.Height == 0 {
		return
	}
	cw := int(cur.Width)
	ch := int(cur.Height)
	if len(cur.CursorImage) < cw*ch {
		return
	}
	startX := int(cur.X) - int(cur.Xhot) - disp.X
	startY := int(cur.Y) - int(cur.Yhot) - disp.Y
	for cy := 0; cy < ch; cy++ {
		dy := startY + cy
		if dy < 0 || dy >= disp.Height {
			continue
		}
		rowOff := dy * img.Stride
		curRow := cy * cw
		for cx := 0; cx < cw; cx++ {
			dx := startX + cx
			if dx < 0 || dx >= disp.Width {
				continue
			}
			argb := cur.CursorImage[curRow+cx]
			a := uint32(argb >> 24)
			if a == 0 {
				continue
			}
			sr := uint32((argb >> 16) & 0xff)
			sg := uint32((argb >> 8) & 0xff)
			sb := uint32(argb & 0xff)
			off := rowOff + dx*4
			if a == 255 {
				img.Pix[off] = uint8(sr)
				img.Pix[off+1] = uint8(sg)
				img.Pix[off+2] = uint8(sb)
				img.Pix[off+3] = 255
			} else {
				invA := 255 - a
				r := sr + (uint32(img.Pix[off])*invA)/255
				g := sg + (uint32(img.Pix[off+1])*invA)/255
				b := sb + (uint32(img.Pix[off+2])*invA)/255
				if r > 255 {
					r = 255
				}
				if g > 255 {
					g = 255
				}
				if b > 255 {
					b = 255
				}
				img.Pix[off] = uint8(r)
				img.Pix[off+1] = uint8(g)
				img.Pix[off+2] = uint8(b)
				img.Pix[off+3] = 255
			}
		}
	}
}

func (c *linuxCapturer) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.conn != nil {
		c.conn.Close()
		c.conn = nil
	}
	return nil
}
