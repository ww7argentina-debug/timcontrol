//go:build windows

package session

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	kernel32Drop = windows.NewLazySystemDLL("kernel32.dll")
	wtsapi32Drop = windows.NewLazySystemDLL("wtsapi32.dll")
	advapi32Drop = windows.NewLazySystemDLL("advapi32.dll")
	userenvDrop  = windows.NewLazySystemDLL("userenv.dll")

	procWTSGetActiveConsoleSessionIdDrop = kernel32Drop.NewProc("WTSGetActiveConsoleSessionId")
	procWTSQueryUserTokenDrop            = wtsapi32Drop.NewProc("WTSQueryUserToken")
	procCreateProcessAsUserDrop          = advapi32Drop.NewProc("CreateProcessAsUserW")
	procCreateEnvironmentBlockDrop       = userenvDrop.NewProc("CreateEnvironmentBlock")
	procDestroyEnvironmentBlockDrop      = userenvDrop.NewProc("DestroyEnvironmentBlock")
)

type explorerTabEntry struct {
	name string
	path string
}

// resolveDropTarget resolves the target filesystem folder when dropping files at physical pixel (px, py).
// winInfo comes from the DPI-aware Session 1 Desktop Worker (WindowFromPoint + GetAncestor in 0.05ms).
// If winInfo is a File Explorer window (CabinetWClass / ExploreWClass), we query the active logged-on
// user's Shell.Application COM windows WITHOUT Add-Type/csc.exe (~180ms, zero temp compilation!)
// and match the exact active tab (Windows 11 multi-tab safe).
func resolveDropTarget(px, py int, winInfo WindowAtPointInfo) (string, string) {
	if winInfo.TopHWND != 0 && (winInfo.ClassName == "CabinetWClass" || winInfo.ClassName == "ExploreWClass") {
		tabs := queryExplorerTabsForHWND(winInfo.TopHWND)
		if chosen := pickActiveExplorerTab(tabs, winInfo.ActiveTabTitle, winInfo.Title); chosen != "" {
			if info, err := os.Stat(chosen); err == nil && info.IsDir() {
				log.Printf("[drop_target] matched open Explorer folder at (%d,%d) hwnd=%d -> %s", px, py, winInfo.TopHWND, chosen)
				return chosen, "folder"
			}
		}
	}
	desk := activeDesktopDir()
	log.Printf("[drop_target] fallback to desktop at (%d,%d) cls=%q hwnd=%d -> %s", px, py, winInfo.ClassName, winInfo.TopHWND, desk)
	return desk, "desktop"
}

func pickActiveExplorerTab(tabs []explorerTabEntry, activeTabTitle, windowTitle string) string {
	if len(tabs) == 0 {
		return ""
	}
	if len(tabs) == 1 {
		return tabs[0].path
	}
	// Windows 11 tabbed Explorer: match active ShellTabWindowClass title first
	if activeTabTitle != "" {
		for _, t := range tabs {
			if strings.EqualFold(t.name, activeTabTitle) || strings.HasPrefix(activeTabTitle, t.name) {
				return t.path
			}
		}
	}
	// Next match CabinetWClass title prefix (e.g. "h3-file - 文件资源管理器" or "h3-file - File Explorer")
	if windowTitle != "" {
		for _, t := range tabs {
			if t.name != "" && (strings.EqualFold(windowTitle, t.name) ||
				strings.HasPrefix(windowTitle, t.name+" - ") ||
				strings.HasPrefix(windowTitle, t.name+" ")) {
				return t.path
			}
		}
	}
	return tabs[0].path
}

// buildZeroCompileExplorerScript uses pure PowerShell COM (NO Add-Type, NO csc.exe, NO temp files!)
// so it succeeds reliably under standard logged-on user tokens in ~180ms.
func buildZeroCompileExplorerScript(topHWND uint64) string {
	return fmt.Sprintf(`
$ErrorActionPreference = 'SilentlyContinue'
$s = New-Object -ComObject Shell.Application
$lines = @()
foreach ($w in $s.Windows()) {
  try {
    if ([int64]$w.HWND -eq %d) {
      $p = [string]$w.Document.Folder.Self.Path
      $n = [string]$w.LocationName
      if ($p -and [System.IO.Directory]::Exists($p)) {
        $lines += ($n + "`+"`t"+`" + $p)
      }
    }
  } catch {}
}
if ($lines.Count -gt 0) {
  $joined = $lines -join "`+"`n"+`"
  [Console]::Out.Write([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($joined)))
}
`, topHWND)
}

func encodePSCommand(script string) string {
	u16 := utf16.Encode([]rune(script))
	raw := make([]byte, len(u16)*2)
	for i, v := range u16 {
		raw[2*i] = byte(v)
		raw[2*i+1] = byte(v >> 8)
	}
	return base64.StdEncoding.EncodeToString(raw)
}

func queryExplorerTabsForHWND(topHWND uint64) []explorerTabEntry {
	encoded := encodePSCommand(buildZeroCompileExplorerScript(topHWND))
	sysRoot := os.Getenv("SystemRoot")
	if sysRoot == "" {
		sysRoot = `C:\Windows`
	}
	psExe := filepath.Join(sysRoot, `System32\WindowsPowerShell\v1.0\powershell.exe`)
	cmdLine := fmt.Sprintf(`"%s" -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand %s`, psExe, encoded)

	// Path 1: Running as LocalSystem Windows Service -> launch inside active console user's real session & env!
	if out, ok := runAsActiveConsoleUser(cmdLine, 3500*time.Millisecond); ok {
		return parseExplorerTabOutput(out)
	}

	// Path 2: Running interactively as logged-on user
	ctx, cancel := context.WithTimeout(context.Background(), 3500*time.Millisecond)
	defer cancel()
	cmd := exec.CommandContext(ctx, psExe, "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.Output()
	if err != nil {
		return nil
	}
	return parseExplorerTabOutput(out)
}

func parseExplorerTabOutput(out []byte) []explorerTabEntry {
	s := strings.TrimSpace(string(out))
	if s == "" {
		return nil
	}
	if idx := strings.LastIndexAny(s, "\r\n"); idx >= 0 {
		s = strings.TrimSpace(s[idx+1:])
	}
	raw, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		return nil
	}
	var tabs []explorerTabEntry
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, "\t", 2)
		if len(parts) == 2 && parts[1] != "" {
			tabs = append(tabs, explorerTabEntry{name: parts[0], path: parts[1]})
		}
	}
	return tabs
}

func runAsActiveConsoleUser(cmdLine string, timeout time.Duration) ([]byte, bool) {
	sessRaw, _, _ := procWTSGetActiveConsoleSessionIdDrop.Call()
	sessID := uint32(sessRaw)
	if sessID == 0xFFFFFFFF || procWTSQueryUserTokenDrop.Find() != nil {
		return nil, false
	}

	var userToken windows.Token
	r, _, _ := procWTSQueryUserTokenDrop.Call(uintptr(sessID), uintptr(unsafe.Pointer(&userToken)))
	if r == 0 || userToken == 0 {
		return nil, false
	}
	defer userToken.Close()

	var primaryToken windows.Token
	if err := windows.DuplicateTokenEx(
		userToken,
		windows.MAXIMUM_ALLOWED,
		nil,
		windows.SecurityIdentification,
		windows.TokenPrimary,
		&primaryToken,
	); err != nil {
		return nil, false
	}
	defer primaryToken.Close()

	// Load the real logged-on user's environment block (USERPROFILE, APPDATA, TEMP) so COM & PowerShell work cleanly!
	var envBlock uintptr
	var creationFlags uintptr = 0x08000000 // CREATE_NO_WINDOW
	if procCreateEnvironmentBlockDrop.Find() == nil {
		okEnv, _, _ := procCreateEnvironmentBlockDrop.Call(uintptr(unsafe.Pointer(&envBlock)), uintptr(primaryToken), 0)
		if okEnv != 0 && envBlock != 0 {
			defer procDestroyEnvironmentBlockDrop.Call(envBlock)
			creationFlags |= 0x00000400 // CREATE_UNICODE_ENVIRONMENT
		}
	}

	var sa windows.SecurityAttributes
	sa.Length = uint32(unsafe.Sizeof(sa))
	sa.InheritHandle = 1

	var readPipe, writePipe windows.Handle
	if err := windows.CreatePipe(&readPipe, &writePipe, &sa, 0); err != nil {
		return nil, false
	}
	_ = windows.SetHandleInformation(readPipe, windows.HANDLE_FLAG_INHERIT, 0)

	cmdPtr, err := windows.UTF16PtrFromString(cmdLine)
	if err != nil {
		_ = windows.CloseHandle(readPipe)
		_ = windows.CloseHandle(writePipe)
		return nil, false
	}
	deskPtr, _ := windows.UTF16PtrFromString(`winsta0\default`)

	var si windows.StartupInfo
	si.Cb = uint32(unsafe.Sizeof(si))
	si.Desktop = deskPtr
	si.Flags = windows.STARTF_USESTDHANDLES
	si.StdOutput = writePipe
	si.StdErr = 0
	si.StdInput = 0

	var pi windows.ProcessInformation
	ok, _, _ := procCreateProcessAsUserDrop.Call(
		uintptr(primaryToken),
		0,
		uintptr(unsafe.Pointer(cmdPtr)),
		0,
		0,
		1, // bInheritHandles = TRUE for stdout pipe
		creationFlags,
		envBlock,
		0,
		uintptr(unsafe.Pointer(&si)),
		uintptr(unsafe.Pointer(&pi)),
	)
	_ = windows.CloseHandle(writePipe)
	if ok == 0 {
		_ = windows.CloseHandle(readPipe)
		return nil, false
	}
	_ = windows.CloseHandle(pi.Thread)
	defer windows.CloseHandle(pi.Process)

	readFile := os.NewFile(uintptr(readPipe), "drop-probe-stdout")
	defer readFile.Close()

	var buf bytes.Buffer
	doneCh := make(chan struct{})
	go func() {
		_, _ = io.Copy(&buf, io.LimitReader(readFile, 64*1024))
		close(doneCh)
	}()

	select {
	case <-doneCh:
		_, _ = windows.WaitForSingleObject(pi.Process, 500)
		return buf.Bytes(), true
	case <-time.After(timeout):
		_ = windows.TerminateProcess(pi.Process, 1)
		return nil, true
	}
}
