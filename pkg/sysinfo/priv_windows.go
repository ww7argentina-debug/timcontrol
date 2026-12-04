//go:build windows

package sysinfo

import (
	"os/user"
	"strings"

	"golang.org/x/sys/windows"
)

// PrivilegeStatus reports whether the agent runs with elevated/SYSTEM privileges.
func PrivilegeStatus() (bool, string) {
	if u, err := user.Current(); err == nil {
		upper := strings.ToUpper(u.Username)
		if strings.Contains(upper, "SYSTEM") || u.Uid == "S-1-5-18" {
			return true, "SYSTEM"
		}
	}
	var sid *windows.SID
	err := windows.AllocateAndInitializeSid(
		&windows.SECURITY_NT_AUTHORITY,
		2,
		windows.SECURITY_BUILTIN_DOMAIN_RID,
		windows.DOMAIN_ALIAS_RID_ADMINS,
		0, 0, 0, 0, 0, 0,
		&sid,
	)
	if err == nil {
		defer windows.FreeSid(sid)
		member, err := windows.Token(0).IsMember(sid)
		if err == nil && member {
			return true, "Admin"
		}
	}
	return false, "User"
}
