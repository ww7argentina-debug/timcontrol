//go:build !windows

package session

func resolveDropTarget(px, py int, _ WindowAtPointInfo) (string, string) {
	return activeDesktopDir(), "desktop"
}
