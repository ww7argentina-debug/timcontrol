//go:build !windows

package session

import (
	"net"
	"syscall"
)

// DSCP EF (46 << 2 = 0xB8) maps to Wi-Fi WMM Voice (AC_VO) highest hardware TX priority.
const dscpEF = 0xB8

func setTCPPriorityDSCP(tc *net.TCPConn) {
	if tc == nil {
		return
	}
	rc, err := tc.SyscallConn()
	if err != nil {
		return
	}
	_ = rc.Control(func(fd uintptr) {
		_ = syscall.SetsockoptInt(int(fd), syscall.IPPROTO_IP, syscall.IP_TOS, dscpEF)
		_ = syscall.SetsockoptInt(int(fd), syscall.IPPROTO_IPV6, syscall.IPV6_TCLASS, dscpEF)
	})
}
