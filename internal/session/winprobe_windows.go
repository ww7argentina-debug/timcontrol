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
	dwmapiProbe           = windows.NewLazySystemDLL("dwmapi.dll")
	procWindowFromPoint   = user32Probe.NewProc("WindowFromPoint")
	procGetAncestor       = user32Probe.NewProc("GetAncestor")
	procGetParent         = user32Probe.NewProc("GetParent")
	procGetClassNameW     = user32Probe.NewProc("GetClassNameW")
	procGetWindowTextW    = user32Probe.NewProc("GetWindowTextW")
	procFindWindowExW     = user32Probe.NewProc("FindWindowExW")
	procIsWindowVisible   = user32Probe.NewProc("IsWindowVisible")
	procIsIconic          = user32Probe.NewProc("IsIconic")
	procGetTopWindow      = user32Probe.NewProc("GetTopWindow")
	procGetWindow         = user32Probe.NewProc("GetWindow")
	procGetWindowRect     = user32Probe.NewProc("GetWindowRect")
	procGetWindowLongPtrW = user32Probe.NewProc("GetWindowLongPtrW")
	procOpenInputDeskPrb  = user32Probe.NewProc("OpenInputDesktop")
	procSetThreadDeskPrb  = user32Probe.NewProc("SetThreadDesktop")
	procCloseDeskPrb      = user32Probe.NewProc("CloseDesktop")
	procDwmGetWindowAttr  = dwmapiProbe.NewProc("DwmGetWindowAttribute")
)

const (
	gaRoot                  = 2
	gwHwndNext              = 2
	gwlExStyle              = ^uintptr(19) // -20
	wsExTransparent         = 0x00000020
	wsExToolWindow          = 0x00000080
	dwmwaExtendedFrameBound = 9
	dwmwaCloaked            = 14
)

type winRect struct {
	Left, Top, Right, Bottom int32
}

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

func isWindowCloaked(hwnd uintptr) bool {
	if procDwmGetWindowAttr.Find() != nil {
		return false
	}
	var cloaked uint32
	r, _, _ := procDwmGetWindowAttr.Call(hwnd, dwmwaCloaked, uintptr(unsafe.Pointer(&cloaked)), unsafe.Sizeof(cloaked))
	return r == 0 && cloaked != 0
}

func getVisualWindowRect(hwnd uintptr) (winRect, bool) {
	var rc winRect
	if procDwmGetWindowAttr.Find() == nil {
		r, _, _ := procDwmGetWindowAttr.Call(hwnd, dwmwaExtendedFrameBound, uintptr(unsafe.Pointer(&rc)), unsafe.Sizeof(rc))
		if r == 0 && rc.Right > rc.Left && rc.Bottom > rc.Top {
			return rc, true
		}
	}
	ok, _, _ := procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&rc)))
	return rc, ok != 0 && rc.Right > rc.Left && rc.Bottom > rc.Top
}

func extractExplorerTabTitle(top, hit uintptr) string {
	if hit != 0 {
		cur := hit
		for cur != 0 && cur != top {
			if getWinClassName(cur) == "ShellTabWindowClass" {
				if t := getWinText(cur); t != "" {
					return t
				}
				break
			}
			cur, _, _ = procGetParent.Call(cur)
		}
	}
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
			if t := getWinText(child); t != "" {
				return t
			}
		}
	}
	return ""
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
	// 1. Walk true top-to-bottom visual Z-order skipping cloaked UWP apps, minimized windows,
	//    transparent click-through overlays, and invisible tool windows (most reliable on Windows 11 24H2!).
	px32, py32 := int32(px), int32(py)
	hwnd, _, _ := procGetTopWindow.Call(0)
	for steps := 0; hwnd != 0 && steps < 512; steps++ {
		vis, _, _ := procIsWindowVisible.Call(hwnd)
		iconic, _, _ := procIsIconic.Call(hwnd)
		if vis != 0 && iconic == 0 && !isWindowCloaked(hwnd) {
			exStyle, _, _ := procGetWindowLongPtrW.Call(hwnd, gwlExStyle)
			if (exStyle & wsExTransparent) == 0 {
				cls := getWinClassName(hwnd)
				// Skip transparent shell / desktop host / tooltip helper windows until we check real windows
				if cls != "" && cls != "Progman" && cls != "WorkerW" && cls != "Shell_TrayWnd" &&
					cls != "Windows.UI.Core.CoreWindow" && (exStyle&wsExToolWindow) == 0 {
					if rc, ok := getVisualWindowRect(hwnd); ok {
						if px32 >= rc.Left && px32 < rc.Right && py32 >= rc.Top && py32 < rc.Bottom {
							title := getWinText(hwnd)
							var tabTitle string
							if cls == "CabinetWClass" || cls == "ExploreWClass" {
								tabTitle = extractExplorerTabTitle(hwnd, 0)
							}
							return WindowAtPointInfo{
								TopHWND:        uint64(hwnd),
								ClassName:      cls,
								Title:          title,
								ActiveTabTitle: tabTitle,
							}
						}
					}
				}
			}
		}
		hwnd, _, _ = procGetWindow.Call(hwnd, gwHwndNext)
	}

	// 2. Fallback to WindowFromPoint (packed POINT on x64)
	packedPt := uintptr(uint32(px32)) | (uintptr(uint32(py32)) << 32)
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
	var tabTitle string
	if cls == "CabinetWClass" || cls == "ExploreWClass" {
		tabTitle = extractExplorerTabTitle(top, hit)
	}
	return WindowAtPointInfo{
		TopHWND:        uint64(top),
		ClassName:      cls,
		Title:          title,
		ActiveTabTitle: tabTitle,
	}
}
