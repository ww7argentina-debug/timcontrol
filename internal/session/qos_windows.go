//go:build windows

package session

import (
	"net"
	"syscall"
)

const (
	// DSCP EF (46 << 2 = 0xB8) maps to Wi-Fi WMM Voice (AC_VO) highest hardware TX priority.
	dscpEF       = 0xB8
	ipv6TClassOS = 39 // IPV6_TCLASS from Winsock2 ws2ipdef.h
)

func setTCPPriorityDSCP(tc *net.TCPConn) {
	if tc == nil {
		return
	}
	rc, err := tc.SyscallConn()
	if err != nil {
		return
	}
	_ = rc.Control(func(fd uintptr) {
		h := syscall.Handle(fd)
		_ = syscall.SetsockoptInt(h, syscall.IPPROTO_IP, syscall.IP_TOS, dscpEF)
		_ = syscall.SetsockoptInt(h, syscall.IPPROTO_IPV6, ipv6TClassOS, dscpEF)
	})
}
