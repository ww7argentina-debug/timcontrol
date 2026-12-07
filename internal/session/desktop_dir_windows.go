//go:build windows

package session

import (
	"os"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	kernel32WTS = windows.NewLazySystemDLL("kernel32.dll")
	wtsapi32DLL = windows.NewLazySystemDLL("wtsapi32.dll")
	userenvDLL  = windows.NewLazySystemDLL("userenv.dll")

	procWTSGetActiveConsoleSessionId = kernel32WTS.NewProc("WTSGetActiveConsoleSessionId")
	procWTSQueryUserToken            = wtsapi32DLL.NewProc("WTSQueryUserToken")
	procGetUserProfileDirectoryW     = userenvDLL.NewProc("GetUserProfileDirectoryW")
)

// activeDesktopDir returns the logged-in interactive user's real Desktop directory
// (e.g. C:\Users\t\Desktop) even when WangControlAgent runs as LocalSystem in Session 0.
func activeDesktopDir() string {
	// 1. Query the active console session user's profile directory (works from LocalSystem!)
	if sessRaw, _, _ := procWTSGetActiveConsoleSessionId.Call(); sessRaw != 0xFFFFFFFF {
		var tok windows.Handle
		if r, _, _ := procWTSQueryUserToken.Call(sessRaw, uintptr(unsafe.Pointer(&tok))); r != 0 && tok != 0 {
			defer windows.CloseHandle(tok)
			var size uint32 = 512
			buf := make([]uint16, size)
			if r2, _, _ := procGetUserProfileDirectoryW.Call(uintptr(tok), uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size))); r2 != 0 {
				profDir := windows.UTF16ToString(buf)
				if profDir != "" {
					desk := filepath.Join(profDir, "Desktop")
					if info, err := os.Stat(desk); err == nil && info.IsDir() {
						return desk
					}
					// Support OneDrive redirected Desktop if present
					odDesk := filepath.Join(profDir, "OneDrive", "Desktop")
					if info, err := os.Stat(odDesk); err == nil && info.IsDir() {
						return odDesk
					}
					return desk
				}
			}
		}
	}

	// 2. Fallback to current process home directory (interactive non-service runs)
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		desk := filepath.Join(home, "Desktop")
		if info, err := os.Stat(desk); err == nil && info.IsDir() {
			return desk
		}
	}

	// 3. Final fallback: Public Desktop
	return `C:\Users\Public\Desktop`
}
