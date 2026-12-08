//go:build windows

package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"github.com/wangcontrol/wangcontrol/internal/encoder"
	"github.com/wangcontrol/wangcontrol/pkg/config"
	"github.com/wangcontrol/wangcontrol/pkg/sysinfo"
	"github.com/wangcontrol/wangcontrol/pkg/updater"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc/mgr"
)

var (
	user32   = windows.NewLazySystemDLL("user32.dll")
	gdi32    = windows.NewLazySystemDLL("gdi32.dll")
	gdiplus  = windows.NewLazySystemDLL("gdiplus.dll")
	dwmapi   = windows.NewLazySystemDLL("dwmapi.dll")
	shell32  = windows.NewLazySystemDLL("shell32.dll")
	kernel32 = windows.NewLazySystemDLL("kernel32.dll")

	procRegisterClassExW     = user32.NewProc("RegisterClassExW")
	procCreateWindowExW      = user32.NewProc("CreateWindowExW")
	procDefWindowProcW       = user32.NewProc("DefWindowProcW")
	procGetMessageW          = user32.NewProc("GetMessageW")
	procTranslateMessage     = user32.NewProc("TranslateMessage")
	procDispatchMessageW     = user32.NewProc("DispatchMessageW")
	procIsDialogMessageW     = user32.NewProc("IsDialogMessageW")
	procPostQuitMessage      = user32.NewProc("PostQuitMessage")
	procShowWindow           = user32.NewProc("ShowWindow")
	procUpdateWindow         = user32.NewProc("UpdateWindow")
	procSendMessageW         = user32.NewProc("SendMessageW")
	procPostMessageW         = user32.NewProc("PostMessageW")
	procGetWindowTextLengthW = user32.NewProc("GetWindowTextLengthW")
	procGetWindowTextW       = user32.NewProc("GetWindowTextW")
	procSetWindowTextW       = user32.NewProc("SetWindowTextW")
	procEnableWindow         = user32.NewProc("EnableWindow")
	procMessageBoxW          = user32.NewProc("MessageBoxW")
	procLoadCursorW          = user32.NewProc("LoadCursorW")
	procSetCursor            = user32.NewProc("SetCursor")
	procGetSystemMetrics     = user32.NewProc("GetSystemMetrics")
	procSetProcessDPIAware   = user32.NewProc("SetProcessDPIAware")
	procGetDpiForSystem      = user32.NewProc("GetDpiForSystem")
	procGetDC                = user32.NewProc("GetDC")
	procReleaseDC            = user32.NewProc("ReleaseDC")
	procBeginPaint           = user32.NewProc("BeginPaint")
	procEndPaint             = user32.NewProc("EndPaint")
	procInvalidateRect       = user32.NewProc("InvalidateRect")
	procGetClientRect        = user32.NewProc("GetClientRect")
	procDrawTextW            = user32.NewProc("DrawTextW")
	procReleaseCapture       = user32.NewProc("ReleaseCapture")
	procTrackMouseEvent      = user32.NewProc("TrackMouseEvent")
	procGetFocus             = user32.NewProc("GetFocus")
	procFindWindowW          = user32.NewProc("FindWindowW")
	procDestroyWindow        = user32.NewProc("DestroyWindow")
	procChangeWindowMsgFilter = user32.NewProc("ChangeWindowMessageFilterEx")
	procSetForegroundWindow  = user32.NewProc("SetForegroundWindow")
	procCreateIconIndirect   = user32.NewProc("CreateIconIndirect")
	procDestroyIcon          = user32.NewProc("DestroyIcon")
	procCreatePopupMenu      = user32.NewProc("CreatePopupMenu")
	procAppendMenuW          = user32.NewProc("AppendMenuW")
	procTrackPopupMenu       = user32.NewProc("TrackPopupMenu")
	procDestroyMenu          = user32.NewProc("DestroyMenu")
	procGetCursorPos         = user32.NewProc("GetCursorPos")
	procOpenClipboard        = user32.NewProc("OpenClipboard")
	procCloseClipboard       = user32.NewProc("CloseClipboard")
	procEmptyClipboard       = user32.NewProc("EmptyClipboard")
	procSetClipboardData     = user32.NewProc("SetClipboardData")

	procCreateFontW            = gdi32.NewProc("CreateFontW")
	procGetDeviceCaps          = gdi32.NewProc("GetDeviceCaps")
	procSetBkMode              = gdi32.NewProc("SetBkMode")
	procSetBkColor             = gdi32.NewProc("SetBkColor")
	procSetTextColor           = gdi32.NewProc("SetTextColor")
	procCreateSolidBrush       = gdi32.NewProc("CreateSolidBrush")
	procCreateCompatibleDC     = gdi32.NewProc("CreateCompatibleDC")
	procCreateCompatibleBitmap = gdi32.NewProc("CreateCompatibleBitmap")
	procCreateDIBSection       = gdi32.NewProc("CreateDIBSection")
	procCreateBitmap           = gdi32.NewProc("CreateBitmap")
	procSelectObject           = gdi32.NewProc("SelectObject")
	procDeleteObject           = gdi32.NewProc("DeleteObject")
	procDeleteDC               = gdi32.NewProc("DeleteDC")
	procBitBlt                 = gdi32.NewProc("BitBlt")

	procGdiplusStartup      = gdiplus.NewProc("GdiplusStartup")
	procGdiplusShutdown     = gdiplus.NewProc("GdiplusShutdown")
	procGdipCreateFromHDC   = gdiplus.NewProc("GdipCreateFromHDC")
	procGdipDeleteGraphics  = gdiplus.NewProc("GdipDeleteGraphics")
	procGdipSetSmoothing    = gdiplus.NewProc("GdipSetSmoothingMode")
	procGdipCreateSolidFill = gdiplus.NewProc("GdipCreateSolidFill")
	procGdipDeleteBrush     = gdiplus.NewProc("GdipDeleteBrush")
	procGdipFillRectangleI  = gdiplus.NewProc("GdipFillRectangleI")
	procGdipFillEllipseI    = gdiplus.NewProc("GdipFillEllipseI")
	procGdipFillPolygonI    = gdiplus.NewProc("GdipFillPolygonI")

	procDwmSetWindowAttribute       = dwmapi.NewProc("DwmSetWindowAttribute")
	procDwmExtendFrameIntoClientArea = dwmapi.NewProc("DwmExtendFrameIntoClientArea")

	procGetModuleHandleW = kernel32.NewProc("GetModuleHandleW")
	procGlobalAlloc      = kernel32.NewProc("GlobalAlloc")
	procGlobalLock       = kernel32.NewProc("GlobalLock")
	procGlobalUnlock     = kernel32.NewProc("GlobalUnlock")
	procShellExecuteW    = shell32.NewProc("ShellExecuteW")
	procShellNotifyIconW = shell32.NewProc("Shell_NotifyIconW")
)

const (
	wsPopup        = 0x80000000
	wsSysMenu      = 0x00080000
	wsMinimizeBox  = 0x00020000
	wsVisible      = 0x10000000
	wsClipChildren = 0x02000000
	wsChild        = 0x40000000
	wsTabStop      = 0x00010000

	esAutoHScroll = 0x0080

	wmDestroy       = 0x0002
	wmClose         = 0x0010
	wmPaint         = 0x000F
	wmEraseBkgnd    = 0x0014
	wmSetCursor     = 0x0020
	wmSetFont       = 0x0030
	wmNCLButtonDown = 0x00A1
	wmCommand       = 0x0111
	wmSysCommand    = 0x0112
	wmCtlColorEdit  = 0x0133
	wmMouseMove     = 0x0200
	wmLButtonDown   = 0x0201
	wmLButtonUp     = 0x0202
	wmLButtonDblClk = 0x0203
	wmRButtonUp     = 0x0205
	wmMouseLeave    = 0x02A3
	wmUserRefresh   = 0x0400 + 101
	wmTrayCallback  = 0x0400 + 102
	wmUserRestore   = 0x0400 + 103

	scMinimize = 0xF020

	enSetFocus  = 0x0100
	enKillFocus = 0x0200

	htCaption = 2

	swHide     = 0
	swShow     = 5
	swMinimize = 6
	swRestore  = 9

	nimAdd    = 0x00000000
	nimModify = 0x00000001
	nimDelete = 0x00000002

	nifMessage = 0x00000001
	nifIcon    = 0x00000002
	nifTip     = 0x00000004
	nifInfo    = 0x00000010
	niifInfo   = 0x00000001

	mfString      = 0x00000000
	mfSeparator   = 0x00000800
	tpmBottomAlign = 0x0020
	tpmRightButton = 0x0002
	tpmReturnCmd   = 0x0100

	trayMenuShow   = 2001
	trayMenuCopyIP = 2002
	trayMenuCopyPW = 2003
	trayMenuExit   = 2004
	idcArrow   = 32512
	idcHand    = 32649
	transparent = 1
	opaqueMode  = 2
	logPixelsX  = 88
	srcCopy     = 0x00CC0020
	tmeLeave    = 0x00000002

	dtLeft        = 0x00000000
	dtCenter      = 0x00000001
	dtRight       = 0x00000002
	dtVCenter     = 0x00000004
	dtSingleLine  = 0x00000020
	dtNoPrefix    = 0x00000800
	dtEndEllipsis = 0x00008000

	cfUnicodeText = 13
	gmemMoveable  = 0x0002

	dwmwaWindowCornerPreference = 33
	dwmwcpRound                 = 2

	mbOK              = 0x00000000
	mbIconInformation = 0x00000040
	mbIconError       = 0x00000010
	mbYesNo           = 0x00000004
	mbIconQuestion    = 0x00000020
	idYes             = 6

	winLogicalW = 680
	winLogicalH = 640
)

// macOS Dark Palette matching TIM control Mac Client
const (
	colBg         = 0xFF0B0F17 // Deep obsidian window canvas
	colTitlebar   = 0xFF101622 // Subtle elevated macOS titlebar
	colCard       = 0xFF111827 // Grouped settings card
	colCardBorder = 0xFF1F2D42 // Crisp hairline border
	colOuterEdge  = 0xFF243247 // Window frame edge
	colDivider    = 0xFF1C2738 // Section divider
	colInputBg    = 0xFF0A0F1A // Recessed input fill
	colInputEdge  = 0xFF26354C // Input border
	colFocusRing  = 0xFF3B82F6 // macOS Blue focus ring

	colTrafficRed    = 0xFFFF5F56
	colTrafficYellow = 0xFFFFBD2E
	colTrafficGreen  = 0xFF27C93F
	colTrafficGlyph  = 0xFF4D0000

	colBrandSquircle = 0xFF1F2937
	colBrandEdge     = 0xFF334155

	colPrimary      = 0xFF2563EB
	colPrimaryHover = 0xFF3B82F6
	colPrimaryDown  = 0xFF1D4ED8

	colSecondary      = 0xFF1E293B
	colSecondaryHover = 0xFF29384F
	colSecondaryDown  = 0xFF172030
	colSecondaryEdge  = 0xFF334155

	colDanger      = 0xFF2B141B
	colDangerHover = 0xFF3D1A24
	colDangerDown  = 0xFF210E14
	colDangerEdge  = 0xFF7F1D1D

	colCopyBg      = 0xFF172236
	colCopyHover   = 0xFF223350
	colCopyCopied  = 0xFF0F2D22
	colCopyBorder  = 0xFF2A3E5E
	colCopyOkEdge  = 0xFF15803D

	colGreenDot   = 0xFF10B981
	colGreenGlow  = 0x3310B981
	colAmberDot   = 0xFFF59E0B
	colAmberGlow  = 0x33F59E0B
	colPurpleBg   = 0xFF2A1D4D
	colPurpleEdge = 0xFF5B3FA6
	colPillBg     = 0xFF0C1526
	colPillEdge   = 0xFF1E3252
)

// GDI COLORREF uses 0x00BBGGRR
func colorRef(argb uint32) uintptr {
	r := (argb >> 16) & 0xFF
	g := (argb >> 8) & 0xFF
	b := argb & 0xFF
	return uintptr((b << 16) | (g << 8) | r)
}

type wndClassExW struct {
	CbSize        uint32
	Style         uint32
	LpfnWndProc   uintptr
	CbClsExtra    int32
	CbWndExtra    int32
	HInstance     uintptr
	HIcon         uintptr
	HCursor       uintptr
	HbrBackground uintptr
	LpszMenuName  *uint16
	LpszClassName *uint16
	HIconSm       uintptr
}

type point struct{ X, Y int32 }

type winRect struct{ Left, Top, Right, Bottom int32 }

type paintStruct struct {
	Hdc         uintptr
	FErase      int32
	RcPaint     winRect
	FRestore    int32
	FIncUpdate  int32
	RgbReserved [32]byte
}

type margins struct {
	Left, Right, Top, Bottom int32
}

type trackMouseEventStruct struct {
	CbSize      uint32
	DwFlags     uint32
	HwndTrack   uintptr
	DwHoverTime uint32
}

type msgStruct struct {
	Hwnd    uintptr
	Message uint32
	WParam  uintptr
	LParam  uintptr
	Time    uint32
	Pt      point
}

type gdiplusStartupInput struct {
	GdiplusVersion           uint32
	DebugEventCallback       uintptr
	SuppressBackgroundThread int32
	SuppressExternalCodecs   int32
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

type iconInfo struct {
	FIcon    int32
	XHotspot uint32
	YHotspot uint32
	HbmMask  uintptr
	HbmColor uintptr
}

type notifyIconDataW struct {
	CbSize           uint32
	Hwnd             uintptr
	UID              uint32
	UFlags           uint32
	UCallbackMessage uint32
	HIcon            uintptr
	SzTip            [128]uint16
	DwState          uint32
	DwStateMask      uint32
	SzInfo           [256]uint16
	UVersion         uint32
	SzInfoTitle      [64]uint16
	DwInfoFlags      uint32
	GuidItem         windows.GUID
	HBalloonIcon     uintptr
}

type uiBox struct {
	x, y, w, h int // logical DIP coordinates
}

func (b uiBox) contains(px, py int) bool {
	return px >= dip(b.x) && px <= dip(b.x+b.w) && py >= dip(b.y) && py <= dip(b.y+b.h)
}

const (
	hitNone = iota
	hitTrafficClose
	hitTrafficMin
	hitTrafficDummy
	hitGenSecret
	hitCopySecret
	hitCopyIP
	hitBtnInstall
	hitBtnUpgrade
	hitBtnUninstall
	hitToggleAutoStart
)

// Logical layout boxes (680 x 640 DIP)
var (
	boxTrafficArea  = uiBox{14, 10, 74, 24}
	boxTrafficClose = uiBox{18, 15, 13, 13}
	boxTrafficMin   = uiBox{39, 15, 13, 13}
	boxTrafficDummy = uiBox{60, 15, 13, 13}

	boxStatusCard = uiBox{24, 118, 632, 62}
	boxCopyIP     = uiBox{458, 135, 184, 28}

	boxFormCard    = uiBox{24, 194, 632, 362}
	boxInputName   = uiBox{42, 232, 286, 36}
	boxInputGroup  = uiBox{352, 232, 286, 36}
	boxInputSec    = uiBox{42, 304, 404, 36}
	boxGenSecret   = uiBox{454, 304, 86, 36}
	boxCopySecret  = uiBox{548, 304, 90, 36}
	boxInputRelay  = uiBox{42, 386, 596, 36}
	boxInputRSec   = uiBox{42, 454, 596, 36}
	boxToggleHit   = uiBox{530, 510, 108, 32}
	boxToggleTrack = uiBox{592, 514, 46, 24}

	boxBtnInstall   = uiBox{24, 572, 294, 44}
	boxBtnUpgrade   = uiBox{332, 572, 160, 44}
	boxBtnUninstall = uiBox{506, 572, 150, 44}
)

var (
	dpiScale       = 1.0
	gdipToken      uintptr
	hMainWnd       uintptr
	hAppIcon       uintptr
	hCursorArrow   uintptr
	hCursorHand    uintptr
	hBrushBg       uintptr
	hBrushInput    uintptr

	trayAdded      bool
	trayHintShown  bool

	hFontTitlebar  uintptr
	hFontBrand     uintptr
	hFontSub       uintptr
	hFontLabel     uintptr
	hFontInput     uintptr
	hFontBadge     uintptr
	hFontBtnBold   uintptr
	hFontBtn       uintptr
	hFontStatus    uintptr

	hEditName     uintptr
	hEditGroup    uintptr
	hEditSecret   uintptr
	hEditRelayURL uintptr
	hEditRelaySec uintptr

	svcRunning     bool
	svcStatusMsg   = "正在检测服务状态..."
	lanIPText      = "127.0.0.1:17890"
	autoStartOn    bool
	busy           bool
	busyMsg        = ""

	hoverTarget  = hitNone
	hoverTraffic = false
	pressTarget  = hitNone
	trackingLeaf = false

	generatedSecretUntil time.Time
	copiedSecretUntil    time.Time
	copiedIPUntil        time.Time
)

func dip(px int) int {
	return int(math.Round(float64(px) * dpiScale))
}

func detectDPIScale() float64 {
	if procGetDpiForSystem.Find() == nil {
		if d, _, _ := procGetDpiForSystem.Call(); d >= 96 {
			return float64(d) / 96.0
		}
	}
	dc, _, _ := procGetDC.Call(0)
	if dc != 0 {
		defer procReleaseDC.Call(0, dc)
		if d, _, _ := procGetDeviceCaps.Call(dc, logPixelsX); d >= 96 {
			return float64(d) / 96.0
		}
	}
	return 1.0
}

func utf16Ptr(s string) *uint16 {
	p, _ := windows.UTF16PtrFromString(s)
	return p
}

func repaint() {
	if hMainWnd != 0 {
		procInvalidateRect.Call(hMainWnd, 0, 0)
	}
}

func getControlText(hwnd uintptr) string {
	n, _, _ := procGetWindowTextLengthW.Call(hwnd)
	buf := make([]uint16, n+1)
	procGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), n+1)
	return strings.TrimSpace(windows.UTF16ToString(buf))
}

func setControlText(hwnd uintptr, text string) {
	if hwnd == 0 {
		return
	}
	procSetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(utf16Ptr(text))))
}

func setBusy(b bool, msg string) {
	busy = b
	busyMsg = msg
	val := uintptr(1)
	if b {
		val = 0
	}
	procEnableWindow.Call(hEditName, val)
	procEnableWindow.Call(hEditGroup, val)
	procEnableWindow.Call(hEditSecret, val)
	procEnableWindow.Call(hEditRelayURL, val)
	procEnableWindow.Call(hEditRelaySec, val)
	procPostMessageW.Call(hMainWnd, wmUserRefresh, 0, 0)
}

func showMsg(title, body string, flags uintptr) uintptr {
	r, _, _ := procMessageBoxW.Call(hMainWnd, uintptr(unsafe.Pointer(utf16Ptr(body))), uintptr(unsafe.Pointer(utf16Ptr(title))), flags)
	return r
}

func copyToClipboard(text string) {
	u16, err := windows.UTF16FromString(text)
	if err != nil || len(u16) == 0 {
		return
	}
	r, _, _ := procOpenClipboard.Call(hMainWnd)
	if r == 0 {
		return
	}
	defer procCloseClipboard.Call()
	procEmptyClipboard.Call()

	byteLen := uintptr(len(u16) * 2)
	hMem, _, _ := procGlobalAlloc.Call(gmemMoveable, byteLen)
	if hMem == 0 {
		return
	}
	ptr, _, _ := procGlobalLock.Call(hMem)
	if ptr == 0 {
		return
	}
	dst := unsafe.Slice((*uint16)(unsafe.Pointer(ptr)), len(u16))
	copy(dst, u16)
	procGlobalUnlock.Call(hMem)
	procSetClipboardData.Call(cfUnicodeText, hMem)
}

func isAdmin() bool {
	var sid *windows.SID
	if err := windows.AllocateAndInitializeSid(
		&windows.SECURITY_NT_AUTHORITY, 2,
		windows.SECURITY_BUILTIN_DOMAIN_RID,
		windows.DOMAIN_ALIAS_RID_ADMINS,
		0, 0, 0, 0, 0, 0, &sid,
	); err != nil {
		return false
	}
	defer windows.FreeSid(sid)
	member, err := windows.Token(0).IsMember(sid)
	return err == nil && member
}

func elevateSelf() bool {
	exe, err := os.Executable()
	if err != nil {
		return false
	}
	r, _, _ := procShellExecuteW.Call(
		0,
		uintptr(unsafe.Pointer(utf16Ptr("runas"))),
		uintptr(unsafe.Pointer(utf16Ptr(exe))),
		0,
		0,
		swShow,
	)
	return r > 32
}

func queryServiceState() (bool, string) {
	// Read-only SCM query works both elevated and non-elevated
	hSCM, err := windows.OpenSCManager(nil, nil, windows.SC_MANAGER_CONNECT)
	if err == nil {
		defer windows.CloseServiceHandle(hSCM)
		hSvc, err := windows.OpenService(hSCM, utf16Ptr("WangControlAgent"), windows.SERVICE_QUERY_STATUS)
		if err != nil {
			return false, "尚未安装被控端服务"
		}
		defer windows.CloseServiceHandle(hSvc)
		var st windows.SERVICE_STATUS
		if err := windows.QueryServiceStatus(hSvc, &st); err != nil {
			return false, "已安装（状态未知）"
		}
		if st.CurrentState == windows.SERVICE_RUNNING {
			return true, "服务运行中 · 开机自启"
		}
		return false, "已安装但未运行"
	}

	m, err := mgr.Connect()
	if err != nil {
		return false, "状态未知"
	}
	defer m.Disconnect()
	s, err := m.OpenService("WangControlAgent")
	if err != nil {
		return false, "尚未安装被控端服务"
	}
	defer s.Close()
	st, err := s.Query()
	if err != nil {
		return false, "已安装（状态未知）"
	}
	if st.State == 4 { // SERVICE_RUNNING
		return true, "服务运行中 · 开机自启"
	}
	return false, "已安装但未运行"
}

func refreshStatusState() {
	running, status := queryServiceState()
	ips := sysinfo.LocalIPv4s()
	ipStr := "127.0.0.1"
	if len(ips) > 0 {
		ipStr = ips[0]
	}
	svcRunning = running
	svcStatusMsg = status
	lanIPText = fmt.Sprintf("%s:%d", ipStr, config.DefaultAgentPort)
	procPostMessageW.Call(hMainWnd, wmUserRefresh, 0, 0)
}

func runHidden(name string, args ...string) error {
	cmd := exec.Command(name, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("%s %v 失败: %v (%s)", name, args, err, strings.TrimSpace(string(out)))
	}
	return nil
}

func doInstall() {
	name := getControlText(hEditName)
	group := getControlText(hEditGroup)
	secret := getControlText(hEditSecret)
	relayURL := getControlText(hEditRelayURL)
	relaySec := getControlText(hEditRelaySec)

	if secret == "" {
		showMsg("请设置连接密码", "请先填写「连接密码 (Access Secret)」，用于在 Mac 客户端上连接本机。", mbOK|mbIconError)
		return
	}
	if name == "" {
		name = sysinfo.Hostname()
	}
	if group == "" {
		group = "Home LAN"
	}

	setBusy(true, "正在安装并启动 LocalSystem 全权限服务...")

	go func() {
		defer func() {
			setBusy(false, "")
			refreshStatusState()
		}()

		installDir := `C:\Program Files\WangControl`
		cfgPath := config.DefaultAgentConfigPath()
		targetExe := filepath.Join(installDir, "wangcontrol-agent.exe")

		if err := os.MkdirAll(installDir, 0755); err != nil {
			showMsg("安装失败", err.Error(), mbOK|mbIconError)
			return
		}
		if err := os.MkdirAll(filepath.Dir(cfgPath), 0700); err != nil {
			showMsg("安装失败", err.Error(), mbOK|mbIconError)
			return
		}

		// Cleanly stop & remove current and legacy Windows services/tasks during upgrade/migration
		_ = runHidden("net", "stop", "WangControlAgent")
		_ = runHidden("net", "stop", "TimControlAgent")
		_ = runHidden("sc", "delete", "TimControlAgent")
		_ = runHidden("schtasks", "/Delete", "/TN", "TimControlTray", "/F")
		time.Sleep(1500 * time.Millisecond)
		updater.CleanOldBackups(targetExe)

		if len(embeddedAgent) > 0 {
			if err := os.WriteFile(targetExe, embeddedAgent, 0755); err != nil {
				showMsg("写入程序失败", err.Error(), mbOK|mbIconError)
				return
			}
		} else {
			exeDir := filepath.Dir(os.Args[0])
			sib := filepath.Join(exeDir, "wangcontrol-agent-windows-amd64.exe")
			if raw, err := os.ReadFile(sib); err == nil && len(raw) > 0 {
				_ = os.WriteFile(targetExe, raw, 0755)
			} else {
				showMsg("缺少核心程序", "请下载完整版 WangControl-Agent-Setup-windows-amd64.exe。", mbOK|mbIconError)
				return
			}
		}

		cfg, err := config.LoadOrCreateAgentConfig(cfgPath)
		if err != nil {
			showMsg("写入配置失败", err.Error(), mbOK|mbIconError)
			return
		}
		cfg.DeviceName = name
		cfg.Group = group
		cfg.AccessSecret = secret
		cfg.RelayURL = relayURL
		cfg.RelaySecret = relaySec
		cfg.EnableLAN = true
		cfg.EnableBeacon = true
		cfg.LANPort = config.DefaultAgentPort
		cfg.GitHubRepo = config.DefaultGitHubRepo
		if err := config.SaveJSON(cfgPath, cfg); err != nil {
			showMsg("保存配置失败", err.Error(), mbOK|mbIconError)
			return
		}

		_ = runHidden("netsh", "advfirewall", "firewall", "delete", "rule", "name=TimControl Agent LAN")
		_ = runHidden("netsh", "advfirewall", "firewall", "delete", "rule", "name=TimControl Agent Discovery")
		_ = runHidden("netsh", "advfirewall", "firewall", "delete", "rule", "name=WangControl Agent LAN")
		_ = runHidden("netsh", "advfirewall", "firewall", "delete", "rule", "name=WangControl Agent Discovery")
		_ = runHidden("netsh", "advfirewall", "firewall", "add", "rule", "name=WangControl Agent LAN", "dir=in", "action=allow", "protocol=TCP", "localport=17890")
		_ = runHidden("netsh", "advfirewall", "firewall", "add", "rule", "name=WangControl Agent Discovery", "dir=in", "action=allow", "protocol=UDP", "localport=17891")

		if err := runHidden(targetExe, "--config", cfgPath, "install"); err != nil {
			showMsg("服务注册失败", err.Error(), mbOK|mbIconError)
			return
		}

		// Copy management wizard into Program Files & register Start Menu shortcut
		installedSetup := filepath.Join(installDir, "WangControl-Setup.exe")
		if selfExe, err := os.Executable(); err == nil {
			if !strings.EqualFold(filepath.Clean(selfExe), filepath.Clean(installedSetup)) {
				if raw, err := os.ReadFile(selfExe); err == nil && len(raw) > 0 {
					_ = os.WriteFile(installedSetup, raw, 0755)
				}
			}
		}
		createStartMenuShortcut(installedSetup)
		_ = setAutoStart(autoStartOn)

		// Auto-provision FFmpeg into C:\ProgramData\WangControl\bin\ffmpeg.exe if not yet installed
		// so NVIDIA/AMD/Intel GPU H.264 hardware encoding works out-of-the-box for any recipient PC.
		h264Note := "H.264 显卡硬编组件：已就绪（自动匹配 NVIDIA / AMD / Intel / CPU）"
		if !encoder.HasFFmpeg() {
			setBusy(true, "正在自动配置 H.264 显卡硬编组件 (FFmpeg)...")
			ffCtx, ffCancel := context.WithTimeout(context.Background(), 90*time.Second)
			if _, ffErr := encoder.EnsureFFmpeg(ffCtx); ffErr != nil {
				h264Note = "H.264 显卡硬编组件：当前网络暂不可达，后台服务将在联网后自动补齐"
			}
			ffCancel()
		}

		ips := sysinfo.LocalIPv4s()
		ipHint := "本机局域网 IP"
		if len(ips) > 0 {
			ipHint = ips[0]
		}
		showMsg(
			"WANG Control 安装成功！",
			fmt.Sprintf("已成功注册为 LocalSystem 开机自启全权限服务（支持 UAC / 锁屏 / Ctrl+Alt+Del）！\n\n本机 IP：%s（端口 17890）\n连接密码：%s\n%s\n\n现在在你的 Mac 上打开 WANG Control，点「扫描局域网」即可直接连接！", ipHint, secret, h264Note),
			mbOK|mbIconInformation,
		)
	}()
}

func fileSHA256(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func createStartMenuShortcut(targetExe string) {
	_ = os.Remove(`C:\ProgramData\Microsoft\Windows\Start Menu\Programs\TIM control.lnk`)
	lnk := `C:\ProgramData\Microsoft\Windows\Start Menu\Programs\WANG Control.lnk`
	ps := fmt.Sprintf(`$s=(New-Object -ComObject WScript.Shell).CreateShortcut('%s');$s.TargetPath='%s';$s.WorkingDirectory='%s';$s.Description='WANG Control Windows 被控端管理';$s.Save()`, lnk, targetExe, filepath.Dir(targetExe))
	_ = runHidden("powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps)
}

const trayTaskName = "WangControlTray"

func isAutoStartEnabled() bool {
	return runHidden("schtasks", "/Query", "/TN", trayTaskName) == nil
}

func setAutoStart(enable bool) error {
	if !enable {
		_ = runHidden("schtasks", "/Delete", "/TN", trayTaskName, "/F")
		return nil
	}
	installDir := `C:\Program Files\WangControl`
	installedSetup := filepath.Join(installDir, "WangControl-Setup.exe")
	_ = os.MkdirAll(installDir, 0755)
	if selfExe, err := os.Executable(); err == nil {
		if !strings.EqualFold(filepath.Clean(selfExe), filepath.Clean(installedSetup)) {
			if raw, err := os.ReadFile(selfExe); err == nil && len(raw) > 0 {
				_ = os.WriteFile(installedSetup, raw, 0755)
			}
		}
	}
	createStartMenuShortcut(installedSetup)
	// Use Task Scheduler with /RL HIGHEST so tray starts silently on logon with ZERO UAC prompt!
	tr := fmt.Sprintf(`"%s" --minimized`, installedSetup)
	return runHidden("schtasks", "/Create", "/TN", trayTaskName, "/TR", tr, "/SC", "ONLOGON", "/RL", "HIGHEST", "/F")
}

func upgradeSetupSelf(repo, token string) (bool, string, error) {
	rel, err := updater.FetchLatestRelease(repo, token)
	if err != nil {
		return false, "", err
	}
	const wantAsset = "WangControl-Agent-Setup-windows-amd64.exe"
	var dlURL string
	var remoteSize int64
	for _, a := range rel.Assets {
		if a.Name == wantAsset {
			remoteSize = a.Size
			if token != "" {
				dlURL = a.URL
			} else {
				dlURL = a.BrowserDownloadURL
			}
			break
		}
	}
	if dlURL == "" {
		return false, "", nil
	}

	exePath, err := os.Executable()
	if err != nil {
		return false, "", err
	}
	if resolved, err := filepath.EvalSymlinks(exePath); err == nil {
		exePath = resolved
	}
	curVer := strings.TrimPrefix(strings.TrimSpace(config.Version), "v")
	latestVer := strings.TrimPrefix(strings.TrimSpace(rel.TagName), "v")
	if st, err := os.Stat(exePath); err == nil && curVer == latestVer && remoteSize > 0 && st.Size() == remoteSize {
		return false, latestVer, nil
	}

	tmpPath := exePath + ".new"
	client := &http.Client{Timeout: 5 * time.Minute}
	req, err := http.NewRequest(http.MethodGet, dlURL, nil)
	if err != nil {
		return false, "", err
	}
	req.Header.Set("User-Agent", "WangControl-Setup/"+config.Version)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Accept", "application/octet-stream")
	}
	resp, err := client.Do(req)
	if err != nil {
		return false, "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return false, "", fmt.Errorf("下载新版向导失败 HTTP %d", resp.StatusCode)
	}
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0755)
	if err != nil {
		return false, "", err
	}
	_, copyErr := io.Copy(f, resp.Body)
	closeErr := f.Close()
	if copyErr != nil || closeErr != nil {
		_ = os.Remove(tmpPath)
		if copyErr != nil {
			return false, "", copyErr
		}
		return false, "", closeErr
	}

	oldSum, _ := fileSHA256(exePath)
	newSum, _ := fileSHA256(tmpPath)
	if oldSum != "" && oldSum == newSum {
		_ = os.Remove(tmpPath)
		return false, latestVer, nil
	}

	// Atomically swap running Setup Wizard .exe on Windows using a unique timestamped backup
	updater.CleanOldBackups(exePath)
	oldPath := fmt.Sprintf("%s.old.%d", exePath, time.Now().UnixNano())
	if err := os.Rename(exePath, oldPath); err != nil {
		_ = os.Remove(tmpPath)
		return false, "", fmt.Errorf("替换向导程序失败: %w", err)
	}
	if err := os.Rename(tmpPath, exePath); err != nil {
		_ = os.Rename(oldPath, exePath)
		return false, "", fmt.Errorf("写入新版向导失败: %w", err)
	}

	// Also refresh installed copy in Program Files if different & ensure Start Menu shortcut exists
	installedSetup := `C:\Program Files\WangControl\WangControl-Setup.exe`
	if !strings.EqualFold(filepath.Clean(exePath), filepath.Clean(installedSetup)) {
		if raw, err := os.ReadFile(exePath); err == nil && len(raw) > 0 {
			_ = os.WriteFile(installedSetup, raw, 0755)
		}
	}
	createStartMenuShortcut(installedSetup)
	return true, latestVer, nil
}

func doUpgrade() {
	setBusy(true, "正在检查最新版本并升级服务与向导界面...")

	go func() {
		relaunchSelf := false
		defer func() {
			if !relaunchSelf {
				setBusy(false, "")
				refreshStatusState()
			}
		}()

		cfg, _ := config.LoadOrCreateAgentConfig(config.DefaultAgentConfigPath())
		repo := config.DefaultGitHubRepo
		token := ""
		if cfg != nil {
			if cfg.GitHubRepo != "" {
				repo = cfg.GitHubRepo
			}
			token = cfg.GitHubToken
		}

		// 1. Upgrade background LocalSystem Windows Service directly from elevated Setup GUI:
		// Check latest version first so we don't interrupt a running session if already up to date;
		// when updating, stop the service first so all locks/workers release, replace cleanly, then start!
		svcMsg := "后台服务尚未安装（跳过）"
		targetExe := `C:\Program Files\WangControl\wangcontrol-agent.exe`
		if _, err := os.Stat(targetExe); err == nil {
			installedVer := ""
			verCmd := exec.Command(targetExe, "--version")
			verCmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
			if verOut, err := verCmd.Output(); err == nil {
				fields := strings.Fields(string(verOut))
				if len(fields) > 0 {
					installedVer = strings.TrimPrefix(fields[len(fields)-1], "v")
				}
			}

			rel, relErr := updater.FetchLatestRelease(repo, token)
			if relErr != nil {
				svcMsg = fmt.Sprintf("后台服务检查更新失败: %v", relErr)
			} else {
				latestVer := strings.TrimPrefix(strings.TrimSpace(rel.TagName), "v")
				if installedVer != "" && installedVer == latestVer {
					// Still ensure service is running and clean any unlocked stale .old* files
					updater.CleanOldBackups(targetExe)
					if !svcRunning {
						_ = runHidden("net", "start", "WangControlAgent")
					}
					svcMsg = fmt.Sprintf("当前已是最新版本 v%s", installedVer)
				} else {
					setBusy(true, fmt.Sprintf("正在停止后台服务并升级到 v%s...", latestVer))
					_ = runHidden("net", "stop", "WangControlAgent")
					time.Sleep(1500 * time.Millisecond)
					updater.CleanOldBackups(targetExe)

					res, upErr := updater.UpgradeExecutableAt("agent", targetExe, installedVer, repo, token, true)
					_ = runHidden("net", "start", "WangControlAgent")
					if upErr != nil {
						svcMsg = fmt.Sprintf("后台服务升级失败: %v", upErr)
					} else if res != nil {
						svcMsg = res.Message
					}
				}
			}
		}

		// 2. Also self-upgrade this macOS-style Setup Wizard .exe if newer on GitHub Releases!
		setBusy(true, "正在检查向导界面更新...")
		setupUpdated, latestVer, setupErr := upgradeSetupSelf(repo, token)
		if setupErr != nil {
			showMsg("在线升级结果", fmt.Sprintf("【后台服务】%s\n\n【向导界面】检查失败：%v", svcMsg, setupErr), mbOK|mbIconInformation)
			return
		}
		if setupUpdated {
			relaunchSelf = true
			showMsg("升级完成", fmt.Sprintf("【后台服务】%s\n\n【向导界面】已更新到 v%s，点击确定后将自动重启新版界面！", svcMsg, latestVer), mbOK|mbIconInformation)
			if selfExe, err := os.Executable(); err == nil {
				c := exec.Command(selfExe, "--relaunch")
				_ = c.Start()
			}
			procPostMessageW.Call(hMainWnd, wmClose, 0, 0)
			return
		}

		showMsg("在线升级结果", fmt.Sprintf("【后台服务】%s\n\n【向导界面】当前已是最新版本 v%s", svcMsg, config.Version), mbOK|mbIconInformation)
	}()
}

func doUninstall() {
	if showMsg("确认卸载", "确定要停止并卸载 WANG Control Windows 全权限服务吗？", mbYesNo|mbIconQuestion) != idYes {
		return
	}
	setBusy(true, "正在停止并卸载 WANG Control 服务...")

	go func() {
		defer func() {
			setBusy(false, "")
			refreshStatusState()
		}()
		targetExe := `C:\Program Files\WangControl\wangcontrol-agent.exe`
		if _, err := os.Stat(targetExe); err == nil {
			_ = runHidden(targetExe, "uninstall")
		} else {
			_ = runHidden("net", "stop", "WangControlAgent")
			_ = runHidden("sc", "delete", "WangControlAgent")
		}
		_ = runHidden("netsh", "advfirewall", "firewall", "delete", "rule", "name=WangControl Agent LAN")
		_ = runHidden("netsh", "advfirewall", "firewall", "delete", "rule", "name=WangControl Agent Discovery")
		_ = runHidden("netsh", "advfirewall", "firewall", "delete", "rule", "name=TimControl Agent LAN")
		_ = runHidden("netsh", "advfirewall", "firewall", "delete", "rule", "name=TimControl Agent Discovery")
		time.Sleep(1 * time.Second)
		_ = setAutoStart(false)
		autoStartOn = false
		_ = os.Remove(`C:\ProgramData\Microsoft\Windows\Start Menu\Programs\TIM control.lnk`)
		_ = os.Remove(`C:\ProgramData\Microsoft\Windows\Start Menu\Programs\WANG Control.lnk`)
		_ = os.RemoveAll(`C:\Program Files\WangControl`)
		showMsg("卸载完成", "WANG Control 服务与防火墙规则已卸载。\n配置文件保留在 C:\\ProgramData\\WangControl\\agent.json。", mbOK|mbIconInformation)
	}()
}

// ---------- Pure-Integer-Arg GDI+ Anti-Aliased Drawing Helpers ----------
// Avoids float32/XMM register ABI pitfalls on Windows amd64 completely!

func gdipFillRect(g uintptr, argb uint32, x, y, w, h int) {
	if w <= 0 || h <= 0 {
		return
	}
	var br uintptr
	procGdipCreateSolidFill.Call(uintptr(argb), uintptr(unsafe.Pointer(&br)))
	if br == 0 {
		return
	}
	defer procGdipDeleteBrush.Call(br)
	procGdipFillRectangleI.Call(g, br, uintptr(x), uintptr(y), uintptr(w), uintptr(h))
}

func gdipFillCircle(g uintptr, argb uint32, x, y, d int) {
	if d <= 0 {
		return
	}
	var br uintptr
	procGdipCreateSolidFill.Call(uintptr(argb), uintptr(unsafe.Pointer(&br)))
	if br == 0 {
		return
	}
	defer procGdipDeleteBrush.Call(br)
	procGdipFillEllipseI.Call(g, br, uintptr(x), uintptr(y), uintptr(d), uintptr(d))
}

func gdipFillRoundRect(g uintptr, argb uint32, x, y, w, h, r int) {
	if w <= 0 || h <= 0 {
		return
	}
	if r*2 > w {
		r = w / 2
	}
	if r*2 > h {
		r = h / 2
	}
	var br uintptr
	procGdipCreateSolidFill.Call(uintptr(argb), uintptr(unsafe.Pointer(&br)))
	if br == 0 {
		return
	}
	defer procGdipDeleteBrush.Call(br)

	if r <= 1 {
		procGdipFillRectangleI.Call(g, br, uintptr(x), uintptr(y), uintptr(w), uintptr(h))
		return
	}
	d := r * 2
	// 4 anti-aliased corner circles + 2 overlapping inner rectangles
	procGdipFillEllipseI.Call(g, br, uintptr(x), uintptr(y), uintptr(d), uintptr(d))
	procGdipFillEllipseI.Call(g, br, uintptr(x+w-d), uintptr(y), uintptr(d), uintptr(d))
	procGdipFillEllipseI.Call(g, br, uintptr(x), uintptr(y+h-d), uintptr(d), uintptr(d))
	procGdipFillEllipseI.Call(g, br, uintptr(x+w-d), uintptr(y+h-d), uintptr(d), uintptr(d))
	procGdipFillRectangleI.Call(g, br, uintptr(x+r), uintptr(y), uintptr(w-d), uintptr(h))
	procGdipFillRectangleI.Call(g, br, uintptr(x), uintptr(y+r), uintptr(w), uintptr(h-d))
}

func gdipFillRoundRectBorder(g uintptr, fillARGB, borderARGB uint32, x, y, w, h, r, borderPx int) {
	if borderPx < 1 {
		borderPx = 1
	}
	gdipFillRoundRect(g, borderARGB, x, y, w, h, r)
	innerR := r - borderPx
	if innerR < 0 {
		innerR = 0
	}
	gdipFillRoundRect(g, fillARGB, x+borderPx, y+borderPx, w-2*borderPx, h-2*borderPx, innerR)
}

func gdipDrawCloseGlyph(g uintptr, argb uint32, cx, cy, half int) {
	var br uintptr
	procGdipCreateSolidFill.Call(uintptr(argb), uintptr(unsafe.Pointer(&br)))
	if br == 0 {
		return
	}
	defer procGdipDeleteBrush.Call(br)
	t := maxInt(1, dip(1))
	// Diagonal 1: top-left to bottom-right
	p1 := [4]point{
		{int32(cx - half), int32(cy - half + t)},
		{int32(cx - half + t), int32(cy - half)},
		{int32(cx + half), int32(cy + half - t)},
		{int32(cx + half - t), int32(cy + half)},
	}
	// Diagonal 2: top-right to bottom-left
	p2 := [4]point{
		{int32(cx + half - t), int32(cy - half)},
		{int32(cx + half), int32(cy - half + t)},
		{int32(cx - half + t), int32(cy + half)},
		{int32(cx - half), int32(cy + half - t)},
	}
	procGdipFillPolygonI.Call(g, br, uintptr(unsafe.Pointer(&p1[0])), 4, 0)
	procGdipFillPolygonI.Call(g, br, uintptr(unsafe.Pointer(&p2[0])), 4, 0)
}

func drawBrandIcon(g uintptr, x, y, size int) {
	// Flat matte dark slate squircle matching approved TIM control icon
	bdr := maxInt(1, size/36)
	gdipFillRoundRectBorder(g, colBrandSquircle, colBrandEdge, x, y, size, size, size/4, bdr)

	// Minimalist white monitor outline inside squircle
	mw := size * 58 / 100
	mh := size * 40 / 100
	mx := x + (size-mw)/2
	my := y + size*21/100
	stroke := maxInt(2, size/18)
	gdipFillRoundRectBorder(g, colBrandSquircle, 0xFFF8FAFC, mx, my, mw, mh, maxInt(2, size/12), stroke)

	// Monitor neck + base line
	neckW := maxInt(2, stroke)
	neckH := maxInt(2, size*10/100)
	gdipFillRect(g, 0xFFF8FAFC, x+(size-neckW)/2, my+mh, neckW, neckH)
	baseW := size * 30 / 100
	baseH := maxInt(2, stroke)
	gdipFillRoundRect(g, 0xFFF8FAFC, x+(size-baseW)/2, my+mh+neckH-1, baseW, baseH, baseH/2)
}

func createBrandHIcon(size int) uintptr {
	screenDC, _, _ := procGetDC.Call(0)
	if screenDC == 0 {
		return 0
	}
	defer procReleaseDC.Call(0, screenDC)

	memDC, _, _ := procCreateCompatibleDC.Call(screenDC)
	if memDC == 0 {
		return 0
	}
	defer procDeleteDC.Call(memDC)

	bmi := bitmapInfo{
		BmiHeader: bitmapInfoHeader{
			BiSize:        uint32(unsafe.Sizeof(bitmapInfoHeader{})),
			BiWidth:       int32(size),
			BiHeight:      int32(-size), // top-down 32-bit BGRA
			BiPlanes:      1,
			BiBitCount:    32,
			BiCompression: 0, // BI_RGB
		},
	}
	var bits uintptr
	hColor, _, _ := procCreateDIBSection.Call(memDC, uintptr(unsafe.Pointer(&bmi)), 0, uintptr(unsafe.Pointer(&bits)), 0, 0)
	if hColor == 0 {
		return 0
	}
	defer procDeleteObject.Call(hColor)

	oldBmp, _, _ := procSelectObject.Call(memDC, hColor)
	var g uintptr
	procGdipCreateFromHDC.Call(memDC, uintptr(unsafe.Pointer(&g)))
	if g != 0 {
		procGdipSetSmoothing.Call(g, 4)
		drawBrandIcon(g, 0, 0, size)
		procGdipDeleteGraphics.Call(g)
	}
	procSelectObject.Call(memDC, oldBmp)

	hMask, _, _ := procCreateBitmap.Call(uintptr(size), uintptr(size), 1, 1, 0)
	if hMask == 0 {
		return 0
	}
	defer procDeleteObject.Call(hMask)

	ii := iconInfo{
		FIcon:    1,
		HbmMask:  hMask,
		HbmColor: hColor,
	}
	hIcon, _, _ := procCreateIconIndirect.Call(uintptr(unsafe.Pointer(&ii)))
	return hIcon
}

func copyUTF16Fixed(dst []uint16, s string) {
	u16, err := windows.UTF16FromString(s)
	if err != nil {
		return
	}
	n := len(u16)
	if n > len(dst) {
		n = len(dst) - 1
	}
	copy(dst, u16[:n])
	if n < len(dst) {
		dst[n] = 0
	} else if len(dst) > 0 {
		dst[len(dst)-1] = 0
	}
}

func hideToTray(showBalloon bool) {
	if hMainWnd == 0 {
		return
	}
	var nid notifyIconDataW
	nid.CbSize = uint32(unsafe.Sizeof(nid))
	nid.Hwnd = hMainWnd
	nid.UID = 1
	nid.UCallbackMessage = wmTrayCallback
	nid.HIcon = hAppIcon
	nid.UFlags = nifMessage | nifIcon | nifTip
	copyUTF16Fixed(nid.SzTip[:], fmt.Sprintf("WANG Control (%s) — 点击恢复窗口", lanIPText))

	if showBalloon && !trayHintShown {
		trayHintShown = true
		nid.UFlags |= nifInfo
		nid.DwInfoFlags = niifInfo
		copyUTF16Fixed(nid.SzInfoTitle[:], "WANG Control 已最小化到托盘")
		copyUTF16Fixed(nid.SzInfo[:], "后台全权限被控服务持续运行中，点击右下角托盘图标可随时恢复管理窗口。")
	}

	if !trayAdded {
		procShellNotifyIconW.Call(nimAdd, uintptr(unsafe.Pointer(&nid)))
		trayAdded = true
	} else {
		procShellNotifyIconW.Call(nimModify, uintptr(unsafe.Pointer(&nid)))
	}
	procShowWindow.Call(hMainWnd, swHide)
}

func removeTrayIcon() {
	if !trayAdded || hMainWnd == 0 {
		return
	}
	var nid notifyIconDataW
	nid.CbSize = uint32(unsafe.Sizeof(nid))
	nid.Hwnd = hMainWnd
	nid.UID = 1
	procShellNotifyIconW.Call(nimDelete, uintptr(unsafe.Pointer(&nid)))
	trayAdded = false
}

func restoreFromTray() {
	if hMainWnd == 0 {
		return
	}
	removeTrayIcon()
	if !busy {
		if cfg, err := config.LoadOrCreateAgentConfig(config.DefaultAgentConfigPath()); err == nil && cfg != nil && cfg.AccessSecret != "" {
			setControlText(hEditSecret, cfg.AccessSecret)
		}
	}
	procShowWindow.Call(hMainWnd, swRestore)
	procShowWindow.Call(hMainWnd, swShow)
	procSetForegroundWindow.Call(hMainWnd)
	refreshStatusState()
}

func showTrayMenu() {
	hMenu, _, _ := procCreatePopupMenu.Call()
	if hMenu == 0 {
		return
	}
	defer procDestroyMenu.Call(hMenu)

	procAppendMenuW.Call(hMenu, mfString, trayMenuShow, uintptr(unsafe.Pointer(utf16Ptr("显示 WANG Control 窗口"))))
	procAppendMenuW.Call(hMenu, mfSeparator, 0, 0)
	procAppendMenuW.Call(hMenu, mfString, trayMenuCopyIP, uintptr(unsafe.Pointer(utf16Ptr("复制本机 IP ("+strings.Split(lanIPText, ":")[0]+")"))))
	procAppendMenuW.Call(hMenu, mfString, trayMenuCopyPW, uintptr(unsafe.Pointer(utf16Ptr("复制连接密码"))))
	procAppendMenuW.Call(hMenu, mfSeparator, 0, 0)
	procAppendMenuW.Call(hMenu, mfString, trayMenuExit, uintptr(unsafe.Pointer(utf16Ptr("退出管理窗口（后台服务继续运行）"))))

	var pt point
	procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	procSetForegroundWindow.Call(hMainWnd)
	cmd, _, _ := procTrackPopupMenu.Call(hMenu, tpmBottomAlign|tpmRightButton|tpmReturnCmd, uintptr(pt.X), uintptr(pt.Y), 0, hMainWnd, 0)
	switch cmd {
	case trayMenuShow:
		restoreFromTray()
	case trayMenuCopyIP:
		copyToClipboard(strings.Split(lanIPText, ":")[0])
	case trayMenuCopyPW:
		if sec := getControlText(hEditSecret); sec != "" {
			copyToClipboard(sec)
		}
	case trayMenuExit:
		removeTrayIcon()
		procDestroyWindow.Call(hMainWnd)
	}
}

func drawText(hdc, font uintptr, argb uint32, text string, x, y, w, h int, flags uint32) {
	old, _, _ := procSelectObject.Call(hdc, font)
	procSetBkMode.Call(hdc, transparent)
	procSetTextColor.Call(hdc, colorRef(argb))
	rc := winRect{int32(x), int32(y), int32(x + w), int32(y + h)}
	u16, _ := windows.UTF16FromString(text)
	if len(u16) > 1 {
		procDrawTextW.Call(hdc, uintptr(unsafe.Pointer(&u16[0])), uintptr(len(u16)-1), uintptr(unsafe.Pointer(&rc)), uintptr(flags|dtNoPrefix))
	}
	if old != 0 {
		procSelectObject.Call(hdc, old)
	}
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func hitTestPoint(px, py int) int {
	if boxTrafficClose.contains(px, py) {
		return hitTrafficClose
	}
	if boxTrafficMin.contains(px, py) {
		return hitTrafficMin
	}
	if boxTrafficDummy.contains(px, py) {
		return hitTrafficDummy
	}
	if boxCopyIP.contains(px, py) {
		return hitCopyIP
	}
	if !busy && boxGenSecret.contains(px, py) {
		return hitGenSecret
	}
	if boxCopySecret.contains(px, py) {
		return hitCopySecret
	}
	if !busy {
		if boxToggleHit.contains(px, py) {
			return hitToggleAutoStart
		}
		if boxBtnInstall.contains(px, py) {
			return hitBtnInstall
		}
		if boxBtnUpgrade.contains(px, py) {
			return hitBtnUpgrade
		}
		if boxBtnUninstall.contains(px, py) {
			return hitBtnUninstall
		}
	}
	return hitNone
}

func paintWindow(hwnd uintptr) {
	var ps paintStruct
	hdc, _, _ := procBeginPaint.Call(hwnd, uintptr(unsafe.Pointer(&ps)))
	if hdc == 0 {
		return
	}
	defer procEndPaint.Call(hwnd, uintptr(unsafe.Pointer(&ps)))

	var rc winRect
	procGetClientRect.Call(hwnd, uintptr(unsafe.Pointer(&rc)))
	cw := int(rc.Right - rc.Left)
	ch := int(rc.Bottom - rc.Top)
	if cw <= 0 || ch <= 0 {
		return
	}

	// Double-buffered offscreen DC eliminates flicker completely
	hdcMem, _, _ := procCreateCompatibleDC.Call(hdc)
	hBmp, _, _ := procCreateCompatibleBitmap.Call(hdc, uintptr(cw), uintptr(ch))
	oldBmp, _, _ := procSelectObject.Call(hdcMem, hBmp)
	defer func() {
		procSelectObject.Call(hdcMem, oldBmp)
		procDeleteObject.Call(hBmp)
		procDeleteDC.Call(hdcMem)
	}()

	var g uintptr
	procGdipCreateFromHDC.Call(hdcMem, uintptr(unsafe.Pointer(&g)))
	if g != 0 {
		procGdipSetSmoothing.Call(g, 4) // SmoothingModeAntiAlias

		// 1. Deep obsidian canvas + crisp macOS titlebar
		gdipFillRect(g, colBg, 0, 0, cw, ch)
		titleH := dip(42)
		gdipFillRect(g, colTitlebar, 0, 0, cw, titleH)
		gdipFillRect(g, colDivider, 0, titleH, cw, maxInt(1, dip(1)))

		// 2. macOS Traffic Lights (Close / Minimize / Decorative Green)
		d := dip(13)
		gdipFillCircle(g, colTrafficRed, dip(boxTrafficClose.x), dip(boxTrafficClose.y), d)
		gdipFillCircle(g, colTrafficYellow, dip(boxTrafficMin.x), dip(boxTrafficMin.y), d)
		gdipFillCircle(g, colTrafficGreen, dip(boxTrafficDummy.x), dip(boxTrafficDummy.y), d)
		if hoverTraffic {
			gdipDrawCloseGlyph(g, colTrafficGlyph, dip(boxTrafficClose.x)+d/2, dip(boxTrafficClose.y)+d/2, maxInt(3, dip(3)))
			// Minimize dash inside yellow dot
			dashW := maxInt(5, dip(7))
			dashH := maxInt(1, dip(1))
			gdipFillRect(g, 0xFF5A3E00, dip(boxTrafficMin.x)+(d-dashW)/2, dip(boxTrafficMin.y)+(d-dashH)/2, dashW, dashH)
		}

		// 3. Brand Header Icon + Pill
		drawBrandIcon(g, dip(24), dip(58), dip(44))
		gdipFillRoundRectBorder(g, colPillBg, colPillEdge, dip(242), dip(62), dip(158), dip(22), dip(11), maxInt(1, dip(1)))

		// 4. Live Service Status Card
		bdr := maxInt(1, dip(1))
		gdipFillRoundRectBorder(g, colCard, colCardBorder, dip(boxStatusCard.x), dip(boxStatusCard.y), dip(boxStatusCard.w), dip(boxStatusCard.h), dip(12), bdr)
		dotColor := uint32(colAmberDot)
		glowColor := uint32(colAmberGlow)
		if svcRunning {
			dotColor = colGreenDot
			glowColor = colGreenGlow
		}
		gdipFillCircle(g, glowColor, dip(39), dip(138), dip(22))
		gdipFillCircle(g, dotColor, dip(45), dip(144), dip(10))

		if svcRunning {
			gdipFillRoundRectBorder(g, colPurpleBg, colPurpleEdge, dip(246), dip(131), dip(66), dip(20), dip(10), bdr)
		}

		// Copy IP Pill on right of status card
		ipCopied := time.Now().Before(copiedIPUntil)
		ipBg, ipEdge := uint32(colPillBg), uint32(colPillEdge)
		if ipCopied {
			ipBg, ipEdge = colCopyCopied, colCopyOkEdge
		} else if hoverTarget == hitCopyIP {
			ipBg, ipEdge = colCopyHover, colFocusRing
		}
		gdipFillRoundRectBorder(g, ipBg, ipEdge, dip(boxCopyIP.x), dip(boxCopyIP.y), dip(boxCopyIP.w), dip(boxCopyIP.h), dip(8), bdr)

		// 5. Grouped macOS Form Card
		gdipFillRoundRectBorder(g, colCard, colCardBorder, dip(boxFormCard.x), dip(boxFormCard.y), dip(boxFormCard.w), dip(boxFormCard.h), dip(12), bdr)

		// Divider between LAN settings and Optional VPS Relay settings
		gdipFillRect(g, colDivider, dip(42), dip(354), dip(596), bdr)

		// 6. Rounded Input Containers with macOS Blue Focus Ring
		focusedHwnd, _, _ := procGetFocus.Call()
		drawInputBox := func(box uiBox, editHwnd uintptr) {
			if focusedHwnd == editHwnd && editHwnd != 0 {
				gdipFillRoundRectBorder(g, colInputBg, colFocusRing, dip(box.x), dip(box.y), dip(box.w), dip(box.h), dip(8), maxInt(2, dip(2)))
			} else {
				gdipFillRoundRectBorder(g, colInputBg, colInputEdge, dip(box.x), dip(box.y), dip(box.w), dip(box.h), dip(8), bdr)
			}
		}
		drawInputBox(boxInputName, hEditName)
		drawInputBox(boxInputGroup, hEditGroup)
		drawInputBox(boxInputSec, hEditSecret)
		drawInputBox(boxInputRelay, hEditRelayURL)
		drawInputBox(boxInputRSec, hEditRelaySec)

		// Generate Secret mini button
		secGen := time.Now().Before(generatedSecretUntil)
		gBg, gEdge := uint32(colSecondary), uint32(colSecondaryEdge)
		if secGen {
			gBg, gEdge = colCopyCopied, colCopyOkEdge
		} else if pressTarget == hitGenSecret {
			gBg, gEdge = colSecondaryDown, colFocusRing
		} else if hoverTarget == hitGenSecret {
			gBg, gEdge = colSecondaryHover, colFocusRing
		}
		gdipFillRoundRectBorder(g, gBg, gEdge, dip(boxGenSecret.x), dip(boxGenSecret.y), dip(boxGenSecret.w), dip(boxGenSecret.h), dip(8), bdr)

		// Copy Password mini button
		secCopied := time.Now().Before(copiedSecretUntil)
		cBg, cEdge := uint32(colCopyBg), uint32(colCopyBorder)
		if secCopied {
			cBg, cEdge = colCopyCopied, colCopyOkEdge
		} else if pressTarget == hitCopySecret {
			cBg, cEdge = colSecondaryDown, colFocusRing
		} else if hoverTarget == hitCopySecret {
			cBg, cEdge = colCopyHover, colFocusRing
		}
		gdipFillRoundRectBorder(g, cBg, cEdge, dip(boxCopySecret.x), dip(boxCopySecret.y), dip(boxCopySecret.w), dip(boxCopySecret.h), dip(8), bdr)

		// Divider + macOS Auto-Start Toggle Switch row inside Form Card
		gdipFillRect(g, colDivider, dip(42), dip(502), dip(596), bdr)
		trackBg := uint32(0xFF2B3648)
		trackEdge := uint32(0xFF3A4961)
		if autoStartOn {
			trackBg = 0xFF22C55E
			trackEdge = 0xFF16A34A
		} else if hoverTarget == hitToggleAutoStart {
			trackBg = 0xFF36445B
		}
		tx, ty, tw, th := dip(boxToggleTrack.x), dip(boxToggleTrack.y), dip(boxToggleTrack.w), dip(boxToggleTrack.h)
		gdipFillRoundRectBorder(g, trackBg, trackEdge, tx, ty, tw, th, th/2, bdr)
		knobPad := maxInt(2, dip(3))
		knobD := th - 2*knobPad
		knobX := tx + knobPad
		if autoStartOn {
			knobX = tx + tw - knobPad - knobD
		}
		gdipFillCircle(g, 0xFFF8FAFC, knobX, ty+knobPad, knobD)

		// 7. Bottom macOS Action Buttons
		drawBtn := func(box uiBox, hitID int, baseBg, hoverBg, downBg, edge uint32) {
			bg := baseBg
			if busy {
				bg = 0xFF1A2232
				edge = 0xFF243044
			} else if pressTarget == hitID {
				bg = downBg
			} else if hoverTarget == hitID {
				bg = hoverBg
			}
			if edge != 0 {
				gdipFillRoundRectBorder(g, bg, edge, dip(box.x), dip(box.y), dip(box.w), dip(box.h), dip(10), bdr)
			} else {
				gdipFillRoundRect(g, bg, dip(box.x), dip(box.y), dip(box.w), dip(box.h), dip(10))
			}
		}
		drawBtn(boxBtnInstall, hitBtnInstall, colPrimary, colPrimaryHover, colPrimaryDown, 0)
		drawBtn(boxBtnUpgrade, hitBtnUpgrade, colSecondary, colSecondaryHover, colSecondaryDown, colSecondaryEdge)
		drawBtn(boxBtnUninstall, hitBtnUninstall, colDanger, colDangerHover, colDangerDown, colDangerEdge)

		// Subtle outer frame border (1px crisp edge on all sides)
		gdipFillRect(g, colOuterEdge, 0, 0, cw, bdr)
		gdipFillRect(g, colOuterEdge, 0, ch-bdr, cw, bdr)
		gdipFillRect(g, colOuterEdge, 0, 0, bdr, ch)
		gdipFillRect(g, colOuterEdge, cw-bdr, 0, bdr, ch)

		procGdipDeleteGraphics.Call(g)
	}

	// ---------- ClearType Text Layer ----------
	titleStr := fmt.Sprintf("WANG Control — Windows 被控端向导 v%s", config.Version)
	drawText(hdcMem, hFontTitlebar, 0xFF94A3B8, titleStr, dip(90), 0, cw-dip(180), dip(42), dtCenter|dtVCenter|dtSingleLine)

	// Brand Header text
	drawText(hdcMem, hFontBrand, 0xFFF8FAFC, "WANG Control", dip(80), dip(57), dip(156), dip(28), dtLeft|dtVCenter|dtSingleLine)
	drawText(hdcMem, hFontBadge, 0xFF93C5FD, "Windows 全权限被控端", dip(242), dip(62), dip(158), dip(22), dtCenter|dtVCenter|dtSingleLine)
	drawText(hdcMem, hFontSub, 0xFF94A3B8, "LocalSystem 系统服务 · 支持 UAC / 锁屏 / 局域网直连 / 海外 VPS 穿透", dip(80), dip(86), dip(572), dip(20), dtLeft|dtVCenter|dtSingleLine|dtEndEllipsis)

	// Status Card text
	statusTitle := svcStatusMsg
	if busy && busyMsg != "" {
		statusTitle = busyMsg
	}
	drawText(hdcMem, hFontStatus, 0xFFF1F5F9, statusTitle, dip(68), dip(129), dip(174), dip(24), dtLeft|dtVCenter|dtSingleLine|dtEndEllipsis)
	if svcRunning {
		drawText(hdcMem, hFontBadge, 0xFFC4B5FD, "SYSTEM", dip(246), dip(131), dip(66), dip(20), dtCenter|dtVCenter|dtSingleLine)
	}
	drawText(hdcMem, hFontSub, 0xFF64748B, "防火墙 TCP 17890 + UDP 17891 自动放行", dip(68), dip(153), dip(390), dip(18), dtLeft|dtVCenter|dtSingleLine)

	ipLabel := "LAN " + lanIPText
	ipTextCol := uint32(0xFF60A5FA)
	if time.Now().Before(copiedIPUntil) {
		ipLabel = "已复制 IP ✓"
		ipTextCol = 0xFF4ADE80
	}
	drawText(hdcMem, hFontBadge, ipTextCol, ipLabel, dip(boxCopyIP.x), dip(boxCopyIP.y), dip(boxCopyIP.w), dip(boxCopyIP.h), dtCenter|dtVCenter|dtSingleLine)

	// Form Labels
	drawText(hdcMem, hFontLabel, 0xFFCBD5E1, "设备名称（在 Mac 列表显示）", dip(42), dip(208), dip(286), dip(20), dtLeft|dtVCenter|dtSingleLine)
	drawText(hdcMem, hFontLabel, 0xFFCBD5E1, "设备分组（如 Home LAN / Unraid VM）", dip(352), dip(208), dip(286), dip(20), dtLeft|dtVCenter|dtSingleLine)
	drawText(hdcMem, hFontLabel, 0xFFCBD5E1, "连接密码 / Access Secret（修改或随机生成后请点下方保存生效）", dip(42), dip(280), dip(596), dip(20), dtLeft|dtVCenter|dtSingleLine)

	genLabel := "随机生成"
	genCol := uint32(0xFFE2E8F0)
	if time.Now().Before(generatedSecretUntil) {
		genLabel = "已生成 ✓"
		genCol = 0xFF4ADE80
	}
	drawText(hdcMem, hFontBadge, genCol, genLabel, dip(boxGenSecret.x), dip(boxGenSecret.y), dip(boxGenSecret.w), dip(boxGenSecret.h), dtCenter|dtVCenter|dtSingleLine)

	copyLabel := "复制密码"
	copyCol := uint32(0xFF93C5FD)
	if time.Now().Before(copiedSecretUntil) {
		copyLabel = "已复制 ✓"
		copyCol = 0xFF4ADE80
	}
	drawText(hdcMem, hFontBadge, copyCol, copyLabel, dip(boxCopySecret.x), dip(boxCopySecret.y), dip(boxCopySecret.w), dip(boxCopySecret.h), dtCenter|dtVCenter|dtSingleLine)

	drawText(hdcMem, hFontLabel, 0xFF94A3B8, "海外中转 VPS 地址（可选，仅在家局域网直连可留空）", dip(42), dip(363), dip(596), dip(20), dtLeft|dtVCenter|dtSingleLine)
	drawText(hdcMem, hFontLabel, 0xFF94A3B8, "中转 VPS 密钥 / Relay Secret（可选）", dip(42), dip(431), dip(596), dip(20), dtLeft|dtVCenter|dtSingleLine)

	// macOS Auto-Start Toggle Row Text
	drawText(hdcMem, hFontLabel, 0xFFE2E8F0, "开机自动启动并静默隐藏到托盘（后台服务已默认随系统自启）", dip(42), dip(515), dip(470), dip(22), dtLeft|dtVCenter|dtSingleLine)
	toggleStateTxt := "已关闭"
	toggleStateCol := uint32(0xFF64748B)
	if autoStartOn {
		toggleStateTxt = "已开启"
		toggleStateCol = 0xFF4ADE80
	}
	drawText(hdcMem, hFontBadge, toggleStateCol, toggleStateTxt, dip(532), dip(515), dip(54), dip(22), dtRight|dtVCenter|dtSingleLine)

	// Bottom Buttons Text
	btnPrimaryCol := uint32(0xFFFFFFFF)
	btnSecCol := uint32(0xFFE2E8F0)
	btnDangerCol := uint32(0xFFFCA5A5)
	if busy {
		btnPrimaryCol = 0xFF64748B
		btnSecCol = 0xFF64748B
		btnDangerCol = 0xFF64748B
	}
	installTxt := "一键安装 / 保存并启动"
	if busy {
		installTxt = "正在执行中..."
	}
	drawText(hdcMem, hFontBtnBold, btnPrimaryCol, installTxt, dip(boxBtnInstall.x), dip(boxBtnInstall.y), dip(boxBtnInstall.w), dip(boxBtnInstall.h), dtCenter|dtVCenter|dtSingleLine)
	drawText(hdcMem, hFontBtn, btnSecCol, "在线一键升级", dip(boxBtnUpgrade.x), dip(boxBtnUpgrade.y), dip(boxBtnUpgrade.w), dip(boxBtnUpgrade.h), dtCenter|dtVCenter|dtSingleLine)
	drawText(hdcMem, hFontBtn, btnDangerCol, "一键卸载", dip(boxBtnUninstall.x), dip(boxBtnUninstall.y), dip(boxBtnUninstall.w), dip(boxBtnUninstall.h), dtCenter|dtVCenter|dtSingleLine)

	procBitBlt.Call(hdc, 0, 0, uintptr(cw), uintptr(ch), hdcMem, 0, 0, srcCopy)
}

func wndProc(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
	switch msg {
	case wmEraseBkgnd:
		return 1

	case wmPaint:
		paintWindow(hwnd)
		return 0

	case wmUserRefresh:
		repaint()
		return 0

	case wmUserRestore:
		restoreFromTray()
		return 0

	case wmTrayCallback:
		ev := lParam & 0xFFFF
		switch ev {
		case wmLButtonUp, wmLButtonDblClk:
			restoreFromTray()
		case wmRButtonUp:
			showTrayMenu()
		}
		return 0

	case wmSysCommand:
		if (wParam & 0xFFF0) == scMinimize {
			hideToTray(true)
			return 0
		}

	case wmCtlColorEdit:
		procSetTextColor.Call(wParam, colorRef(0xFFF1F5F9))
		procSetBkColor.Call(wParam, colorRef(colInputBg))
		procSetBkMode.Call(wParam, opaqueMode)
		return hBrushInput

	case wmCommand:
		notify := (wParam >> 16) & 0xFFFF
		if notify == enSetFocus || notify == enKillFocus {
			repaint()
			return 0
		}

	case wmSetCursor:
		if (lParam & 0xFFFF) == 1 { // HTCLIENT
			if hoverTarget != hitNone && hoverTarget != hitTrafficDummy {
				procSetCursor.Call(hCursorHand)
			} else {
				procSetCursor.Call(hCursorArrow)
			}
			return 1
		}

	case wmMouseMove:
		px := int(int16(lParam & 0xFFFF))
		py := int(int16((lParam >> 16) & 0xFFFF))
		if !trackingLeaf {
			tme := trackMouseEventStruct{
				CbSize:    uint32(unsafe.Sizeof(trackMouseEventStruct{})),
				DwFlags:   tmeLeave,
				HwndTrack: hwnd,
			}
			procTrackMouseEvent.Call(uintptr(unsafe.Pointer(&tme)))
			trackingLeaf = true
		}
		newHit := hitTestPoint(px, py)
		newTraffic := boxTrafficArea.contains(px, py)
		if newHit != hoverTarget || newTraffic != hoverTraffic {
			hoverTarget = newHit
			hoverTraffic = newTraffic
			repaint()
		}
		return 0

	case wmMouseLeave:
		trackingLeaf = false
		if hoverTarget != hitNone || hoverTraffic || pressTarget != hitNone {
			hoverTarget = hitNone
			hoverTraffic = false
			pressTarget = hitNone
			repaint()
		}
		return 0

	case wmLButtonDown:
		px := int(int16(lParam & 0xFFFF))
		py := int(int16((lParam >> 16) & 0xFFFF))
		hit := hitTestPoint(px, py)
		if hit != hitNone {
			pressTarget = hit
			repaint()
			return 0
		}
		// Allow dragging anywhere in the macOS titlebar or empty header background
		if py <= dip(112) {
			procReleaseCapture.Call()
			procSendMessageW.Call(hwnd, wmNCLButtonDown, htCaption, 0)
			return 0
		}
		return 0

	case wmLButtonUp:
		px := int(int16(lParam & 0xFFFF))
		py := int(int16((lParam >> 16) & 0xFFFF))
		hit := hitTestPoint(px, py)
		wasPressed := pressTarget
		pressTarget = hitNone
		repaint()
		if wasPressed != hitNone && wasPressed == hit {
			switch hit {
			case hitTrafficClose:
				procDestroyWindow.Call(hwnd)
			case hitTrafficMin:
				hideToTray(true)
			case hitToggleAutoStart:
				if !busy {
					want := !autoStartOn
					autoStartOn = want
					repaint()
					go func(enable bool) {
						if err := setAutoStart(enable); err != nil {
							autoStartOn = isAutoStartEnabled()
							procPostMessageW.Call(hMainWnd, wmUserRefresh, 0, 0)
							showMsg("设置开机自启失败", err.Error(), mbOK|mbIconError)
							return
						}
						procPostMessageW.Call(hMainWnd, wmUserRefresh, 0, 0)
					}(want)
				}
			case hitGenSecret:
				if !busy {
					newSec := config.RandomHex(8)
					setControlText(hEditSecret, newSec)
					generatedSecretUntil = time.Now().Add(2000 * time.Millisecond)
					repaint()
					go func() {
						time.Sleep(2100 * time.Millisecond)
						procPostMessageW.Call(hMainWnd, wmUserRefresh, 0, 0)
					}()
				}
			case hitCopySecret:
				if sec := getControlText(hEditSecret); sec != "" {
					copyToClipboard(sec)
					copiedSecretUntil = time.Now().Add(1800 * time.Millisecond)
					repaint()
					go func() {
						time.Sleep(1900 * time.Millisecond)
						procPostMessageW.Call(hMainWnd, wmUserRefresh, 0, 0)
					}()
				}
			case hitCopyIP:
				ipOnly := strings.Split(lanIPText, ":")[0]
				copyToClipboard(ipOnly)
				copiedIPUntil = time.Now().Add(1800 * time.Millisecond)
				repaint()
				go func() {
					time.Sleep(1900 * time.Millisecond)
					procPostMessageW.Call(hMainWnd, wmUserRefresh, 0, 0)
				}()
			case hitBtnInstall:
				if !busy {
					doInstall()
				}
			case hitBtnUpgrade:
				if !busy {
					doUpgrade()
				}
			case hitBtnUninstall:
				if !busy {
					doUninstall()
				}
			}
		}
		return 0

	case wmDestroy:
		removeTrayIcon()
		if hAppIcon != 0 {
			procDestroyIcon.Call(hAppIcon)
			hAppIcon = 0
		}
		procPostQuitMessage.Call(0)
		return 0
	}
	ret, _, _ := procDefWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
	return ret
}

func makeFont(dipSize int, weight int32, face string) uintptr {
	h := int32(-dip(dipSize))
	f, _, _ := procCreateFontW.Call(
		uintptr(uint32(h)), 0, 0, 0, uintptr(weight), 0, 0, 0, 1, 0, 0, 5, 0,
		uintptr(unsafe.Pointer(utf16Ptr(face))),
	)
	return f
}

func createEditInside(hInst uintptr, box uiBox, text string) uintptr {
	padX := dip(12)
	editH := dip(22)
	editY := dip(box.y) + (dip(box.h)-editH)/2 + dip(1)
	hwnd, _, _ := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(utf16Ptr("EDIT"))),
		uintptr(unsafe.Pointer(utf16Ptr(text))),
		uintptr(wsChild|wsVisible|wsTabStop|esAutoHScroll),
		uintptr(dip(box.x)+padX), uintptr(editY), uintptr(dip(box.w)-2*padX), uintptr(editH),
		hMainWnd, 0, hInst, 0,
	)
	if hFontInput != 0 {
		procSendMessageW.Call(hwnd, wmSetFont, hFontInput, 1)
	}
	return hwnd
}

func main() {
	runtime.LockOSThread()
	_, _, _ = procSetProcessDPIAware.Call()

	// Parse launch flags
	previewMode := false
	startMinimized := false
	relaunchMode := false
	for _, a := range os.Args[1:] {
		switch a {
		case "--preview":
			previewMode = true
		case "--minimized":
			startMinimized = true
		case "--relaunch":
			relaunchMode = true
		}
	}

	// Single-instance check: if already running (e.g. hidden in tray), restore existing window instead of opening a duplicate!
	if !previewMode && !relaunchMode {
		if existing, _, _ := procFindWindowW.Call(uintptr(unsafe.Pointer(utf16Ptr("WangControlMacSetupWnd"))), 0); existing != 0 {
			if !startMinimized {
				procPostMessageW.Call(existing, wmUserRestore, 0, 0)
			}
			return
		}
	}

	if !previewMode && !isAdmin() {
		if elevateSelf() {
			return
		}
		showMsg("需要管理员权限", "请右键本程序选择「以管理员身份运行」以安装 LocalSystem 系统服务。", mbOK|mbIconError)
		return
	}

	// Clean up leftover .old* backups after previous Setup Wizard self-upgrades
	if selfExe, err := os.Executable(); err == nil {
		updater.CleanOldBackups(selfExe)
	}

	si := gdiplusStartupInput{GdiplusVersion: 1}
	procGdiplusStartup.Call(uintptr(unsafe.Pointer(&gdipToken)), uintptr(unsafe.Pointer(&si)), 0)
	if gdipToken != 0 {
		defer procGdiplusShutdown.Call(gdipToken)
	}

	dpiScale = detectDPIScale()
	hInst, _, _ := procGetModuleHandleW.Call(0)
	hAppIcon = createBrandHIcon(32)
	hCursorArrow, _, _ = procLoadCursorW.Call(0, idcArrow)
	hCursorHand, _, _ = procLoadCursorW.Call(0, idcHand)
	hBrushBg, _, _ = procCreateSolidBrush.Call(colorRef(colBg))
	hBrushInput, _, _ = procCreateSolidBrush.Call(colorRef(colInputBg))

	uiFace := "Microsoft YaHei UI"
	hFontTitlebar = makeFont(12, 500, uiFace)
	hFontBrand = makeFont(20, 700, "Segoe UI")
	hFontSub = makeFont(12, 400, uiFace)
	hFontLabel = makeFont(13, 500, uiFace)
	hFontInput = makeFont(14, 400, uiFace)
	hFontBadge = makeFont(11, 600, uiFace)
	hFontStatus = makeFont(14, 600, uiFace)
	hFontBtnBold = makeFont(14, 700, uiFace)
	hFontBtn = makeFont(13, 600, uiFace)

	className := utf16Ptr("WangControlMacSetupWnd")
	wc := wndClassExW{
		CbSize:        uint32(unsafe.Sizeof(wndClassExW{})),
		LpfnWndProc:   syscall.NewCallback(wndProc),
		HInstance:     hInst,
		HIcon:         hAppIcon,
		HIconSm:       hAppIcon,
		HCursor:       hCursorArrow,
		HbrBackground: hBrushBg,
		LpszClassName: className,
	}
	procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))

	winW := dip(winLogicalW)
	winH := dip(winLogicalH)
	screenW, _, _ := procGetSystemMetrics.Call(0)
	screenH, _, _ := procGetSystemMetrics.Call(1)
	posX := (int(screenW) - winW) / 2
	posY := (int(screenH) - winH) / 2

	title := fmt.Sprintf("WANG Control Windows 被控端向导 v%s", config.Version)
	winStyle := uint32(wsPopup | wsSysMenu | wsMinimizeBox | wsClipChildren)
	if !startMinimized {
		winStyle |= wsVisible
	}
	hMainWnd, _, _ = procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(className)),
		uintptr(unsafe.Pointer(utf16Ptr(title))),
		uintptr(winStyle),
		uintptr(posX), uintptr(posY), uintptr(winW), uintptr(winH),
		0, 0, hInst, 0,
	)

	// Allow non-elevated Start Menu / double-click launches to wake this elevated tray window without UAC prompt (UIPI)
	if procChangeWindowMsgFilter.Find() == nil {
		procChangeWindowMsgFilter.Call(hMainWnd, wmUserRestore, 1, 0) // MSGFLT_ALLOW = 1
	}

	// Enable native Windows 11 rounded corners & DWM drop shadow
	cornerPref := uint32(dwmwcpRound)
	procDwmSetWindowAttribute.Call(hMainWnd, dwmwaWindowCornerPreference, uintptr(unsafe.Pointer(&cornerPref)), 4)
	mShadow := margins{1, 1, 1, 1}
	procDwmExtendFrameIntoClientArea.Call(hMainWnd, uintptr(unsafe.Pointer(&mShadow)))

	cfg, _ := config.LoadOrCreateAgentConfig(config.DefaultAgentConfigPath())
	if cfg == nil {
		cfg = &config.AgentConfig{
			DeviceName:   sysinfo.Hostname(),
			Group:        "Home LAN",
			AccessSecret: config.RandomHex(6),
		}
	}

	hEditName = createEditInside(hInst, boxInputName, cfg.DeviceName)
	hEditGroup = createEditInside(hInst, boxInputGroup, cfg.Group)
	hEditSecret = createEditInside(hInst, boxInputSec, cfg.AccessSecret)
	hEditRelayURL = createEditInside(hInst, boxInputRelay, cfg.RelayURL)
	hEditRelaySec = createEditInside(hInst, boxInputRSec, cfg.RelaySecret)

	refreshStatusState()
	if svcRunning {
		autoStartOn = isAutoStartEnabled()
	} else {
		// Default ON for fresh installs so clicking Install enables silent tray auto-start automatically
		autoStartOn = true
	}

	if startMinimized {
		hideToTray(false)
	} else {
		procShowWindow.Call(hMainWnd, swShow)
		procUpdateWindow.Call(hMainWnd)
	}

	var m msgStruct
	for {
		r, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
		if int32(r) <= 0 {
			break
		}
		if handled, _, _ := procIsDialogMessageW.Call(hMainWnd, uintptr(unsafe.Pointer(&m))); handled != 0 {
			continue
		}
		procTranslateMessage.Call(uintptr(unsafe.Pointer(&m)))
		procDispatchMessageW.Call(uintptr(unsafe.Pointer(&m)))
	}
}
