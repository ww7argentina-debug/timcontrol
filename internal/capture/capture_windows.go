//go:build windows

package capture

import (
	"fmt"
	"image"
	"runtime"
	"sync"
	"syscall"
	"unsafe"

	"github.com/timcontrol/timcontrol/pkg/protocol"
	"golang.org/x/sys/windows"
)

var (
	user32   = windows.NewLazySystemDLL("user32.dll")
	gdi32    = windows.NewLazySystemDLL("gdi32.dll")
	shcore   = windows.NewLazySystemDLL("shcore.dll")

	procSetProcessDpiAwarenessContext = user32.NewProc("SetProcessDpiAwarenessContext")
	procSetProcessDPIAware            = user32.NewProc("SetProcessDPIAware")
	procGetDC                         = user32.NewProc("GetDC")
	procReleaseDC                     = user32.NewProc("ReleaseDC")
	procGetSystemMetrics              = user32.NewProc("GetSystemMetrics")
	procEnumDisplayMonitors           = user32.NewProc("EnumDisplayMonitors")
	procGetMonitorInfoW               = user32.NewProc("GetMonitorInfoW")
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

	biRGB       = 0
	dibRGBColors = 0
	srcCopy     = 0x00CC0020
	captureBlt  = 0x40000000

	uoiName             = 2
	desktopReadObjects  = 0x0001
	desktopWriteObjects = 0x0080
	desktopSwitchDesk   = 0x0100
	genericAll          = 0x10000000

	cursorShowing = 0x00000001
	diNormal      = 0x0003
)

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

// SwitchToInputDesktop attaches the current OS thread to whichever Windows desktop
// is currently receiving input (Default, Winlogon for UAC/Lock screen, ScreenSaver).
// Returns the desktop name (e.g. "Default" or "Winlogon").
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
	reqCh   chan captureReq
	closeCh chan struct{}
	once    sync.Once

	mu            sync.RWMutex
	displays      []protocol.DisplayInfo
	desktopStatus string

	// Reusable GDI resources owned exclusively by the locked OS thread
	memDC  uintptr
	dib    uintptr
	bits   unsafe.Pointer
	dibW   int
	dibH   int
	oldObj uintptr
}

// NewCapturer creates a Windows GDI capturer that runs on a dedicated locked OS thread
// so it can seamlessly switch into Winlogon (UAC / Lock screen) desktops when running elevated/SYSTEM.
func NewCapturer() (Capturer, error) {
	initDPIAwareness()
	c := &winCapturer{
		reqCh:         make(chan captureReq),
		closeCh:       make(chan struct{}),
		desktopStatus: "Default",
	}
	ready := make(chan struct{})
	go c.loop(ready)
	<-ready
	return c, nil
}

func (c *winCapturer) loop(ready chan struct{}) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	defer c.freeDIB()

	c.refreshDesktopAndDisplays()
	close(ready)

	for {
		select {
		case <-c.closeCh:
			return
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
	c.desktopStatus = desk
	c.displays = displays
	c.mu.Unlock()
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

func (c *winCapturer) captureOnThread(displayIdx int) (*image.RGBA, protocol.DisplayInfo, error) {
	displays := c.refreshDesktopAndDisplays()
	if len(displays) == 0 {
		// Headless VM fallback (e.g. Unraid VM with no display attached yet)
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

	screenDC, _, _ := procGetDC.Call(0)
	if screenDC == 0 {
		return PlaceholderFrame(disp.Width, disp.Height), disp, fmt.Errorf("GetDC(0) returned 0 (possibly Session 0 without active worker)")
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
		// Retry without CAPTUREBLT for some virtual display drivers (QXL / VirtIO)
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

	// Overlay hardware mouse cursor onto the captured frame so remote pointer shapes match.
	drawCursorOnDC(c.memDC, disp.X, disp.Y)

	totalBytes := disp.Width * disp.Height * 4
	src := unsafe.Slice((*byte)(c.bits), totalBytes)
	img := image.NewRGBA(image.Rect(0, 0, disp.Width, disp.Height))
	dst := img.Pix

	// Convert BGRA -> RGBA
	for i := 0; i < totalBytes; i += 4 {
		dst[i] = src[i+2]
		dst[i+1] = src[i+1]
		dst[i+2] = src[i]
		dst[i+3] = 255
	}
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
			enumResult = append(enumResult, protocol.DisplayInfo{
				Index:   len(enumResult),
				Name:    name,
				X:       int(mi.RcMonitor.Left),
				Y:       int(mi.RcMonitor.Top),
				Width:   int(mi.RcMonitor.Right - mi.RcMonitor.Left),
				Height:  int(mi.RcMonitor.Bottom - mi.RcMonitor.Top),
				Primary: (mi.DwFlags & 1) != 0,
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

	// Put primary monitor first and normalize indices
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
