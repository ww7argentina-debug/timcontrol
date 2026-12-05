//go:build windows

package session

import (
	"fmt"
	"runtime"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	user32DPI                       = windows.NewLazySystemDLL("user32.dll")
	kernel32DPI                     = windows.NewLazySystemDLL("kernel32.dll")
	wtsapi32DPI                     = windows.NewLazySystemDLL("wtsapi32.dll")
	advapi32DPI                     = windows.NewLazySystemDLL("advapi32.dll")
	procGetDisplayConfigBufferSizes = user32DPI.NewProc("GetDisplayConfigBufferSizes")
	procQueryDisplayConfig          = user32DPI.NewProc("QueryDisplayConfig")
	procDisplayConfigGetDeviceInfo  = user32DPI.NewProc("DisplayConfigGetDeviceInfo")
	procDisplayConfigSetDeviceInfo  = user32DPI.NewProc("DisplayConfigSetDeviceInfo")
	procOpenInputDesktopDPI         = user32DPI.NewProc("OpenInputDesktop")
	procSetThreadDesktopDPI         = user32DPI.NewProc("SetThreadDesktop")
	procCloseDesktopDPI             = user32DPI.NewProc("CloseDesktop")
	procWTSGetActiveConsoleSessDPI  = kernel32DPI.NewProc("WTSGetActiveConsoleSessionId")
	procWTSQueryUserTokenDPI        = wtsapi32DPI.NewProc("WTSQueryUserToken")
	procImpersonateLoggedOnUserDPI  = advapi32DPI.NewProc("ImpersonateLoggedOnUser")
	procRevertToSelfDPI             = advapi32DPI.NewProc("RevertToSelf")
)

var windowsDPIScaleValues = []int{100, 125, 150, 175, 200, 225, 250, 300, 350, 400, 450, 500}

const (
	qdcOnlyActivePaths                = 0x00000002
	displayConfigDeviceInfoGetSource  = 1
	displayConfigDeviceInfoGetDPIScale = -3
	displayConfigDeviceInfoSetDPIScale = -4
)

type luid struct {
	LowPart  uint32
	HighPart int32
}

type displayConfigRational struct {
	Numerator   uint32
	Denominator uint32
}

type displayConfigPathSourceInfo struct {
	AdapterId   luid
	Id          uint32
	ModeInfoIdx uint32
	StatusFlags uint32
}

type displayConfigPathTargetInfo struct {
	AdapterId        luid
	Id               uint32
	ModeInfoIdx      uint32
	OutputTechnology uint32
	Rotation         uint32
	Scaling          uint32
	RefreshRate      displayConfigRational
	ScanLineOrdering uint32
	TargetAvailable  int32
	StatusFlags      uint32
}

type displayConfigPathInfo struct {
	SourceInfo displayConfigPathSourceInfo
	TargetInfo displayConfigPathTargetInfo
	Flags      uint32
}

// DISPLAYCONFIG_MODE_INFO is 64 bytes on Windows x64 (4+4+8+48)
type displayConfigModeInfo struct {
	InfoType  uint32
	Id        uint32
	AdapterId luid
	Raw       [48]byte
}

type displayConfigDeviceInfoHeader struct {
	Type      int32
	Size      uint32
	AdapterId luid
	Id        uint32
}

type displayConfigSourceDeviceName struct {
	Header         displayConfigDeviceInfoHeader
	ViewGdiDevName [32]uint16
}

type displayConfigSourceDPIScaleGet struct {
	Header      displayConfigDeviceInfoHeader
	MinScaleRel int32
	CurScaleRel int32
	MaxScaleRel int32
}

type displayConfigSourceDPIScaleSet struct {
	Header   displayConfigDeviceInfoHeader
	ScaleRel int32
}

// DisplayScaleInfo describes the live Windows Display DPI scaling state for one monitor.
type DisplayScaleInfo struct {
	DisplayIndex int    `json:"display_index"`
	DeviceName   string `json:"device_name,omitempty"`
	Current      int    `json:"current"`      // e.g. 200 (meaning 200%)
	Recommended  int    `json:"recommended"`  // e.g. 150 or 200
	Available    []int  `json:"available"`    // e.g. [100,125,150,175,200,225,250,300]
}

type activeSourcePath struct {
	adapterId luid
	sourceId  uint32
	gdiName   string
}

func queryActiveDisplaySources() ([]activeSourcePath, error) {
	var pathCount, modeCount uint32
	r, _, _ := procGetDisplayConfigBufferSizes.Call(
		qdcOnlyActivePaths,
		uintptr(unsafe.Pointer(&pathCount)),
		uintptr(unsafe.Pointer(&modeCount)),
	)
	if r != 0 {
		return nil, fmt.Errorf("GetDisplayConfigBufferSizes failed: %d", r)
	}
	if pathCount == 0 {
		return nil, fmt.Errorf("no active display paths")
	}

	paths := make([]displayConfigPathInfo, pathCount)
	modes := make([]displayConfigModeInfo, modeCount)
	r, _, _ = procQueryDisplayConfig.Call(
		qdcOnlyActivePaths,
		uintptr(unsafe.Pointer(&pathCount)),
		uintptr(unsafe.Pointer(&paths[0])),
		uintptr(unsafe.Pointer(&modeCount)),
		uintptr(unsafe.Pointer(&modes[0])),
		0,
	)
	if r != 0 {
		return nil, fmt.Errorf("QueryDisplayConfig failed: %d", r)
	}

	seen := make(map[string]bool)
	var out []activeSourcePath
	for i := uint32(0); i < pathCount; i++ {
		src := paths[i].SourceInfo
		key := fmt.Sprintf("%d:%d:%d", src.AdapterId.HighPart, src.AdapterId.LowPart, src.Id)
		if seen[key] {
			continue
		}
		seen[key] = true

		var nameReq displayConfigSourceDeviceName
		nameReq.Header = displayConfigDeviceInfoHeader{
			Type:      displayConfigDeviceInfoGetSource,
			Size:      uint32(unsafe.Sizeof(nameReq)),
			AdapterId: src.AdapterId,
			Id:        src.Id,
		}
		gdiName := ""
		if nr, _, _ := procDisplayConfigGetDeviceInfo.Call(uintptr(unsafe.Pointer(&nameReq))); nr == 0 {
			gdiName = windows.UTF16ToString(nameReq.ViewGdiDevName[:])
		}
		out = append(out, activeSourcePath{
			adapterId: src.AdapterId,
			sourceId:  src.Id,
			gdiName:   gdiName,
		})
	}
	return out, nil
}

func getDPIScaleForSource(src activeSourcePath) (curIdx, recIdx, maxIdx int, err error) {
	var req displayConfigSourceDPIScaleGet
	req.Header = displayConfigDeviceInfoHeader{
		Type:      displayConfigDeviceInfoGetDPIScale,
		Size:      uint32(unsafe.Sizeof(req)),
		AdapterId: src.adapterId,
		Id:        src.sourceId,
	}
	r, _, _ := procDisplayConfigGetDeviceInfo.Call(uintptr(unsafe.Pointer(&req)))
	if r != 0 {
		return 0, 0, 0, fmt.Errorf("DisplayConfigGetDeviceInfo(DPI) failed: %d", r)
	}
	// minScaleRel is the negative offset from Recommended down to 100% (index 0)
	recIdx = int(-req.MinScaleRel)
	if recIdx < 0 {
		recIdx = 0
	}
	if recIdx >= len(windowsDPIScaleValues) {
		recIdx = len(windowsDPIScaleValues) - 1
	}
	curIdx = recIdx + int(req.CurScaleRel)
	if curIdx < 0 {
		curIdx = 0
	}
	if curIdx >= len(windowsDPIScaleValues) {
		curIdx = len(windowsDPIScaleValues) - 1
	}
	maxIdx = recIdx + int(req.MaxScaleRel)
	if maxIdx < curIdx {
		maxIdx = curIdx
	}
	if maxIdx >= len(windowsDPIScaleValues) {
		maxIdx = len(windowsDPIScaleValues) - 1
	}
	return curIdx, recIdx, maxIdx, nil
}

// runInActiveUserDesktop runs fn on a dedicated locked OS thread attached to the live interactive desktop
// and impersonating the active logged-on console user (when running as LocalSystem service), so
// DisplayConfigSetDeviceInfo persists to the user's real HKCU and notifies Explorer/apps immediately.
func runInActiveUserDesktop(fn func()) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		runtime.LockOSThread() // intentionally not unlocked so Go discards the mutated OS thread
		if hDesk, _, _ := procOpenInputDesktopDPI.Call(0, 0, 0x0001|0x0080|0x0100); hDesk != 0 {
			_, _, _ = procSetThreadDesktopDPI.Call(hDesk)
			defer procCloseDesktopDPI.Call(hDesk)
		}
		impersonated := false
		if procWTSQueryUserTokenDPI.Find() == nil && procImpersonateLoggedOnUserDPI.Find() == nil {
			sessRaw, _, _ := procWTSGetActiveConsoleSessDPI.Call()
			sessID := uint32(sessRaw)
			if sessID != 0xFFFFFFFF {
				var userToken windows.Token
				r, _, _ := procWTSQueryUserTokenDPI.Call(uintptr(sessID), uintptr(unsafe.Pointer(&userToken)))
				if r != 0 && userToken != 0 {
					defer userToken.Close()
					if imp, _, _ := procImpersonateLoggedOnUserDPI.Call(uintptr(userToken)); imp != 0 {
						impersonated = true
					}
				}
			}
		}
		if impersonated {
			defer procRevertToSelfDPI.Call()
		}
		fn()
	}()
	<-done
}

func pickSourceForDisplay(sources []activeSourcePath, displayIdx int, preferredName string) activeSourcePath {
	if preferredName != "" {
		for _, s := range sources {
			if strings.EqualFold(s.gdiName, preferredName) {
				return s
			}
		}
	}
	if displayIdx >= 0 && displayIdx < len(sources) {
		return sources[displayIdx]
	}
	return sources[0]
}

// GetWindowsDisplayScale queries the current Windows Display DPI scaling for displayIdx (0-based).
func GetWindowsDisplayScale(displayIdx int) (DisplayScaleInfo, error) {
	var out DisplayScaleInfo
	var outErr error
	runInActiveUserDesktop(func() {
		sources, err := queryActiveDisplaySources()
		if err != nil {
			outErr = err
			return
		}
		src := pickSourceForDisplay(sources, displayIdx, "")
		curIdx, recIdx, maxIdx, err := getDPIScaleForSource(src)
		if err != nil {
			outErr = err
			return
		}
		avail := make([]int, 0, maxIdx+1)
		for i := 0; i <= maxIdx; i++ {
			avail = append(avail, windowsDPIScaleValues[i])
		}
		out = DisplayScaleInfo{
			DisplayIndex: displayIdx,
			DeviceName:   src.gdiName,
			Current:      windowsDPIScaleValues[curIdx],
			Recommended:  windowsDPIScaleValues[recIdx],
			Available:    avail,
		}
	})
	return out, outErr
}

// SetWindowsDisplayScale changes Windows Display DPI scaling live (same API as Windows Settings -> Display -> Scale).
// scalePct must be one of the monitor's supported scale percentages (e.g. 100, 125, 150, 175, 200, 225, 250, 300).
func SetWindowsDisplayScale(displayIdx int, scalePct int) (DisplayScaleInfo, error) {
	var out DisplayScaleInfo
	var outErr error
	runInActiveUserDesktop(func() {
		sources, err := queryActiveDisplaySources()
		if err != nil {
			outErr = err
			return
		}
		src := pickSourceForDisplay(sources, displayIdx, "")
		_, recIdx, maxIdx, err := getDPIScaleForSource(src)
		if err != nil {
			outErr = err
			return
		}

		targetIdx := -1
		for i := 0; i <= maxIdx; i++ {
			if windowsDPIScaleValues[i] == scalePct {
				targetIdx = i
				break
			}
		}
		if targetIdx < 0 {
			outErr = fmt.Errorf("当前显示器不支持 %d%% 系统缩放", scalePct)
			return
		}

		var setReq displayConfigSourceDPIScaleSet
		setReq.Header = displayConfigDeviceInfoHeader{
			Type:      displayConfigDeviceInfoSetDPIScale,
			Size:      uint32(unsafe.Sizeof(setReq)),
			AdapterId: src.adapterId,
			Id:        src.sourceId,
		}
		setReq.ScaleRel = int32(targetIdx - recIdx)

		r, _, _ := procDisplayConfigSetDeviceInfo.Call(uintptr(unsafe.Pointer(&setReq)))
		if r != 0 {
			outErr = fmt.Errorf("设置 Windows 显示缩放失败 (code=%d)", r)
			return
		}

		curIdx, newRecIdx, newMaxIdx, err := getDPIScaleForSource(src)
		if err != nil {
			out = DisplayScaleInfo{
				DisplayIndex: displayIdx,
				DeviceName:   src.gdiName,
				Current:      scalePct,
				Recommended:  windowsDPIScaleValues[recIdx],
			}
			return
		}
		avail := make([]int, 0, newMaxIdx+1)
		for i := 0; i <= newMaxIdx; i++ {
			avail = append(avail, windowsDPIScaleValues[i])
		}
		out = DisplayScaleInfo{
			DisplayIndex: displayIdx,
			DeviceName:   src.gdiName,
			Current:      windowsDPIScaleValues[curIdx],
			Recommended:  windowsDPIScaleValues[newRecIdx],
			Available:    avail,
		}
	})
	return out, outErr
}
