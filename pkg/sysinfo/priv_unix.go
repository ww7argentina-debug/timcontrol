//go:build !windows

package sysinfo

import "os"

// PrivilegeStatus reports whether the agent runs as root.
func PrivilegeStatus() (bool, string) {
	if os.Geteuid() == 0 {
		return true, "root"
	}
	return false, "user"
}
