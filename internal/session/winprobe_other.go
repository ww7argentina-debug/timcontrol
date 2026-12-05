//go:build !windows

package session

func InspectWindowAtPoint(px, py int) (WindowAtPointInfo, error) {
	return WindowAtPointInfo{}, nil
}
