//go:build linux

package session

import (
	"fmt"
	"os"
	"strconv"
	"strings"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
	"github.com/wangcontrol/wangcontrol/pkg/sysinfo"
)

func collectLanNetworkInfo() *protocol.LanNetworkInfo {
	info := &protocol.LanNetworkInfo{
		LANIPs:    sysinfo.LocalIPv4s(),
		GatewayIP: readLinuxDefaultGateway(),
	}
	if b, err := os.ReadFile("/etc/unraid-version"); err == nil {
		for _, line := range strings.Split(string(b), "\n") {
			line = strings.TrimSpace(line)
			if strings.HasPrefix(line, "version=") {
				info.UnraidVersion = strings.Trim(strings.TrimPrefix(line, "version="), `"' `)
				break
			}
		}
	}
	if info.UnraidVersion != "" {
		info.UnraidHTTPPort = 80
		info.UnraidHTTPSPort = 443
		if b, err := os.ReadFile("/boot/config/ident.cfg"); err == nil {
			for _, line := range strings.Split(string(b), "\n") {
				line = strings.TrimSpace(line)
				if strings.HasPrefix(line, "PORT=") {
					v := strings.Trim(strings.TrimPrefix(line, "PORT="), `"' `)
					if p, err := strconv.Atoi(v); err == nil && p > 0 && p < 65536 {
						info.UnraidHTTPPort = p
					}
				} else if strings.HasPrefix(line, "PORTSSL=") {
					v := strings.Trim(strings.TrimPrefix(line, "PORTSSL="), `"' `)
					if p, err := strconv.Atoi(v); err == nil && p > 0 && p < 65536 {
						info.UnraidHTTPSPort = p
					}
				} else if strings.HasPrefix(line, "USE_SSL=") {
					info.UnraidUseSSL = strings.ToLower(strings.Trim(strings.TrimPrefix(line, "USE_SSL="), `"' `))
				}
			}
		}
	}
	info.DiscoveredServices = discoverLanWebServices(info.LANIPs, info.GatewayIP)
	return info
}

// readLinuxDefaultGateway parses /proc/net/route for the IPv4 default route (Destination == 00000000).
func readLinuxDefaultGateway() string {
	b, err := os.ReadFile("/proc/net/route")
	if err != nil {
		return ""
	}
	lines := strings.Split(string(b), "\n")
	for _, line := range lines[1:] {
		fields := strings.Fields(line)
		if len(fields) < 4 {
			continue
		}
		if fields[1] != "00000000" {
			continue
		}
		flags, err := strconv.ParseUint(fields[3], 16, 32)
		if err != nil || (flags&0x2) == 0 { // RTF_GATEWAY
			continue
		}
		gwHex, err := strconv.ParseUint(fields[2], 16, 32)
		if err != nil || gwHex == 0 {
			continue
		}
		// /proc/net/route stores IPv4 addresses in host byte order (little-endian on x86_64/arm64)
		return fmt.Sprintf("%d.%d.%d.%d", gwHex&0xff, (gwHex>>8)&0xff, (gwHex>>16)&0xff, (gwHex>>24)&0xff)
	}
	return ""
}
