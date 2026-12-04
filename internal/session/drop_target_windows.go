//go:build windows

package session

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"io"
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

	procWTSGetActiveConsoleSessionIdDrop = kernel32Drop.NewProc("WTSGetActiveConsoleSessionId")
	procWTSQueryUserTokenDrop            = wtsapi32Drop.NewProc("WTSQueryUserToken")
	procCreateProcessAsUserDrop          = advapi32Drop.NewProc("CreateProcessAsUserW")
)

// resolveDropTarget inspects the interactive desktop window directly under physical screen pixel (px, py).
// If the user dropped onto an open Windows File Explorer window (including Windows 11 multi-tab Explorer),
// it returns that folder's real filesystem path and kind="folder".
// Otherwise (Desktop, non-Explorer app, or virtual folder like This PC), it returns activeDesktopDir() and kind="desktop".
func resolveDropTarget(px, py int) (string, string) {
	if folder := probeExplorerFolderAtPoint(px, py); folder != "" {
		if info, err := os.Stat(folder); err == nil && info.IsDir() {
			return folder, "folder"
		}
	}
	return activeDesktopDir(), "desktop"
}

func buildExplorerProbeScript(px, py int) string {
	return fmt.Sprintf(`
$ErrorActionPreference = 'SilentlyContinue'
$code = @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public class TcDropProbe {
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT pt);
    [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowExW(IntPtr hWndParent, IntPtr hWndChildAfter, string lpszClass, string lpszWindow);
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("6D5140C1-7436-11CE-8034-00AA006009FA")]
    public interface IServiceProvider {
        [PreserveSig] int QueryService(ref Guid guidService, ref Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object ppvObject);
    }
    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("00000114-0000-0000-C000-000000000046")]
    public interface IOleWindow {
        [PreserveSig] int GetWindow(out IntPtr phwnd);
        [PreserveSig] int ContextSensitiveHelp(bool fEnterMode);
    }

    public static string GetClass(IntPtr h) {
        var sb = new StringBuilder(256);
        GetClassNameW(h, sb, 256);
        return sb.ToString();
    }

    public static IntPtr FindActiveTab(IntPtr top, IntPtr hit) {
        IntPtr cur = hit;
        while (cur != IntPtr.Zero && cur != top) {
            if (GetClass(cur) == "ShellTabWindowClass") return cur;
            cur = GetParent(cur);
        }
        IntPtr child = IntPtr.Zero;
        while ((child = FindWindowExW(top, child, "ShellTabWindowClass", null)) != IntPtr.Zero) {
            if (IsWindowVisible(child)) return child;
        }
        return FindWindowExW(top, IntPtr.Zero, "ShellTabWindowClass", null);
    }

    public static IntPtr GetTabHwnd(object shellWin) {
        try {
            var sp = shellWin as IServiceProvider;
            if (sp == null) return IntPtr.Zero;
            Guid sid = new Guid("4C96BE40-915C-11CF-99D3-00AA004AE837");
            Guid iid = new Guid("000214E2-0000-0000-C000-000000000046");
            object sb;
            if (sp.QueryService(ref sid, ref iid, out sb) == 0 && sb != null) {
                var ow = sb as IOleWindow;
                IntPtr h;
                if (ow != null && ow.GetWindow(out h) == 0) return h;
            }
        } catch {}
        return IntPtr.Zero;
    }
}
"@
Add-Type -TypeDefinition $code
[TcDropProbe]::SetProcessDPIAware() | Out-Null
$pt = New-Object TcDropProbe+POINT
$pt.X = %d
$pt.Y = %d
$hit = [TcDropProbe]::WindowFromPoint($pt)
if ($hit -eq [IntPtr]::Zero) { exit 0 }
$top = [TcDropProbe]::GetAncestor($hit, 2)
if ($top -eq [IntPtr]::Zero) { $top = $hit }
$cls = [TcDropProbe]::GetClass($top)
if ($cls -ne 'CabinetWClass' -and $cls -ne 'ExploreWClass') { exit 0 }

$activeTab = [TcDropProbe]::FindActiveTab($top, $hit)
$shell = New-Object -ComObject Shell.Application
$matches = @()
foreach ($w in $shell.Windows()) {
    try {
        if ([int64]$w.HWND -eq [int64]$top) {
            $matches += $w
        }
    } catch {}
}
if ($matches.Count -eq 0) { exit 0 }

$chosen = $null
if ($matches.Count -eq 1) {
    $chosen = $matches[0]
} else {
    foreach ($w in $matches) {
        if ($activeTab -ne [IntPtr]::Zero -and ([int64][TcDropProbe]::GetTabHwnd($w) -eq [int64]$activeTab)) {
            $chosen = $w
            break
        }
    }
    if ($null -eq $chosen) { $chosen = $matches[0] }
}

$p = ''
try { $p = [string]$chosen.Document.Folder.Self.Path } catch {}
if ($p -and [System.IO.Directory]::Exists($p)) {
    [Console]::Out.Write([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($p)))
}
`, px, py)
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

func probeExplorerFolderAtPoint(px, py int) string {
	encoded := encodePSCommand(buildExplorerProbeScript(px, py))
	sysRoot := os.Getenv("SystemRoot")
	if sysRoot == "" {
		sysRoot = `C:\Windows`
	}
	psExe := filepath.Join(sysRoot, `System32\WindowsPowerShell\v1.0\powershell.exe`)
	cmdLine := fmt.Sprintf(`"%s" -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand %s`, psExe, encoded)

	// Path 1: When running as LocalSystem Windows Service, execute inside the active logged-on console
	// user's session & token on winsta0\default so both WindowFromPoint AND Shell.Application see Explorer!
	if out, ok := runAsActiveConsoleUser(cmdLine, 4*time.Second); ok {
		return decodeBase64UTF8Path(out)
	}

	// Path 2: Fallback when running interactively as a normal user (non-service dev/CLI run)
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, psExe, "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	return decodeBase64UTF8Path(out)
}

func decodeBase64UTF8Path(out []byte) string {
	s := strings.TrimSpace(string(out))
	if s == "" {
		return ""
	}
	// Take last whitespace-free token in case PowerShell emitted any blank lines
	if idx := strings.LastIndexAny(s, "\r\n"); idx >= 0 {
		s = strings.TrimSpace(s[idx+1:])
	}
	raw, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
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

	var sa windows.SecurityAttributes
	sa.Length = uint32(unsafe.Sizeof(sa))
	sa.InheritHandle = 1

	var readPipe, writePipe windows.Handle
	if err := windows.CreatePipe(&readPipe, &writePipe, &sa, 0); err != nil {
		return nil, false
	}
	// Ensure parent's read handle is NOT inherited by child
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
	const createNoWindow = 0x08000000
	ok, _, _ := procCreateProcessAsUserDrop.Call(
		uintptr(primaryToken),
		0,
		uintptr(unsafe.Pointer(cmdPtr)),
		0,
		0,
		1, // bInheritHandles = TRUE for stdout pipe
		createNoWindow,
		0,
		0,
		uintptr(unsafe.Pointer(&si)),
		uintptr(unsafe.Pointer(&pi)),
	)
	// Close parent's copy of writePipe immediately so ReadAll gets EOF when child exits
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
