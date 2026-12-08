//go:build darwin

package session

import (
	"net"
	"os/exec"
	"strings"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
	"github.com/wangcontrol/wangcontrol/pkg/sysinfo"
)

func detectDarwinDefaultGateway() string {
	out, err := exec.Command("route", "-n", "get", "default").Output()
	if err != nil {
		return ""
	}
	for _, raw := range strings.Split(string(out), "\n") {
		line := strings.TrimSpace(raw)
		if strings.HasPrefix(line, "gateway:") {
			cand := strings.TrimSpace(strings.TrimPrefix(line, "gateway:"))
			if ip := net.ParseIP(cand); ip != nil && ip.To4() != nil {
				return ip.To4().String()
			}
		}
	}
	return ""
}

func collectLanNetworkInfo() *protocol.LanNetworkInfo {
	ips := sysinfo.LocalIPv4s()
	gw := detectDarwinDefaultGateway()
	if gw == "" && len(ips) > 0 {
		if parsed := net.ParseIP(ips[0]).To4(); parsed != nil {
			gw = net.IPv4(parsed[0], parsed[1], parsed[2], 1).String()
		}
	}
	info := &protocol.LanNetworkInfo{
		LANIPs:    ips,
		GatewayIP: gw,
	}
	info.DiscoveredServices = discoverLanWebServices(info.LANIPs, info.GatewayIP)
	return info
}
