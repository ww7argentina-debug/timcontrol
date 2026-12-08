//go:build !linux && !darwin

package session

import (
	"net"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
	"github.com/wangcontrol/wangcontrol/pkg/sysinfo"
)

func collectLanNetworkInfo() *protocol.LanNetworkInfo {
	ips := sysinfo.LocalIPv4s()
	gw := ""
	if len(ips) > 0 {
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
