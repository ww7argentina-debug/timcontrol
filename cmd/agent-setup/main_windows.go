//go:build windows

package main

import (
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"github.com/timcontrol/timcontrol/pkg/config"
	"github.com/timcontrol/timcontrol/pkg/sysinfo"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc/mgr"
)

var (
	user32   = windows.NewLazySystemDLL("user32.dll")
	gdi32    = windows.NewLazySystemDLL("gdi32.dll")
	shell32  = windows.NewLazySystemDLL("shell32.dll")
	kernel32 = windows.NewLazySystemDLL("kernel32.dll")

	procRegisterClassExW     = user32.NewProc("RegisterClassExW")
	procCreateWindowExW      = user32.NewProc("CreateWindowExW")
	procDefWindowProcW       = user32.NewProc("DefWindowProcW")
	procGetMessageW          = user32.NewProc("GetMessageW")
	procTranslateMessage     = user32.NewProc("TranslateMessage")
	procDispatchMessageW     = user32.NewProc("DispatchMessageW")
	procPostQuitMessage      = user32.NewProc("PostQuitMessage")
	procShowWindow           = user32.NewProc("ShowWindow")
	procUpdateWindow         = user32.NewProc("UpdateWindow")
	procSendMessageW         = user32.NewProc("SendMessageW")
	procGetWindowTextLengthW = user32.NewProc("GetWindowTextLengthW")
	procGetWindowTextW       = user32.NewProc("GetWindowTextW")
	procSetWindowTextW       = user32.NewProc("SetWindowTextW")
	procEnableWindow         = user32.NewProc("EnableWindow")
	procMessageBoxW          = user32.NewProc("MessageBoxW")
	procLoadCursorW          = user32.NewProc("LoadCursorW")
	procGetSystemMetrics     = user32.NewProc("GetSystemMetrics")
	procSetProcessDPIAware   = user32.NewProc("SetProcessDPIAware")
	procGetDpiForSystem      = user32.NewProc("GetDpiForSystem")
	procGetDC                = user32.NewProc("GetDC")
	procReleaseDC            = user32.NewProc("ReleaseDC")
	procAdjustWindowRectEx   = user32.NewProc("AdjustWindowRectEx")
	procCreateFontW          = gdi32.NewProc("CreateFontW")
	procGetDeviceCaps        = gdi32.NewProc("GetDeviceCaps")
	procSetBkMode            = gdi32.NewProc("SetBkMode")
	procGetStockObject       = gdi32.NewProc("GetStockObject")
	procGetModuleHandleW     = kernel32.NewProc("GetModuleHandleW")
	procShellExecuteW        = shell32.NewProc("ShellExecuteW")
)

const (
	wsOverlapped  = 0x00000000
	wsCaption     = 0x00C00000
	wsSysMenu     = 0x00080000
	wsMinimizeBox = 0x00020000
	wsVisible     = 0x10000000
	wsChild       = 0x40000000
	wsTabStop     = 0x00010000
	wsBorder      = 0x00800000
	wsExClientEdge = 0x00000200

	esAutoHScroll = 0x0080
	bsPushButton  = 0x00000000
	bsDefPushBtn  = 0x00000001

	wmCreate        = 0x0001
	wmDestroy       = 0x0002
	wmCommand       = 0x0111
	wmSetFont       = 0x0030
	wmCtlColorStatic = 0x0138

	swShow      = 5
	colorWindow = 5
	idcArrow    = 32512
	transparent = 1
	whiteBrush  = 0
	logPixelsX  = 88

	mbOK              = 0x00000000
	mbIconInformation = 0x00000040
	mbIconError       = 0x00000010
	mbYesNo           = 0x00000004
	mbIconQuestion    = 0x00000020
	idYes             = 6

	idBtnInstall   = 1001
	idBtnUpgrade   = 1002
	idBtnUninstall = 1003
)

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

type msgStruct struct {
	Hwnd    uintptr
	Message uint32
	WParam  uintptr
	LParam  uintptr
	Time    uint32
	Pt      point
}

var (
	dpiScale      = 1.0
	hWhiteBrush   uintptr
	hMainWnd      uintptr
	hFontNormal   uintptr
	hFontBold     uintptr
	hStatusLbl    uintptr
	hEditName     uintptr
	hEditGroup    uintptr
	hEditSecret   uintptr
	hEditRelayURL uintptr
	hEditRelaySec uintptr
	hBtnInstall   uintptr
	hBtnUpgrade   uintptr
	hBtnUninstall uintptr
	busy          bool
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

func getControlText(hwnd uintptr) string {
	n, _, _ := procGetWindowTextLengthW.Call(hwnd)
	buf := make([]uint16, n+1)
	procGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), n+1)
	return strings.TrimSpace(windows.UTF16ToString(buf))
}

func setControlText(hwnd uintptr, s string) {
	procSetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(utf16Ptr(s))))
}

func setBusy(b bool) {
	busy = b
	val := uintptr(1)
	if b {
		val = 0
	}
	procEnableWindow.Call(hBtnInstall, val)
	procEnableWindow.Call(hBtnUpgrade, val)
	procEnableWindow.Call(hBtnUninstall, val)
}

func showMsg(title, body string, flags uintptr) uintptr {
	r, _, _ := procMessageBoxW.Call(hMainWnd, uintptr(unsafe.Pointer(utf16Ptr(body))), uintptr(unsafe.Pointer(utf16Ptr(title))), flags)
	return r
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

func serviceStatusText() string {
	m, err := mgr.Connect()
	if err != nil {
		return "状态: 未知"
	}
	defer m.Disconnect()
	s, err := m.OpenService("TimControlAgent")
	if err != nil {
		return "未安装"
	}
	defer s.Close()
	st, err := s.Query()
	if err != nil {
		return "已安装"
	}
	if st.State == 4 { // SERVICE_RUNNING
		return "运行中 (LocalSystem 全权限)"
	}
	return "已安装但未运行"
}

func refreshStatusLabel() {
	ips := sysinfo.LocalIPv4s()
	ipStr := "未知"
	if len(ips) > 0 {
		ipStr = strings.Join(ips, ", ")
	}
	setControlText(hStatusLbl, fmt.Sprintf("服务状态：%s   |   本机局域网 IP：%s (端口 17890)", serviceStatusText(), ipStr))
}

func createCtrl(hInst uintptr, cls, text string, style, exStyle uint32, x, y, w, h int, id uintptr, font uintptr) uintptr {
	hwnd, _, _ := procCreateWindowExW.Call(
		uintptr(exStyle),
		uintptr(unsafe.Pointer(utf16Ptr(cls))),
		uintptr(unsafe.Pointer(utf16Ptr(text))),
		uintptr(wsChild|wsVisible|style),
		uintptr(dip(x)), uintptr(dip(y)), uintptr(dip(w)), uintptr(dip(h)),
		hMainWnd, id, hInst, 0,
	)
	if font != 0 {
		procSendMessageW.Call(hwnd, wmSetFont, font, 1)
	}
	return hwnd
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

	setBusy(true)
	setControlText(hStatusLbl, "正在安装 TimControl 全权限服务，请稍候...")

	go func() {
		defer func() {
			setBusy(false)
			refreshStatusLabel()
		}()

		installDir := `C:\Program Files\TimControl`
		cfgPath := config.DefaultAgentConfigPath()
		targetExe := filepath.Join(installDir, "timcontrol-agent.exe")

		if err := os.MkdirAll(installDir, 0755); err != nil {
			showMsg("安装失败", err.Error(), mbOK|mbIconError)
			return
		}
		if err := os.MkdirAll(filepath.Dir(cfgPath), 0700); err != nil {
			showMsg("安装失败", err.Error(), mbOK|mbIconError)
			return
		}

		// Stop existing service before replacing executable
		_ = runHidden("net", "stop", "TimControlAgent")
		time.Sleep(1500 * time.Millisecond)

		// Write embedded agent binary (or fallback to downloading latest from GitHub)
		if len(embeddedAgent) > 0 {
			if err := os.WriteFile(targetExe, embeddedAgent, 0755); err != nil {
				showMsg("写入程序失败", err.Error(), mbOK|mbIconError)
				return
			}
		} else {
			setControlText(hStatusLbl, "正在从 GitHub 下载最新版被控端...")
			if err := os.WriteFile(targetExe, []byte{}, 0755); err != nil {
				showMsg("安装失败", err.Error(), mbOK|mbIconError)
				return
			}
			// Fallback copy sibling timcontrol-agent-windows-amd64.exe if present
			exeDir := filepath.Dir(os.Args[0])
			sib := filepath.Join(exeDir, "timcontrol-agent-windows-amd64.exe")
			if raw, err := os.ReadFile(sib); err == nil && len(raw) > 0 {
				_ = os.WriteFile(targetExe, raw, 0755)
			} else {
				showMsg("缺少核心程序", "请下载完整版 TimControl-Agent-Setup-windows-amd64.exe。", mbOK|mbIconError)
				return
			}
		}

		// Save configuration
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

		// Open Windows Firewall rules for Direct LAN IPv4/IPv6 (TCP 17890) & UDP discovery (17891)
		_ = runHidden("netsh", "advfirewall", "firewall", "delete", "rule", "name=TimControl Agent LAN")
		_ = runHidden("netsh", "advfirewall", "firewall", "delete", "rule", "name=TimControl Agent Discovery")
		_ = runHidden("netsh", "advfirewall", "firewall", "add", "rule", "name=TimControl Agent LAN", "dir=in", "action=allow", "protocol=TCP", "localport=17890")
		_ = runHidden("netsh", "advfirewall", "firewall", "add", "rule", "name=TimControl Agent Discovery", "dir=in", "action=allow", "protocol=UDP", "localport=17891")

		// Install & start LocalSystem Windows Service
		if err := runHidden(targetExe, "--config", cfgPath, "install"); err != nil {
			showMsg("服务注册失败", err.Error(), mbOK|mbIconError)
			return
		}

		ips := sysinfo.LocalIPv4s()
		ipHint := "本机局域网 IP"
		if len(ips) > 0 {
			ipHint = ips[0]
		}
		showMsg(
			"TimControl 安装成功！",
			fmt.Sprintf("已成功注册为 LocalSystem 开机自启全权限服务（支持 UAC / 锁屏 / Ctrl+Alt+Del）！\n\n本机 IP：%s（端口 17890）\n连接密码：%s\n\n现在在你的 Mac 上打开 TimControl，点「扫描局域网」即可直接连接！", ipHint, secret),
			mbOK|mbIconInformation,
		)
	}()
}

func doUpgrade() {
	targetExe := `C:\Program Files\TimControl\timcontrol-agent.exe`
	if _, err := os.Stat(targetExe); err != nil {
		showMsg("尚未安装", "本机还未安装 TimControl 被控端，请先点击「一键安装 / 保存并启动」。", mbOK|mbIconInformation)
		return
	}
	setBusy(true)
	setControlText(hStatusLbl, "正在从 GitHub Releases 检查并升级最新版本...")

	go func() {
		defer func() {
			setBusy(false)
			refreshStatusLabel()
		}()
		cmd := exec.Command(targetExe, "--config", config.DefaultAgentConfigPath(), "upgrade")
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
		out, err := cmd.CombinedOutput()
		if err != nil {
			showMsg("升级失败", fmt.Sprintf("%v\n%s", err, strings.TrimSpace(string(out))), mbOK|mbIconError)
			return
		}
		msg := strings.TrimSpace(string(out))
		if msg == "" {
			msg = "已升级到最新版本并重启服务！"
		}
		showMsg("在线升级结果", msg, mbOK|mbIconInformation)
	}()
}

func doUninstall() {
	if showMsg("确认卸载", "确定要停止并卸载 TimControl Windows 全权限服务吗？", mbYesNo|mbIconQuestion) != idYes {
		return
	}
	setBusy(true)
	setControlText(hStatusLbl, "正在停止并卸载 TimControl 服务...")

	go func() {
		defer func() {
			setBusy(false)
			refreshStatusLabel()
		}()
		targetExe := `C:\Program Files\TimControl\timcontrol-agent.exe`
		if _, err := os.Stat(targetExe); err == nil {
			_ = runHidden(targetExe, "uninstall")
		} else {
			_ = runHidden("net", "stop", "TimControlAgent")
			_ = runHidden("sc", "delete", "TimControlAgent")
		}
		_ = runHidden("netsh", "advfirewall", "firewall", "delete", "rule", "name=TimControl Agent LAN")
		_ = runHidden("netsh", "advfirewall", "firewall", "delete", "rule", "name=TimControl Agent Discovery")
		time.Sleep(1 * time.Second)
		_ = os.RemoveAll(`C:\Program Files\TimControl`)
		showMsg("卸载完成", "TimControl 服务与防火墙规则已卸载。\n配置文件保留在 C:\\ProgramData\\TimControl\\agent.json。", mbOK|mbIconInformation)
	}()
}

func wndProc(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
	switch msg {
	case wmCtlColorStatic:
		procSetBkMode.Call(wParam, transparent)
		return hWhiteBrush
	case wmCommand:
		id := wParam & 0xFFFF
		if !busy {
			switch id {
			case idBtnInstall:
				doInstall()
			case idBtnUpgrade:
				doUpgrade()
			case idBtnUninstall:
				doUninstall()
			}
		}
		return 0
	case wmDestroy:
		procPostQuitMessage.Call(0)
		return 0
	}
	ret, _, _ := procDefWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
	return ret
}

func main() {
	runtime.LockOSThread()
	_, _, _ = procSetProcessDPIAware.Call()

	// Automatically prompt UAC Administrator elevation when double-clicked!
	if !isAdmin() {
		if elevateSelf() {
			return
		}
		showMsg("需要管理员权限", "请右键本程序选择「以管理员身份运行」以安装 LocalSystem 系统服务。", mbOK|mbIconError)
		return
	}

	dpiScale = detectDPIScale()
	hInst, _, _ := procGetModuleHandleW.Call(0)
	hCursor, _, _ := procLoadCursorW.Call(0, idcArrow)
	hWhiteBrush, _, _ = procGetStockObject.Call(whiteBrush)

	fontNormalH := int32(-dip(16))
	fontBoldH := int32(-dip(22))
	hFontNormal, _, _ = procCreateFontW.Call(
		uintptr(uint32(fontNormalH)), 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 5, 0,
		uintptr(unsafe.Pointer(utf16Ptr("Segoe UI"))),
	)
	hFontBold, _, _ = procCreateFontW.Call(
		uintptr(uint32(fontBoldH)), 0, 0, 0, 700, 0, 0, 0, 1, 0, 0, 5, 0,
		uintptr(unsafe.Pointer(utf16Ptr("Segoe UI"))),
	)

	className := utf16Ptr("TimControlSetupWindow")
	wc := wndClassExW{
		CbSize:        uint32(unsafe.Sizeof(wndClassExW{})),
		LpfnWndProc:   syscall.NewCallback(wndProc),
		HInstance:     hInst,
		HCursor:       hCursor,
		HbrBackground: hWhiteBrush,
		LpszClassName: className,
	}
	procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))

	// Compute exact outer window frame from scaled client area so 4K titlebar never clips controls!
	winStyle := uint32(wsOverlapped | wsCaption | wsSysMenu | wsMinimizeBox | wsVisible)
	rc := winRect{Right: int32(dip(640)), Bottom: int32(dip(470))}
	procAdjustWindowRectEx.Call(uintptr(unsafe.Pointer(&rc)), uintptr(winStyle), 0, 0)
	winW := int(rc.Right - rc.Left)
	winH := int(rc.Bottom - rc.Top)

	screenW, _, _ := procGetSystemMetrics.Call(0)
	screenH, _, _ := procGetSystemMetrics.Call(1)
	posX := (int(screenW) - winW) / 2
	posY := (int(screenH) - winH) / 2

	title := fmt.Sprintf("TIM control Windows 被控端安装向导 v%s", config.Version)
	hMainWnd, _, _ = procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(className)),
		uintptr(unsafe.Pointer(utf16Ptr(title))),
		uintptr(winStyle),
		uintptr(posX), uintptr(posY), uintptr(winW), uintptr(winH),
		0, 0, hInst, 0,
	)

	// Load existing config if present to pre-fill fields
	cfg, _ := config.LoadOrCreateAgentConfig(config.DefaultAgentConfigPath())
	if cfg == nil {
		cfg = &config.AgentConfig{
			DeviceName:   sysinfo.Hostname(),
			Group:        "Home LAN",
			AccessSecret: config.RandomHex(6),
		}
	}

	createCtrl(hInst, "STATIC", "TIM control — Windows 全权限被控端", 0, 0, 28, 20, 584, 30, 0, hFontBold)
	hStatusLbl = createCtrl(hInst, "STATIC", "正在检测服务状态...", 0, 0, 28, 56, 584, 24, 0, hFontNormal)

	createCtrl(hInst, "STATIC", "设备名称（在 Mac 列表显示）：", 0, 0, 28, 96, 280, 22, 0, hFontNormal)
	hEditName = createCtrl(hInst, "EDIT", cfg.DeviceName, wsBorder|wsTabStop|esAutoHScroll, wsExClientEdge, 28, 122, 280, 32, 0, hFontNormal)

	createCtrl(hInst, "STATIC", "设备分组（如 Home LAN / Unraid VM）：", 0, 0, 332, 96, 280, 22, 0, hFontNormal)
	hEditGroup = createCtrl(hInst, "EDIT", cfg.Group, wsBorder|wsTabStop|esAutoHScroll, wsExClientEdge, 332, 122, 280, 32, 0, hFontNormal)

	createCtrl(hInst, "STATIC", "连接密码 / Access Secret（必填，Mac 连接本机时输入此密码）：", 0, 0, 28, 170, 584, 22, 0, hFontNormal)
	hEditSecret = createCtrl(hInst, "EDIT", cfg.AccessSecret, wsBorder|wsTabStop|esAutoHScroll, wsExClientEdge, 28, 196, 584, 32, 0, hFontNormal)

	createCtrl(hInst, "STATIC", "海外 VPS 中继地址（可选，仅在家局域网使用可留空）：", 0, 0, 28, 244, 584, 22, 0, hFontNormal)
	hEditRelayURL = createCtrl(hInst, "EDIT", cfg.RelayURL, wsBorder|wsTabStop|esAutoHScroll, wsExClientEdge, 28, 270, 584, 32, 0, hFontNormal)

	createCtrl(hInst, "STATIC", "VPS 中继密钥 / Relay Secret（可选）：", 0, 0, 28, 318, 584, 22, 0, hFontNormal)
	hEditRelaySec = createCtrl(hInst, "EDIT", cfg.RelaySecret, wsBorder|wsTabStop|esAutoHScroll, wsExClientEdge, 28, 344, 584, 32, 0, hFontNormal)

	hBtnInstall = createCtrl(hInst, "BUTTON", "一键安装 / 保存并启动", bsDefPushBtn|wsTabStop, 0, 28, 400, 240, 44, idBtnInstall, hFontNormal)
	hBtnUpgrade = createCtrl(hInst, "BUTTON", "在线一键升级", bsPushButton|wsTabStop, 0, 288, 400, 152, 44, idBtnUpgrade, hFontNormal)
	hBtnUninstall = createCtrl(hInst, "BUTTON", "一键卸载", bsPushButton|wsTabStop, 0, 460, 400, 152, 44, idBtnUninstall, hFontNormal)

	refreshStatusLabel()
	procShowWindow.Call(hMainWnd, swShow)
	procUpdateWindow.Call(hMainWnd)

	var m msgStruct
	for {
		r, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
		if int32(r) <= 0 {
			break
		}
		procTranslateMessage.Call(uintptr(unsafe.Pointer(&m)))
		procDispatchMessageW.Call(uintptr(unsafe.Pointer(&m)))
	}
}
