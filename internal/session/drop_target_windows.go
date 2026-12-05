//go:build windows

package session

import (
	"context"
	"encoding/base64"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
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
	procGetUserProfileDirectoryDrop      = userenvDrop.NewProc("GetUserProfileDirectoryW")
)

type explorerTabEntry struct {
	hwnd uint64
	name string
	path string
}

// resolveDropTarget resolves the target filesystem folder when dropping files at physical pixel (px, py).
// winInfo comes from the DPI-aware Session 1 Desktop Worker (Z-order + WindowFromPoint in <0.5ms).
// If winInfo is a File Explorer window (CabinetWClass / ExploreWClass), we query the active logged-on
// user's Shell.Application COM windows WITHOUT Add-Type/csc.exe and WITHOUT cross-session pipe inheritance,
// writing results to a temp file in the user's own %LOCALAPPDATA%\Temp (~180ms), and match the exact active tab.
func resolveDropTarget(px, py int, winInfo WindowAtPointInfo) (string, string) {
	if winInfo.TopHWND != 0 && (winInfo.ClassName == "CabinetWClass" || winInfo.ClassName == "ExploreWClass") {
		allTabs := queryAllExplorerTabs()
		var matching []explorerTabEntry
		for _, t := range allTabs {
			if t.hwnd == winInfo.TopHWND {
				matching = append(matching, t)
			}
		}
		if chosen := pickActiveExplorerTab(matching, winInfo.ActiveTabTitle, winInfo.Title); chosen != "" {
			if info, err := os.Stat(chosen); err == nil && info.IsDir() {
				log.Printf("[drop_target] matched open Explorer folder at (%d,%d) hwnd=%d tab=%q -> %s",
					px, py, winInfo.TopHWND, winInfo.ActiveTabTitle, chosen)
				return chosen, "folder"
			}
		}
		// Secondary match by ActiveTabTitle / WindowTitle across all open Explorer tabs in case HWND differed
		if chosen := pickActiveExplorerTabByTitle(allTabs, winInfo.ActiveTabTitle, winInfo.Title); chosen != "" {
			if info, err := os.Stat(chosen); err == nil && info.IsDir() {
				log.Printf("[drop_target] matched open Explorer folder by title at (%d,%d) title=%q -> %s",
					px, py, winInfo.Title, chosen)
				return chosen, "folder"
			}
		}
		log.Printf("[drop_target] Explorer hwnd=%d title=%q tab=%q had %d COM tabs (matching=%d), falling back to desktop",
			winInfo.TopHWND, winInfo.Title, winInfo.ActiveTabTitle, len(allTabs), len(matching))
	}
	desk := activeDesktopDir()
	log.Printf("[drop_target] fallback to desktop at (%d,%d) cls=%q hwnd=%d title=%q -> %s",
		px, py, winInfo.ClassName, winInfo.TopHWND, winInfo.Title, desk)
	return desk, "desktop"
}

func pickActiveExplorerTab(tabs []explorerTabEntry, activeTabTitle, windowTitle string) string {
	if len(tabs) == 0 {
		return ""
	}
	if len(tabs) == 1 {
		return tabs[0].path
	}
	if chosen := pickActiveExplorerTabByTitle(tabs, activeTabTitle, windowTitle); chosen != "" {
		return chosen
	}
	return tabs[0].path
}

func pickActiveExplorerTabByTitle(tabs []explorerTabEntry, activeTabTitle, windowTitle string) string {
	if len(tabs) == 0 {
		return ""
	}
	// 1. Windows 11 tabbed Explorer: match active ShellTabWindowClass title first
	if activeTabTitle != "" {
		for _, t := range tabs {
			if t.name != "" && (strings.EqualFold(t.name, activeTabTitle) ||
				strings.HasPrefix(activeTabTitle, t.name+" - ") ||
				strings.HasPrefix(activeTabTitle, t.name)) {
				return t.path
			}
		}
		for _, t := range tabs {
			base := filepath.Base(t.path)
			if base != "" && (strings.EqualFold(base, activeTabTitle) || strings.HasPrefix(activeTabTitle, base)) {
				return t.path
			}
		}
	}
	// 2. Match CabinetWClass title prefix (e.g. "h3-file - 文件资源管理器" or "h3-file - File Explorer")
	if windowTitle != "" {
		for _, t := range tabs {
			if t.name != "" && (strings.EqualFold(windowTitle, t.name) ||
				strings.HasPrefix(windowTitle, t.name+" - ") ||
				strings.HasPrefix(windowTitle, t.name+" ")) {
				return t.path
			}
		}
		for _, t := range tabs {
			base := filepath.Base(t.path)
			if base != "" && (strings.EqualFold(windowTitle, base) ||
				strings.HasPrefix(windowTitle, base+" - ") ||
				strings.HasPrefix(windowTitle, base+" ")) {
				return t.path
			}
		}
	}
	return ""
}

// buildExplorerDumpScript uses pure PowerShell COM (NO Add-Type, NO csc.exe!)
// and writes UTF-8 lines directly to outFile so Session 0 -> Session 1 CreateProcessAsUserW
// never depends on fragile cross-session anonymous pipe handle inheritance.
func buildExplorerDumpScript(outFile string) string {
	escapedOut := strings.ReplaceAll(outFile, "'", "''")
	return fmt.Sprintf(`
$ErrorActionPreference = 'SilentlyContinue'
$s = New-Object -ComObject Shell.Application
$lines = @()
foreach ($w in $s.Windows()) {
  try {
    $h = [int64]$w.HWND
    $p = [string]$w.Document.Folder.Self.Path
    $n = [string]$w.LocationName
    if ($h -ne 0 -and $p -and [System.IO.Directory]::Exists($p)) {
      $lines += ([string]$h + "`+"`t"+`" + $n + "`+"`t"+`" + $p)
    }
  } catch {}
}
[System.IO.File]::WriteAllText('%s', ($lines -join "`+"`n"+`"), [System.Text.Encoding]::UTF8)
`, escapedOut)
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

func queryAllExplorerTabs() []explorerTabEntry {
	sysRoot := os.Getenv("SystemRoot")
	if sysRoot == "" {
		sysRoot = `C:\Windows`
	}
	psExe := filepath.Join(sysRoot, `System32\WindowsPowerShell\v1.0\powershell.exe`)

	// Path 1: Running as LocalSystem Windows Service -> launch inside active console user's real Session 1 & env,
	// exchanging output via a temp file inside that user's own %LOCALAPPDATA%\Temp (ZERO pipe inheritance!).
	if out, ok := runExplorerQueryAsActiveConsoleUser(psExe, 4000*time.Millisecond); ok {
		return parseExplorerTabLines(out)
	}

	// Path 2: Running interactively as logged-on user
	tmpFile := filepath.Join(os.TempDir(), fmt.Sprintf("tc-drop-probe-%d.txt", time.Now().UnixNano()))
	defer os.Remove(tmpFile)

	encoded := encodePSCommand(buildExplorerDumpScript(tmpFile))
	ctx, cancel := context.WithTimeout(context.Background(), 4000*time.Millisecond)
	defer cancel()
	cmd := exec.CommandContext(ctx, psExe, "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	_ = cmd.Run()
	data, err := os.ReadFile(tmpFile)
	if err != nil {
		return nil
	}
	return parseExplorerTabLines(data)
}

func parseExplorerTabLines(raw []byte) []explorerTabEntry {
	// Strip UTF-8 BOM if present
	s := strings.TrimPrefix(string(raw), "\xef\xbb\xbf")
	var tabs []explorerTabEntry
	for _, line := range strings.Split(s, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, "\t", 3)
		if len(parts) == 3 && parts[2] != "" {
			hwnd, err := strconv.ParseUint(strings.TrimSpace(parts[0]), 10, 64)
			if err == nil && hwnd != 0 {
				tabs = append(tabs, explorerTabEntry{
					hwnd: hwnd,
					name: parts[1],
					path: parts[2],
				})
			}
		}
	}
	return tabs
}

func getUserProfileDir(token windows.Token) string {
	if procGetUserProfileDirectoryDrop.Find() != nil {
		return ""
	}
	var size uint32 = 512
	buf := make([]uint16, size)
	r, _, _ := procGetUserProfileDirectoryDrop.Call(uintptr(token), uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size)))
	if r == 0 {
		return ""
	}
	return syscall.UTF16ToString(buf)
}

func runExplorerQueryAsActiveConsoleUser(psExe string, timeout time.Duration) ([]byte, bool) {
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

	// Pick a temp file path writable by BOTH LocalSystem and the logged-on user
	userTempDir := ""
	if prof := getUserProfileDir(primaryToken); prof != "" {
		cand := filepath.Join(prof, "AppData", "Local", "Temp")
		if info, err := os.Stat(cand); err == nil && info.IsDir() {
			userTempDir = cand
		}
	}
	if userTempDir == "" {
		userTempDir = `C:\Users\Public`
	}
	outFile := filepath.Join(userTempDir, fmt.Sprintf("tc-drop-probe-%d.txt", time.Now().UnixNano()))
	defer os.Remove(outFile)

	encoded := encodePSCommand(buildExplorerDumpScript(outFile))
	cmdLine := fmt.Sprintf(`"%s" -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand %s`, psExe, encoded)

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

	cmdPtr, err := windows.UTF16PtrFromString(cmdLine)
	if err != nil {
		return nil, false
	}
	deskPtr, _ := windows.UTF16PtrFromString(`winsta0\default`)

	var si windows.StartupInfo
	si.Cb = uint32(unsafe.Sizeof(si))
	si.Desktop = deskPtr

	var pi windows.ProcessInformation
	ok, _, lastErr := procCreateProcessAsUserDrop.Call(
		uintptr(primaryToken),
		0,
		uintptr(unsafe.Pointer(cmdPtr)),
		0,
		0,
		0, // bInheritHandles = FALSE (100% reliable across Session 0 -> Session 1!)
		creationFlags,
		envBlock,
		0,
		uintptr(unsafe.Pointer(&si)),
		uintptr(unsafe.Pointer(&pi)),
	)
	if ok == 0 {
		log.Printf("[drop_target] CreateProcessAsUserW failed: %v", lastErr)
		return nil, false
	}
	_ = windows.CloseHandle(pi.Thread)
	defer windows.CloseHandle(pi.Process)

	waitRes, _ := windows.WaitForSingleObject(pi.Process, uint32(timeout.Milliseconds()))
	if waitRes != windows.WAIT_OBJECT_0 {
		_ = windows.TerminateProcess(pi.Process, 1)
		log.Printf("[drop_target] explorer COM query timed out after %v", timeout)
		return nil, true
	}

	data, err := os.ReadFile(outFile)
	if err != nil {
		log.Printf("[drop_target] failed reading probe file %s: %v", outFile, err)
		return nil, true
	}
	return data, true
}
