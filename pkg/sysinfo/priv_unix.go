//go:build !windows

package sysinfo

import (
	"os"
	"runtime"
)

// PrivilegeStatus reports whether the agent runs as root.
func PrivilegeStatus() (bool, string) {
	if os.Geteuid() == 0 {
		return true, "root"
	}
	if runtime.GOOS == "darwin" {
		return false, "macOS"
	}
	return false, "user"
}
