//go:build !windows

package session

func resolveDropTarget(px, py int) (string, string) {
	return activeDesktopDir(), "desktop"
}
