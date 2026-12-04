//go:build linux

package capture

import (
	"fmt"
	"image"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"github.com/jezek/xgb"
	"github.com/jezek/xgb/randr"
	"github.com/jezek/xgb/xproto"
	"github.com/timcontrol/timcontrol/pkg/protocol"
)

type linuxCapturer struct {
	mu            sync.Mutex
	conn          *xgb.Conn
	root          xproto.Window
	displayName   string
	displays      []protocol.DisplayInfo
	desktopStatus string
	randrReady    bool
}

// NewCapturer creates a pure-Go X11 capturer that auto-discovers active displays
// (including GDM/LightDM login screens and headless Xorg-dummy/Xvfb sessions when run as root).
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
		c.randrReady = randr.Init(conn) == nil
		c.desktopStatus = "X11 " + cand.display
		c.displays = c.queryDisplaysLocked()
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
}

func discoverX11Displays() []x11Candidate {
	var out []x11Candidate
	seen := make(map[string]struct{})
	add := func(disp, auth string) {
		key := disp + "|" + auth
		if _, ok := seen[key]; ok {
			return
		}
		seen[key] = struct{}{}
		out = append(out, x11Candidate{display: disp, xauth: auth})
	}

	envDisp := os.Getenv("DISPLAY")
	envAuth := os.Getenv("XAUTHORITY")
	if envDisp != "" {
		add(envDisp, envAuth)
	}

	// Find active X11 unix sockets
	var displays []string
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

	// Collect candidate Xauthority files (user sessions, GDM, LightDM, root)
	var auths []string
	globs := []string{
		"/run/user/*/gdm/Xauthority",
		"/run/gdm3/auth-for-*/database",
		"/var/run/lightdm/root/*",
		"/home/*/.Xauthority",
		"/root/.Xauthority",
		"/tmp/xauth_*",
	}
	for _, g := range globs {
		if matches, err := filepath.Glob(g); err == nil {
			auths = append(auths, matches...)
		}
	}

	for _, d := range displays {
		add(d, "")
		for _, a := range auths {
			add(d, a)
		}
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
			for _, crtc := range res.Crtcs {
				info, err := randr.GetCrtcInfo(c.conn, crtc, 0).Reply()
				if err != nil || info.Width == 0 || info.Height == 0 {
					continue
				}
				list = append(list, protocol.DisplayInfo{
					Index:   len(list),
					Name:    fmt.Sprintf("Display %d (%dx%d)", len(list)+1, info.Width, info.Height),
					X:       int(info.X),
					Y:       int(info.Y),
					Width:   int(info.Width),
					Height:  int(info.Height),
					Primary: len(list) == 0,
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
		// X11 ZPixmap on little-endian x86_64/arm64 is BGRX
		for i := 0; i < expected; i += 4 {
			dst[i] = src[i+2]
			dst[i+1] = src[i+1]
			dst[i+2] = src[i]
			dst[i+3] = 255
		}
	}
	return img, disp, nil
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
