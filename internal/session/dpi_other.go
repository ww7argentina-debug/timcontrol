//go:build !windows

package session

import "fmt"

type DisplayScaleInfo struct {
	DisplayIndex int    `json:"display_index"`
	DeviceName   string `json:"device_name,omitempty"`
	Current      int    `json:"current"`
	Recommended  int    `json:"recommended"`
	Available    []int  `json:"available"`
}

func GetWindowsDisplayScale(displayIdx int) (DisplayScaleInfo, error) {
	return DisplayScaleInfo{}, fmt.Errorf("system DPI scale control is only supported on Windows")
}

func SetWindowsDisplayScale(displayIdx int, scalePct int) (DisplayScaleInfo, error) {
	return DisplayScaleInfo{}, fmt.Errorf("system DPI scale control is only supported on Windows")
}
