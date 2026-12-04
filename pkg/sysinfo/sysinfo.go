package sysinfo

import (
	"net"
	"os"
	"runtime"
	"strings"
)

// LocalIPv4s returns non-loopback, non-link-local IPv4 addresses sorted with private LAN IPs first.
func LocalIPv4s() []string {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	var privateIPs []string
	var otherIPs []string

	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		lname := strings.ToLower(iface.Name)
		// Skip obvious virtual container bridges that aren't reachable LANs unless needed
		if strings.HasPrefix(lname, "docker") || strings.HasPrefix(lname, "br-") || strings.HasPrefix(lname, "veth") {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			ipNet, ok := addr.(*net.IPNet)
			if !ok {
				continue
			}
			ip4 := ipNet.IP.To4()
			if ip4 == nil || ip4.IsLoopback() || ip4.IsLinkLocalUnicast() {
				continue
			}
			// Skip proxy TUN fake-IP range (198.18.0.0/15, e.g. Clash/Mihomo TUN)
			if ip4[0] == 198 && (ip4[1] == 18 || ip4[1] == 19) {
				continue
			}
			s := ip4.String()
			if ip4.IsPrivate() {
				privateIPs = append(privateIPs, s)
			} else {
				otherIPs = append(otherIPs, s)
			}
		}
	}
	return append(privateIPs, otherIPs...)
}

// Hostname returns OS hostname or fallback.
func Hostname() string {
	h, err := os.Hostname()
	if err != nil || h == "" {
		return runtime.GOOS + "-host"
	}
	return h
}
