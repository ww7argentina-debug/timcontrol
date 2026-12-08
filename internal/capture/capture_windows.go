//go:build windows

package capture

import (
	"fmt"
	"image"
	"runtime"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
	"golang.org/x/sys/windows"
)

var (
	user32 = windows.NewLazySystemDLL("user32.dll")
	gdi32  = windows.NewLazySystemDLL("gdi32.dll")
	shcore = windows.NewLazySystemDLL("shcore.dll")

	procSetProcessDpiAwarenessContext = user32.NewProc("SetProcessDpiAwarenessContext")
	procSetProcessDPIAware            = user32.NewProc("SetProcessDPIAware")
	procGetDC                         = user32.NewProc("GetDC")
	procReleaseDC                     = user32.NewProc("ReleaseDC")
	procGetSystemMetrics              = user32.NewProc("GetSystemMetrics")
	procEnumDisplayMonitors           = user32.NewProc("EnumDisplayMonitors")
	procGetMonitorInfoW               = user32.NewProc("GetMonitorInfoW")
	procEnumDisplaySettingsW          = user32.NewProc("EnumDisplaySettingsW")
	procOpenInputDesktop              = user32.NewProc("OpenInputDesktop")
	procSetThreadDesktop              = user32.NewProc("SetThreadDesktop")
	procCloseDesktop                  = user32.NewProc("CloseDesktop")
	procGetUserObjectInformationW     = user32.NewProc("GetUserObjectInformationW")
	procGetCursorInfo                 = user32.NewProc("GetCursorInfo")
	procDrawIconEx                    = user32.NewProc("DrawIconEx")
	procGetIconInfo                   = user32.NewProc("GetIconInfo")

	procCreateCompatibleDC = gdi32.NewProc("CreateCompatibleDC")
	procDeleteDC           = gdi32.NewProc("DeleteDC")
	procCreateDIBSection   = gdi32.NewProc("CreateDIBSection")
	procSelectObject       = gdi32.NewProc("SelectObject")
	procDeleteObject       = gdi32.NewProc("DeleteObject")
	procBitBlt             = gdi32.NewProc("BitBlt")
)

const (
	smXVirtualScreen  = 76
	smYVirtualScreen  = 77
	smCXVirtualScreen = 78
	smCYVirtualScreen = 79
	smCXScreen        = 0
	smCYScreen        = 1

	biRGB        = 0
	dibRGBColors = 0
	srcCopy      = 0x00CC0020
	captureBlt   = 0x40000000

	uoiName             = 2
	desktopReadObjects  = 0x0001
	desktopWriteObjects = 0x0080
	desktopSwitchDesk   = 0x0100
	genericAll          = 0x10000000

	cursorShowing = 0x00000001
	diNormal      = 0x0003
	cursorPatchSz = 64

	enumCurrentSettings = 0xFFFFFFFF
)

// devModeW matches Win32 DEVMODEW (220 bytes) for querying exact monitor refresh rate (DmDisplayFrequency).
type devModeW struct {
	DmDeviceName         [32]uint16
	DmSpecVersion        uint16
	DmDriverVersion      uint16
	DmSize               uint16
	DmDriverExtra        uint16
	DmFields             uint32
	DmPositionX          int32
	DmPositionY          int32
	DmDisplayOrientation uint32
	DmDisplayFixedOutput uint32
	DmColor              int16
	DmDuplex             int16
	DmYResolution        int16
	DmTTOption           int16
	DmCollate            int16
	DmFormName           [32]uint16
	DmLogPixels          uint16
	DmBitsPerPel         uint32
	DmPelsWidth          uint32
	DmPelsHeight         uint32
	DmDisplayFlags       uint32
	DmDisplayFrequency   uint32
	DmICMMethod          uint32
	DmICMIntent          uint32
	DmMediaType          uint32
	DmDitherType         uint32
	DmReserved1          uint32
	DmReserved2          uint32
	DmPanningWidth       uint32
	DmPanningHeight      uint32
}

type rect struct {
	Left, Top, Right, Bottom int32
}

type point struct {
	X, Y int32
}

type monitorInfoExW struct {
	CbSize    uint32
	RcMonitor rect
	RcWork    rect
	DwFlags   uint32
	SzDevice  [32]uint16
}

type bitmapInfoHeader struct {
	BiSize          uint32
	BiWidth         int32
	BiHeight        int32
	BiPlanes        uint16
	BiBitCount      uint16
	BiCompression   uint32
	BiSizeImage     uint32
	BiXPelsPerMeter int32
	BiYPelsPerMeter int32
	BiClrUsed       uint32
	BiClrImportant  uint32
}

type bitmapInfo struct {
	BmiHeader bitmapInfoHeader
	BmiColors [1]uint32
}

type cursorInfo struct {
	CbSize      uint32
	Flags       uint32
	HCursor     uintptr
	PtScreenPos point
}

type iconInfo struct {
	FIcon    int32
	XHotspot uint32
	YHotspot uint32
	HbmMask  uintptr
	HbmColor uintptr
}

var dpiInitOnce sync.Once

func initDPIAwareness() {
	dpiInitOnce.Do(func() {
		// DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (DPI_AWARENESS_CONTEXT)-4
		if procSetProcessDpiAwarenessContext.Find() == nil {
			neg4 := ^uintptr(3)
			_, _, _ = procSetProcessDpiAwarenessContext.Call(neg4)
			return
		}
		if procSetProcessDPIAware.Find() == nil {
			_, _, _ = procSetProcessDPIAware.Call()
		}
	})
}

// InputDesktopName inspects the name of the currently active Windows input desktop
// (Default, Winlogon, ScreenSaver) WITHOUT mutating the caller thread's desktop assignment,
// making it safe to call from arbitrary net/http goroutines.
func InputDesktopName() string {
	hDesk, _, _ := procOpenInputDesktop.Call(0, 0, desktopReadObjects)
	if hDesk == 0 {
		hDesk, _, _ = procOpenInputDesktop.Call(0, 0, genericAll)
	}
	if hDesk == 0 {
		return "Default"
	}
	defer procCloseDesktop.Call(hDesk)

	name := "Default"
	var buf [128]uint16
	var needed uint32
	r, _, _ := procGetUserObjectInformationW.Call(
		hDesk,
		uoiName,
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(len(buf)*2),
		uintptr(unsafe.Pointer(&needed)),
	)
	if r != 0 {
		if s := windows.UTF16ToString(buf[:]); s != "" {
			name = s
		}
	}
	return name
}

// SwitchToInputDesktop attaches the current OS thread to whichever Windows desktop
// is currently receiving input (Default, Winlogon for UAC/Lock screen, ScreenSaver).
func SwitchToInputDesktop() string {
	hDesk, _, _ := procOpenInputDesktop.Call(0, 0, genericAll)
	if hDesk == 0 {
		hDesk, _, _ = procOpenInputDesktop.Call(0, 0, desktopReadObjects|desktopWriteObjects|desktopSwitchDesk)
	}
	if hDesk == 0 {
		return "Default"
	}
	defer procCloseDesktop.Call(hDesk)

	name := "Default"
	var buf [128]uint16
	var needed uint32
	r, _, _ := procGetUserObjectInformationW.Call(
		hDesk,
		uoiName,
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(len(buf)*2),
		uintptr(unsafe.Pointer(&needed)),
	)
	if r != 0 {
		name = windows.UTF16ToString(buf[:])
	}
	_, _, _ = procSetThreadDesktop.Call(hDesk)
	return name
}

type captureReq struct {
	displayIdx int
	respCh     chan captureResp
}

type captureResp struct {
	img  *image.RGBA
	disp protocol.DisplayInfo
	err  error
}

type winCapturer struct {
	reqCh     chan captureReq
	releaseCh chan chan struct{}
	closeCh   chan struct{}
	once      sync.Once

	mu            sync.RWMutex
	displays      []protocol.DisplayInfo
	desktopStatus string

	// High-speed DXGI Desktop Duplication (3-15ms at 4K) owned exclusively by locked OS thread
	dxgi           *dxgiDuplicator
	dxgiDispIdx    int
	dxgiRetryAfter time.Time
	lastDispCheck  time.Time

	// Tiny 64x64 reusable DIB for 0.04ms native cursor compositing onto DXGI frames
	curDC   uintptr
	curDIB  uintptr
	curBits unsafe.Pointer
	curOld  uintptr

	// Reusable output RGBA buffer (eliminates 33MB/frame GC pressure!)
	outImg *image.RGBA
	// Track last cursor rect so we restore clean background before drawing next cursor
	lastCurX, lastCurY       int
	lastRawCurX, lastRawCurY int
	lastCurH                 uintptr
	hasLastFrame             bool

	// GDI fallback resources (used on Winlogon UAC / Lock screen or headless VMs without DXGI)
	memDC  uintptr
	dib    uintptr
	bits   unsafe.Pointer
	dibW   int
	dibH   int
	oldObj uintptr
}

// NewCapturer creates a Windows capturer using GPU-accelerated DXGI Desktop Duplication
// with automatic seamless fallback to Win32 GDI on Winlogon (UAC / Lock screen) and headless VMs.
func NewCapturer() (Capturer, error) {
	initDPIAwareness()
	c := &winCapturer{
		reqCh:         make(chan captureReq),
		releaseCh:     make(chan chan struct{}),
		closeCh:       make(chan struct{}),
		desktopStatus: "Default",
		dxgiDispIdx:   -1,
	}
	ready := make(chan struct{})
	go c.loop(ready)
	<-ready
	return c, nil
}

func (c *winCapturer) loop(ready chan struct{}) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	defer c.freeAll()

	c.refreshDesktopAndDisplays()
	close(ready)

	for {
		select {
		case <-c.closeCh:
			return
		case done := <-c.releaseCh:
			if c.dxgi != nil {
				c.dxgi.Close()
				c.dxgi = nil
				c.dxgiDispIdx = -1
			}
			c.hasLastFrame = false
			close(done)
		case req := <-c.reqCh:
			img, disp, err := c.captureOnThread(req.displayIdx)
			req.respCh <- captureResp{img: img, disp: disp, err: err}
		}
	}
}

func (c *winCapturer) refreshDesktopAndDisplays() []protocol.DisplayInfo {
	desk := SwitchToInputDesktop()
	displays := enumDisplays()

	c.mu.Lock()
	prevDesk := c.desktopStatus
	c.desktopStatus = desk
	c.displays = displays
	c.mu.Unlock()
	c.lastDispCheck = time.Now()

	if prevDesk != desk && c.dxgi != nil {
		c.dxgi.Close()
		c.dxgi = nil
		c.dxgiDispIdx = -1
	}
	return displays
}

func (c *winCapturer) Displays() []protocol.DisplayInfo {
	c.mu.RLock()
	defer c.mu.RUnlock()
	out := make([]protocol.DisplayInfo, len(c.displays))
	copy(out, c.displays)
	return out
}

func (c *winCapturer) DesktopStatus() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.desktopStatus
}

func (c *winCapturer) Capture(displayIdx int) (*image.RGBA, protocol.DisplayInfo, error) {
	respCh := make(chan captureResp, 1)
	select {
	case <-c.closeCh:
		return nil, protocol.DisplayInfo{}, fmt.Errorf("capturer closed")
	case c.reqCh <- captureReq{displayIdx: displayIdx, respCh: respCh}:
	}
	res := <-respCh
	return res.img, res.disp, res.err
}

func (c *winCapturer) Close() error {
	c.once.Do(func() {
		close(c.closeCh)
	})
	return nil
}

// ReleaseDXGI drops Go's in-process DXGI Desktop Duplication session & staging texture while
// FFmpeg zero-copy ddagrab owns the display, saving ~120MB RAM and preventing DXGI slot contention.
func (c *winCapturer) ReleaseDXGI() {
	done := make(chan struct{})
	select {
	case <-c.closeCh:
		return
	case c.releaseCh <- done:
		<-done
	}
}

func (c *winCapturer) ensureCursorDIB() bool {
	if c.curDC != 0 && c.curDIB != 0 && c.curBits != nil {
		return true
	}
	screenDC, _, _ := procGetDC.Call(0)
	if screenDC == 0 {
		return false
	}
	defer procReleaseDC.Call(0, screenDC)

	memDC, _, _ := procCreateCompatibleDC.Call(screenDC)
	if memDC == 0 {
		return false
	}
	var bi bitmapInfo
	bi.BmiHeader.BiSize = uint32(unsafe.Sizeof(bi.BmiHeader))
	bi.BmiHeader.BiWidth = cursorPatchSz
	bi.BmiHeader.BiHeight = -cursorPatchSz
	bi.BmiHeader.BiPlanes = 1
	bi.BmiHeader.BiBitCount = 32
	bi.BmiHeader.BiCompression = biRGB

	var bits unsafe.Pointer
	dib, _, _ := procCreateDIBSection.Call(memDC, uintptr(unsafe.Pointer(&bi)), dibRGBColors, uintptr(unsafe.Pointer(&bits)), 0, 0)
	if dib == 0 || bits == nil {
		procDeleteDC.Call(memDC)
		return false
	}
	oldObj, _, _ := procSelectObject.Call(memDC, dib)
	c.curDC = memDC
	c.curDIB = dib
	c.curBits = bits
	c.curOld = oldObj
	return true
}

func (c *winCapturer) ensureDIB(screenDC uintptr, w, h int) error {
	if c.memDC != 0 && c.dib != 0 && c.dibW == w && c.dibH == h {
		return nil
	}
	c.freeDIB()

	memDC, _, err := procCreateCompatibleDC.Call(screenDC)
	if memDC == 0 {
		return fmt.Errorf("CreateCompatibleDC failed: %v", err)
	}
	var bi bitmapInfo
	bi.BmiHeader.BiSize = uint32(unsafe.Sizeof(bi.BmiHeader))
	bi.BmiHeader.BiWidth = int32(w)
	bi.BmiHeader.BiHeight = -int32(h) // top-down DIB
	bi.BmiHeader.BiPlanes = 1
	bi.BmiHeader.BiBitCount = 32
	bi.BmiHeader.BiCompression = biRGB

	var bits unsafe.Pointer
	dib, _, err := procCreateDIBSection.Call(
		memDC,
		uintptr(unsafe.Pointer(&bi)),
		dibRGBColors,
		uintptr(unsafe.Pointer(&bits)),
		0,
		0,
	)
	if dib == 0 || bits == nil {
		procDeleteDC.Call(memDC)
		return fmt.Errorf("CreateDIBSection failed: %v", err)
	}
	oldObj, _, _ := procSelectObject.Call(memDC, dib)
	c.memDC = memDC
	c.dib = dib
	c.bits = bits
	c.dibW = w
	c.dibH = h
	c.oldObj = oldObj
	return nil
}

func (c *winCapturer) freeDIB() {
	if c.memDC != 0 {
		if c.oldObj != 0 {
			procSelectObject.Call(c.memDC, c.oldObj)
		}
		if c.dib != 0 {
			procDeleteObject.Call(c.dib)
		}
		procDeleteDC.Call(c.memDC)
	}
	c.memDC = 0
	c.dib = 0
	c.bits = nil
	c.dibW = 0
	c.dibH = 0
	c.oldObj = 0
}

func (c *winCapturer) freeAll() {
	if c.dxgi != nil {
		c.dxgi.Close()
		c.dxgi = nil
	}
	if c.curDC != 0 {
		if c.curOld != 0 {
			procSelectObject.Call(c.curDC, c.curOld)
		}
		if c.curDIB != 0 {
			procDeleteObject.Call(c.curDIB)
		}
		procDeleteDC.Call(c.curDC)
		c.curDC = 0
		c.curDIB = 0
		c.curBits = nil
	}
	c.freeDIB()
}

func (c *winCapturer) ensureOutRGBA(w, h int) *image.RGBA {
	if c.outImg == nil || c.outImg.Bounds().Dx() != w || c.outImg.Bounds().Dy() != h {
		c.outImg = image.NewRGBA(image.Rect(0, 0, w, h))
		c.hasLastFrame = false
	}
	return c.outImg
}

// bgraToRGBAParallel converts BGRA -> RGBA across all CPU cores (4x faster on 4K!).
func bgraToRGBAParallel(src, dst []byte, w, h int) {
	workers := runtime.NumCPU()
	if workers > 8 {
		workers = 8
	}
	if workers < 2 || h < 128 {
		n := w * h * 4
		for i := 0; i < n; i += 4 {
			dst[i] = src[i+2]
			dst[i+1] = src[i+1]
			dst[i+2] = src[i]
			dst[i+3] = 255
		}
		return
	}
	rowBytes := w * 4
	rowsPerWorker := (h + workers - 1) / workers
	var wg sync.WaitGroup
	for t := 0; t < workers; t++ {
		y0 := t * rowsPerWorker
		y1 := y0 + rowsPerWorker
		if y0 >= h {
			break
		}
		if y1 > h {
			y1 = h
		}
		wg.Add(1)
		go func(startY, endY int) {
			defer wg.Done()
			startOff := startY * rowBytes
			endOff := endY * rowBytes
			s := src[startOff:endOff]
			d := dst[startOff:endOff]
			for i := 0; i < len(s); i += 4 {
				d[i] = s[i+2]
				d[i+1] = s[i+1]
				d[i+2] = s[i]
				d[i+3] = 255
			}
		}(y0, y1)
	}
	wg.Wait()
}

// copyBGRARegionToRGBA restores a tiny rectangular patch from clean BGRA into RGBA.
func copyBGRARegionToRGBA(bgra, rgba []byte, w, h, x0, y0, pw, ph int) {
	if x0 < 0 {
		pw += x0
		x0 = 0
	}
	if y0 < 0 {
		ph += y0
		y0 = 0
	}
	if x0+pw > w {
		pw = w - x0
	}
	if y0+ph > h {
		ph = h - y0
	}
	if pw <= 0 || ph <= 0 {
		return
	}
	stride := w * 4
	for y := y0; y < y0+ph; y++ {
		off := y*stride + x0*4
		end := off + pw*4
		for i := off; i < end; i += 4 {
			rgba[i] = bgra[i+2]
			rgba[i+1] = bgra[i+1]
			rgba[i+2] = bgra[i]
			rgba[i+3] = 255
		}
	}
}

func queryCursorPos(disp protocol.DisplayInfo) (int, int, uintptr) {
	var ci cursorInfo
	ci.CbSize = uint32(unsafe.Sizeof(ci))
	r, _, _ := procGetCursorInfo.Call(uintptr(unsafe.Pointer(&ci)))
	if r == 0 || (ci.Flags&cursorShowing) == 0 || ci.HCursor == 0 {
		return -9999, -9999, 0
	}
	return int(ci.PtScreenPos.X) - disp.X, int(ci.PtScreenPos.Y) - disp.Y, ci.HCursor
}

// overlayCursorPatch composites the native Windows cursor onto rgba in ~0.04ms using a 64x64 scratch DIB.
// Returns (drawX, drawY, rawX, rawY, hCursor).
func (c *winCapturer) overlayCursorPatch(cleanBGRA, rgba []byte, disp protocol.DisplayInfo) (int, int, int, int, uintptr) {
	var ci cursorInfo
	ci.CbSize = uint32(unsafe.Sizeof(ci))
	r, _, _ := procGetCursorInfo.Call(uintptr(unsafe.Pointer(&ci)))
	if r == 0 || (ci.Flags&cursorShowing) == 0 || ci.HCursor == 0 {
		return -9999, -9999, -9999, -9999, 0
	}
	rawX := int(ci.PtScreenPos.X) - disp.X
	rawY := int(ci.PtScreenPos.Y) - disp.Y
	cx, cy := rawX, rawY
	var ii iconInfo
	if ok, _, _ := procGetIconInfo.Call(ci.HCursor, uintptr(unsafe.Pointer(&ii))); ok != 0 {
		cx -= int(ii.XHotspot)
		cy -= int(ii.YHotspot)
		if ii.HbmMask != 0 {
			procDeleteObject.Call(ii.HbmMask)
		}
		if ii.HbmColor != 0 {
			procDeleteObject.Call(ii.HbmColor)
		}
	}
	if cx >= disp.Width || cy >= disp.Height || cx+cursorPatchSz <= 0 || cy+cursorPatchSz <= 0 {
		return cx, cy, rawX, rawY, ci.HCursor
	}
	if !c.ensureCursorDIB() {
		return cx, cy, rawX, rawY, ci.HCursor
	}

	patch := unsafe.Slice((*byte)(c.curBits), cursorPatchSz*cursorPatchSz*4)
	w, h := disp.Width, disp.Height
	stride := w * 4

	// 1. Copy 64x64 background patch from cleanBGRA into curBits
	for py := 0; py < cursorPatchSz; py++ {
		sy := cy + py
		dstOff := py * cursorPatchSz * 4
		if sy < 0 || sy >= h {
			clear(patch[dstOff : dstOff+cursorPatchSz*4])
			continue
		}
		for px := 0; px < cursorPatchSz; px++ {
			sx := cx + px
			d := dstOff + px*4
			if sx < 0 || sx >= w {
				patch[d], patch[d+1], patch[d+2], patch[d+3] = 0, 0, 0, 255
				continue
			}
			s := sy*stride + sx*4
			patch[d] = cleanBGRA[s]
			patch[d+1] = cleanBGRA[s+1]
			patch[d+2] = cleanBGRA[s+2]
			patch[d+3] = 255
		}
	}

	// 2. Let Windows GDI draw the exact cursor shape (supports alpha, I-beam XOR, resize handles)
	_, _, _ = procDrawIconEx.Call(c.curDC, 0, 0, ci.HCursor, 0, 0, 0, 0, diNormal)

	// 3. Copy composited 64x64 patch into output RGBA
	for py := 0; py < cursorPatchSz; py++ {
		sy := cy + py
		if sy < 0 || sy >= h {
			continue
		}
		srcRow := py * cursorPatchSz * 4
		for px := 0; px < cursorPatchSz; px++ {
			sx := cx + px
			if sx < 0 || sx >= w {
				continue
			}
			s := srcRow + px*4
			d := sy*stride + sx*4
			rgba[d] = patch[s+2]
			rgba[d+1] = patch[s+1]
			rgba[d+2] = patch[s]
			rgba[d+3] = 255
		}
	}
	return cx, cy, rawX, rawY, ci.HCursor
}

func (c *winCapturer) captureOnThread(displayIdx int) (*image.RGBA, protocol.DisplayInfo, error) {
	// Refresh desktop/display list periodically (every 1.5s) or when DXGI isn't active
	if c.dxgi == nil || time.Since(c.lastDispCheck) > 1500*time.Millisecond {
		c.refreshDesktopAndDisplays()
	}

	c.mu.RLock()
	displays := c.displays
	deskStatus := c.desktopStatus
	c.mu.RUnlock()

	if len(displays) == 0 {
		disp := protocol.DisplayInfo{Index: 0, Name: "Headless", Width: 1280, Height: 720, Primary: true}
		return PlaceholderFrame(1280, 720), disp, nil
	}
	if displayIdx < 0 || displayIdx >= len(displays) {
		displayIdx = 0
	}
	disp := displays[displayIdx]
	if disp.Width <= 0 || disp.Height <= 0 {
		return PlaceholderFrame(1280, 720), disp, nil
	}

	// Fast Path: GPU-accelerated DXGI Desktop Duplication (~10-15ms at 4K vs 170ms GDI!)
	if deskStatus == "Default" && time.Now().After(c.dxgiRetryAfter) {
		if c.dxgi == nil || c.dxgiDispIdx != displayIdx || c.dxgi.width != disp.Width || c.dxgi.height != disp.Height {
			if c.dxgi != nil {
				c.dxgi.Close()
				c.dxgi = nil
			}
			if dupl, err := newDXGIDuplicator(disp); err == nil {
				c.dxgi = dupl
				c.dxgiDispIdx = displayIdx
				c.hasLastFrame = false
			} else {
				// Back off 3 seconds before retrying DXGI (e.g. headless VM / basic display driver)
				c.dxgiRetryAfter = time.Now().Add(3 * time.Second)
			}
		}

		if c.dxgi != nil {
			timeoutMs := uint32(1)
			if !c.dxgi.hasFrame {
				timeoutMs = 80
			}
			bgra, changed, err := c.dxgi.GrabBGRA(timeoutMs)
			if err == nil && c.dxgi.hasFrame {
				img := c.ensureOutRGBA(c.dxgi.width, c.dxgi.height)
				if changed || !c.hasLastFrame {
					bgraToRGBAParallel(bgra, img.Pix, c.dxgi.width, c.dxgi.height)
					c.hasLastFrame = true
					c.lastCurX, c.lastCurY, c.lastRawCurX, c.lastRawCurY, c.lastCurH = c.overlayCursorPatch(bgra, img.Pix, disp)
				} else {
					// Fast check: if cursor didn't move/change and DXGI had no present, zero pixel work needed!
					rx, ry, ch := queryCursorPos(disp)
					if rx != c.lastRawCurX || ry != c.lastRawCurY || ch != c.lastCurH {
						if c.lastCurX > -9000 {
							copyBGRARegionToRGBA(bgra, img.Pix, c.dxgi.width, c.dxgi.height, c.lastCurX, c.lastCurY, cursorPatchSz, cursorPatchSz)
						}
						c.lastCurX, c.lastCurY, c.lastRawCurX, c.lastRawCurY, c.lastCurH = c.overlayCursorPatch(bgra, img.Pix, disp)
					}
				}
				return img, disp, nil
			}
			if err != nil {
				// DXGI_ERROR_ACCESS_LOST (UAC / Lock screen / mode change): drop DXGI and fall through to GDI!
				c.dxgi.Close()
				c.dxgi = nil
				c.dxgiDispIdx = -1
				c.dxgiRetryAfter = time.Now().Add(1 * time.Second)
				c.refreshDesktopAndDisplays()
			}
		}
	}

	// Fallback Path: Win32 GDI BitBlt (works on Winlogon UAC / Lock screens / headless VirtIO VMs)
	screenDC, _, _ := procGetDC.Call(0)
	if screenDC == 0 {
		return PlaceholderFrame(disp.Width, disp.Height), disp, fmt.Errorf("GetDC(0) returned 0")
	}
	defer procReleaseDC.Call(0, screenDC)

	if err := c.ensureDIB(screenDC, disp.Width, disp.Height); err != nil {
		return nil, disp, err
	}

	ok, _, _ := procBitBlt.Call(
		c.memDC,
		0, 0,
		uintptr(disp.Width), uintptr(disp.Height),
		screenDC,
		uintptr(disp.X), uintptr(disp.Y),
		srcCopy|captureBlt,
	)
	if ok == 0 {
		ok, _, _ = procBitBlt.Call(
			c.memDC,
			0, 0,
			uintptr(disp.Width), uintptr(disp.Height),
			screenDC,
			uintptr(disp.X), uintptr(disp.Y),
			srcCopy,
		)
		if ok == 0 {
			return nil, disp, fmt.Errorf("BitBlt failed")
		}
	}

	drawCursorOnDC(c.memDC, disp.X, disp.Y)

	totalBytes := disp.Width * disp.Height * 4
	src := unsafe.Slice((*byte)(c.bits), totalBytes)
	img := c.ensureOutRGBA(disp.Width, disp.Height)
	bgraToRGBAParallel(src, img.Pix, disp.Width, disp.Height)
	c.hasLastFrame = true
	return img, disp, nil
}

func drawCursorOnDC(memDC uintptr, dispX, dispY int) {
	var ci cursorInfo
	ci.CbSize = uint32(unsafe.Sizeof(ci))
	r, _, _ := procGetCursorInfo.Call(uintptr(unsafe.Pointer(&ci)))
	if r == 0 || (ci.Flags&cursorShowing) == 0 || ci.HCursor == 0 {
		return
	}
	x := int(ci.PtScreenPos.X) - dispX
	y := int(ci.PtScreenPos.Y) - dispY
	var ii iconInfo
	if ok, _, _ := procGetIconInfo.Call(ci.HCursor, uintptr(unsafe.Pointer(&ii))); ok != 0 {
		x -= int(ii.XHotspot)
		y -= int(ii.YHotspot)
		if ii.HbmMask != 0 {
			procDeleteObject.Call(ii.HbmMask)
		}
		if ii.HbmColor != 0 {
			procDeleteObject.Call(ii.HbmColor)
		}
	}
	_, _, _ = procDrawIconEx.Call(memDC, uintptr(x), uintptr(y), ci.HCursor, 0, 0, 0, 0, diNormal)
}

var (
	enumMu           sync.Mutex
	enumResult       []protocol.DisplayInfo
	enumMonitorsProc = syscall.NewCallback(func(hMonitor, hdcMonitor uintptr, lprcMonitor *rect, dwData uintptr) uintptr {
		var mi monitorInfoExW
		mi.CbSize = uint32(unsafe.Sizeof(mi))
		if ok, _, _ := procGetMonitorInfoW.Call(hMonitor, uintptr(unsafe.Pointer(&mi))); ok != 0 {
			name := windows.UTF16ToString(mi.SzDevice[:])
			if name == "" {
				name = fmt.Sprintf("Display %d", len(enumResult)+1)
			}
			refreshHz := queryMonitorRefreshRate(&mi.SzDevice[0])
			enumResult = append(enumResult, protocol.DisplayInfo{
				Index:       len(enumResult),
				Name:        name,
				X:           int(mi.RcMonitor.Left),
				Y:           int(mi.RcMonitor.Top),
				Width:       int(mi.RcMonitor.Right - mi.RcMonitor.Left),
				Height:      int(mi.RcMonitor.Bottom - mi.RcMonitor.Top),
				RefreshRate: refreshHz,
				Primary:     (mi.DwFlags & 1) != 0,
			})
		}
		return 1
	})
)

func enumDisplays() []protocol.DisplayInfo {
	enumMu.Lock()
	enumResult = enumResult[:0]
	_, _, _ = procEnumDisplayMonitors.Call(0, 0, enumMonitorsProc, 0)
	list := make([]protocol.DisplayInfo, len(enumResult))
	copy(list, enumResult)
	enumMu.Unlock()

	if len(list) == 0 {
		w, _, _ := procGetSystemMetrics.Call(smCXScreen)
		h, _, _ := procGetSystemMetrics.Call(smCYScreen)
		if w > 0 && h > 0 {
			list = append(list, protocol.DisplayInfo{
				Index:   0,
				Name:    "Primary",
				X:       0,
				Y:       0,
				Width:   int(w),
				Height:  int(h),
				Primary: true,
			})
		}
	}

	for i := range list {
		if list[i].Primary && i != 0 {
			list[0], list[i] = list[i], list[0]
			break
		}
	}
	for i := range list {
		list[i].Index = i
	}
	return list
}

func queryMonitorRefreshRate(devName *uint16) int {
	if devName == nil || procEnumDisplaySettingsW.Find() != nil {
		return 0
	}
	var dm devModeW
	dm.DmSize = uint16(unsafe.Sizeof(dm))
	r, _, _ := procEnumDisplaySettingsW.Call(
		uintptr(unsafe.Pointer(devName)),
		uintptr(enumCurrentSettings),
		uintptr(unsafe.Pointer(&dm)),
	)
	if r == 0 || dm.DmDisplayFrequency <= 1 || dm.DmDisplayFrequency > 1000 {
		return 0
	}
	return int(dm.DmDisplayFrequency)
}
