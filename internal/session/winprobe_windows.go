//go:build windows

package session

import (
	"runtime"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	user32Probe           = windows.NewLazySystemDLL("user32.dll")
	procWindowFromPoint   = user32Probe.NewProc("WindowFromPoint")
	procGetAncestor       = user32Probe.NewProc("GetAncestor")
	procGetParent         = user32Probe.NewProc("GetParent")
	procGetClassNameW     = user32Probe.NewProc("GetClassNameW")
	procGetWindowTextW    = user32Probe.NewProc("GetWindowTextW")
	procFindWindowExW     = user32Probe.NewProc("FindWindowExW")
	procIsWindowVisible   = user32Probe.NewProc("IsWindowVisible")
	procOpenInputDeskPrb  = user32Probe.NewProc("OpenInputDesktop")
	procSetThreadDeskPrb  = user32Probe.NewProc("SetThreadDesktop")
	procCloseDeskPrb      = user32Probe.NewProc("CloseDesktop")
)

const gaRoot = 2

func getWinClassName(hwnd uintptr) string {
	var buf [256]uint16
	n, _, _ := procGetClassNameW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n == 0 {
		return ""
	}
	return syscall.UTF16ToString(buf[:n])
}

func getWinText(hwnd uintptr) string {
	var buf [512]uint16
	n, _, _ := procGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n == 0 {
		return ""
	}
	return syscall.UTF16ToString(buf[:n])
}

// InspectWindowAtPoint inspects the interactive desktop window directly under physical screen pixel (px, py).
// Must be called from a DPI-aware process running inside the active interactive desktop session (e.g. Session 1 worker).
func InspectWindowAtPoint(px, py int) (WindowAtPointInfo, error) {
	ch := make(chan WindowAtPointInfo, 1)
	go func() {
		// Lock OS thread without unlocking so Go discards it after SetThreadDesktop mutation.
		runtime.LockOSThread()
		if hDesk, _, _ := procOpenInputDeskPrb.Call(0, 0, 0x0001|0x0080|0x0100); hDesk != 0 {
			_, _, _ = procSetThreadDeskPrb.Call(hDesk)
			defer procCloseDeskPrb.Call(hDesk)
		}
		ch <- inspectWindowAtPointOnCurrentDesktop(px, py)
	}()
	return <-ch, nil
}

func inspectWindowAtPointOnCurrentDesktop(px, py int) WindowAtPointInfo {
	// On x64 Windows, POINT (2 x int32) is passed by value packed into a single 64-bit register:
	// low 32 bits = X, high 32 bits = Y!
	packedPt := uintptr(uint32(int32(px))) | (uintptr(uint32(int32(py))) << 32)
	hit, _, _ := procWindowFromPoint.Call(packedPt)
	if hit == 0 {
		return WindowAtPointInfo{}
	}

	top, _, _ := procGetAncestor.Call(hit, gaRoot)
	if top == 0 {
		top = hit
	}
	cls := getWinClassName(top)
	title := getWinText(top)

	// If inside Windows 11 tabbed Explorer, locate the active ShellTabWindowClass child title too
	var tabTitle string
	if cls == "CabinetWClass" || cls == "ExploreWClass" {
		cur := hit
		for cur != 0 && cur != top {
			if getWinClassName(cur) == "ShellTabWindowClass" {
				tabTitle = getWinText(cur)
				break
			}
			cur, _, _ = procGetParent.Call(cur)
		}
		if tabTitle == "" {
			tabClsPtr, _ := windows.UTF16PtrFromString("ShellTabWindowClass")
			var child uintptr
			for {
				next, _, _ := procFindWindowExW.Call(top, child, uintptr(unsafe.Pointer(tabClsPtr)), 0)
				if next == 0 {
					break
				}
				child = next
				vis, _, _ := procIsWindowVisible.Call(child)
				if vis != 0 {
					tabTitle = getWinText(child)
					break
				}
			}
		}
	}

	return WindowAtPointInfo{
		TopHWND:        uint64(top),
		ClassName:      cls,
		Title:          title,
		ActiveTabTitle: tabTitle,
	}
}
