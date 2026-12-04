//go:build windows

package input

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

var (
	kernel32Act = windows.NewLazySystemDLL("kernel32.dll")
	wtsapi32Act = windows.NewLazySystemDLL("wtsapi32.dll")
	advapi32Act = windows.NewLazySystemDLL("advapi32.dll")

	procWTSGetActiveConsoleSessionIdAct = kernel32Act.NewProc("WTSGetActiveConsoleSessionId")
	procWTSQueryUserTokenAct            = wtsapi32Act.NewProc("WTSQueryUserToken")
	procCreateProcessAsUserAct          = advapi32Act.NewProc("CreateProcessAsUserW")
)

// SendCtrlAltDel triggers genuine Windows Secure Attention Sequence (Ctrl+Alt+Del).
// Must be called from the LocalSystem Windows Service (Session 0) with SoftwareSASGeneration enabled.
func SendCtrlAltDel() error {
	// Ensure SoftwareSASGeneration=3 is still enabled (Windows Updates occasionally reset Group Policy keys)
	if k, _, err := registry.CreateKey(
		registry.LOCAL_MACHINE,
		`SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System`,
		registry.SET_VALUE,
	); err == nil {
		_ = k.SetDWordValue("SoftwareSASGeneration", 3)
		_ = k.Close()
	}

	if err := procSendSAS.Find(); err != nil {
		return fmt.Errorf("sas.dll SendSAS unavailable: %w", err)
	}
	// AsUser=FALSE (0) tells Windows the caller is a LocalSystem service
	_, _, _ = procSendSAS.Call(0)
	return nil
}

// LockActiveWorkStation locks the currently logged-on interactive console user's desktop.
// Calling LockWorkStation() directly as LocalSystem fails on Windows 10/11, so when running as a
// service we launch `rundll32.exe user32.dll,LockWorkStation` impersonating the active console user's token!
func LockActiveWorkStation() error {
	sessRaw, _, _ := procWTSGetActiveConsoleSessionIdAct.Call()
	sessID := uint32(sessRaw)
	if sessID != 0xFFFFFFFF && procWTSQueryUserTokenAct.Find() == nil {
		var userToken windows.Token
		r, _, _ := procWTSQueryUserTokenAct.Call(uintptr(sessID), uintptr(unsafe.Pointer(&userToken)))
		if r != 0 && userToken != 0 {
			defer userToken.Close()
			var primaryToken windows.Token
			err := windows.DuplicateTokenEx(
				userToken,
				windows.MAXIMUM_ALLOWED,
				nil,
				windows.SecurityIdentification,
				windows.TokenPrimary,
				&primaryToken,
			)
			if err == nil {
				defer primaryToken.Close()
				sysRoot := os.Getenv("SystemRoot")
				if sysRoot == "" {
					sysRoot = `C:\Windows`
				}
				rundll := filepath.Join(sysRoot, "System32", "rundll32.exe")
				cmdLine, _ := windows.UTF16PtrFromString(fmt.Sprintf(`"%s" user32.dll,LockWorkStation`, rundll))
				deskPtr, _ := windows.UTF16PtrFromString(`winsta0\default`)
				var si windows.StartupInfo
				si.Cb = uint32(unsafe.Sizeof(si))
				si.Desktop = deskPtr
				var pi windows.ProcessInformation
				const createNoWindow = 0x08000000
				ok, _, callErr := procCreateProcessAsUserAct.Call(
					uintptr(primaryToken),
					0,
					uintptr(unsafe.Pointer(cmdLine)),
					0,
					0,
					0,
					createNoWindow,
					0,
					0,
					uintptr(unsafe.Pointer(&si)),
					uintptr(unsafe.Pointer(&pi)),
				)
				if ok != 0 {
					_ = windows.CloseHandle(pi.Thread)
					_ = windows.CloseHandle(pi.Process)
					return nil
				}
				log.Printf("[input] CreateProcessAsUser LockWorkStation failed: %v", callErr)
			}
		}
	}

	// Fallback for non-service interactive user runs
	r, _, callErr := procLockWorkStation.Call()
	if r == 0 {
		return fmt.Errorf("LockWorkStation failed: %v", callErr)
	}
	return nil
}
