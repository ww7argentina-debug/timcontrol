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

// LocalIPv6s returns reachable Global Unicast IPv6 addresses (excluding link-local, loopback, ULA)
// so traveling Mac clients can connect directly over public IPv6 without routing through overseas VPS!
func LocalIPv6s() []string {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	var out []string
	seen := make(map[string]struct{})
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		lname := strings.ToLower(iface.Name)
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
			ip := ipNet.IP
			if ip == nil || ip.To4() != nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() || !ip.IsGlobalUnicast() || ip.IsPrivate() {
				continue
			}
			// Skip Teredo (2001:0000::/32) and 6to4 (2002::/16) legacy tunnels
			if (ip[0] == 0x20 && ip[1] == 0x01 && ip[2] == 0x00 && ip[3] == 0x00) || (ip[0] == 0x20 && ip[1] == 0x02) {
				continue
			}
			s := ip.String()
			if _, dup := seen[s]; !dup {
				seen[s] = struct{}{}
				out = append(out, s)
			}
		}
	}
	return out
}

// Hostname returns OS hostname or fallback.
func Hostname() string {
	h, err := os.Hostname()
	if err != nil || h == "" {
		return runtime.GOOS + "-host"
	}
	return h
}
