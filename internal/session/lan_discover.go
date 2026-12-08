package session

import (
	"crypto/tls"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

var (
	htmlTitleRe       = regexp.MustCompile(`(?is)<title[^>]*>(.*?)</title>`)
	metaRefreshURLRe  = regexp.MustCompile(`(?is)<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["'][^"']*url=([^"'\s>;]+)`)
	ipv4ExtractRe     = regexp.MustCompile(`\b(?:\d{1,3}\.){3}\d{1,3}\b`)
)

// discoverLanWebServices probes the remote host's local LAN (default gateway, adjacent IPs,
// common router IPs, and ARP neighbor table) in parallel (~0.5-1.2s) to accurately identify
// real reachable OpenWrt, iKuai, RouterOS, Asus, Xiaomi, TP-Link, OPNsense, Proxmox VE, ESXi,
// NAS, and optical modem WebUIs — emitting at most ONE clean entry per device (no duplicate 80+443!).
func discoverLanWebServices(lanIPs []string, gatewayIP string) []protocol.LanDiscoveredService {
	selfSet := make(map[string]bool, len(lanIPs)+2)
	selfSet["127.0.0.1"] = true
	for _, ip := range lanIPs {
		selfSet[strings.TrimSpace(ip)] = true
	}

	// Pick the primary physical LAN IPv4 (prefer the subnet matching gatewayIP, skip Docker/libvirt/Tailscale).
	primaryIP := pickPrimaryLanIP(lanIPs, gatewayIP)
	subnetPrefix := ""
	if gw4 := net.ParseIP(gatewayIP).To4(); gw4 != nil {
		subnetPrefix = fmt.Sprintf("%d.%d.%d.", gw4[0], gw4[1], gw4[2])
	} else if p4 := net.ParseIP(primaryIP).To4(); p4 != nil {
		subnetPrefix = fmt.Sprintf("%d.%d.%d.", p4[0], p4[1], p4[2])
	}

	seen := make(map[string]bool)
	var candidates []string
	addCand := func(ipStr string) {
		ipStr = strings.TrimSpace(ipStr)
		if ipStr == "" || selfSet[ipStr] || seen[ipStr] {
			return
		}
		ip4 := net.ParseIP(ipStr).To4()
		if ip4 == nil || !isUsableLanTargetIP(ip4) {
			return
		}
		seen[ipStr] = true
		candidates = append(candidates, ipStr)
	}

	// 1. Default gateway first
	if gatewayIP != "" {
		addCand(gatewayIP)
	}

	// 2. Adjacent neighbors of gateway & self IP (handles AIO / 旁路由 setups like .198 UNRAID + .199 OpenWrt + .200 iKuai!)
	addNeighbors := func(baseIP string) {
		ip4 := net.ParseIP(baseIP).To4()
		if ip4 == nil {
			return
		}
		baseLast := int(ip4[3])
		for _, delta := range []int{1, -1, 2, -2, 3, -3} {
			last := baseLast + delta
			if last >= 1 && last <= 254 {
				addCand(fmt.Sprintf("%d.%d.%d.%d", ip4[0], ip4[1], ip4[2], last))
			}
		}
	}
	if gatewayIP != "" {
		addNeighbors(gatewayIP)
	}
	if primaryIP != "" {
		addNeighbors(primaryIP)
	}

	// 3. Common router addresses on the active /24 subnet
	if subnetPrefix != "" {
		for _, last := range []int{1, 2, 254, 253, 100, 200} {
			addCand(subnetPrefix + strconv.Itoa(last))
		}
	}

	// 4. Active ARP neighbors on the same /24 subnet
	for _, arpIP := range readLanARPNeighbors(subnetPrefix) {
		addCand(arpIP)
	}

	// 5. Common optical modem management IPs (only shown if they actually answer!)
	addCand("192.168.100.1")
	addCand("192.168.1.1")

	if len(candidates) > 48 {
		candidates = candidates[:48]
	}
	if len(candidates) == 0 {
		return nil
	}

	type probeOut struct {
		svcs []protocol.LanDiscoveredService
	}
	results := make([]probeOut, len(candidates))
	sem := make(chan struct{}, 24)
	var wg sync.WaitGroup
	for i, ip := range candidates {
		wg.Add(1)
		go func(idx int, targetIP string) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			results[idx].svcs = probeLanHostWebServices(targetIP, targetIP == gatewayIP)
		}(i, ip)
	}
	wg.Wait()

	var all []protocol.LanDiscoveredService
	dedupKey := make(map[string]bool)
	for _, r := range results {
		for _, s := range r.svcs {
			k := fmt.Sprintf("%s:%d", s.Host, s.Port)
			if dedupKey[k] {
				continue
			}
			dedupKey[k] = true
			all = append(all, s)
		}
	}

	// Deterministic friendly ordering:
	// 1) Default gateway router first
	// 2) Other routers (e.g. iKuai main router alongside OpenWrt bypass router)
	// 3) Optical modems
	// 4) Hypervisors (PVE / ESXi) & other NAS
	kindRank := func(kind string) int {
		switch kind {
		case "router":
			return 0
		case "modem":
			return 1
		case "hypervisor":
			return 2
		case "nas":
			return 3
		default:
			return 4
		}
	}
	sort.Slice(all, func(i, j int) bool {
		if all[i].IsGateway != all[j].IsGateway {
			return all[i].IsGateway
		}
		ri, rj := kindRank(all[i].Kind), kindRank(all[j].Kind)
		if ri != rj {
			return ri < rj
		}
		if all[i].Host != all[j].Host {
			return compareIPv4Strings(all[i].Host, all[j].Host) < 0
		}
		return all[i].Port < all[j].Port
	})
	return all
}

func pickPrimaryLanIP(lanIPs []string, gatewayIP string) string {
	gw4 := net.ParseIP(gatewayIP).To4()
	if gw4 != nil {
		for _, s := range lanIPs {
			ip4 := net.ParseIP(s).To4()
			if ip4 != nil && ip4[0] == gw4[0] && ip4[1] == gw4[1] && ip4[2] == gw4[2] {
				return s
			}
		}
	}
	for _, s := range lanIPs {
		ip4 := net.ParseIP(s).To4()
		if ip4 != nil && isUsableLanTargetIP(ip4) && !isVirtualBridgeIP(ip4) {
			return s
		}
	}
	if len(lanIPs) > 0 {
		return lanIPs[0]
	}
	return ""
}

func isVirtualBridgeIP(ip4 net.IP) bool {
	// Skip libvirt virbr0 (192.168.122.x), Docker default bridge (172.17.x), CGNAT/Tailscale (100.64-127.x)
	if ip4[0] == 192 && ip4[1] == 168 && ip4[2] == 122 {
		return true
	}
	if ip4[0] == 172 && ip4[1] == 17 {
		return true
	}
	if ip4[0] == 100 && ip4[1] >= 64 && ip4[1] <= 127 {
		return true
	}
	return false
}

func isUsableLanTargetIP(ip4 net.IP) bool {
	if ip4 == nil || ip4.IsLoopback() || ip4.IsMulticast() || ip4.IsLinkLocalUnicast() || ip4[3] == 0 || ip4[3] == 255 {
		return false
	}
	if !ip4.IsPrivate() {
		return false
	}
	return !isVirtualBridgeIP(ip4)
}

func compareIPv4Strings(a, b string) int {
	pa, pb := net.ParseIP(a).To4(), net.ParseIP(b).To4()
	if pa == nil || pb == nil {
		return strings.Compare(a, b)
	}
	for i := 0; i < 4; i++ {
		if pa[i] != pb[i] {
			if pa[i] < pb[i] {
				return -1
			}
			return 1
		}
	}
	return 0
}

func readLanARPNeighbors(subnetPrefix string) []string {
	var out []string
	seen := make(map[string]bool)
	add := func(ipStr string) {
		if seen[ipStr] {
			return
		}
		if subnetPrefix != "" && !strings.HasPrefix(ipStr, subnetPrefix) {
			return
		}
		ip4 := net.ParseIP(ipStr).To4()
		if ip4 == nil || !isUsableLanTargetIP(ip4) {
			return
		}
		seen[ipStr] = true
		out = append(out, ipStr)
	}

	if runtime.GOOS == "linux" {
		b, err := os.ReadFile("/proc/net/arp")
		if err == nil {
			for _, line := range strings.Split(string(b), "\n")[1:] {
				fields := strings.Fields(line)
				if len(fields) < 4 {
					continue
				}
				// Flags 0x0 = incomplete/stale ARP entry; require valid neighbor entry (0x2 or 0x6)
				if fields[2] == "0x0" || fields[3] == "00:00:00:00:00:00" {
					continue
				}
				add(fields[0])
			}
		}
		return out
	}

	cmd := exec.Command("arp", "-a")
	b, err := cmd.Output()
	if err == nil {
		for _, m := range ipv4ExtractRe.FindAllString(string(b), -1) {
			add(m)
		}
	}
	return out
}

func probeTCPPortOpen(host string, port int, timeout time.Duration) bool {
	conn, err := net.DialTimeout("tcp", net.JoinHostPort(host, strconv.Itoa(port)), timeout)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

func probeLanHostWebServices(host string, isGateway bool) []protocol.LanDiscoveredService {
	// Fast parallel TCP check on ports 80, 443, and 8006 (Proxmox VE)
	var p80, p443, p8006 bool
	var wg sync.WaitGroup
	wg.Add(3)
	go func() { defer wg.Done(); p80 = probeTCPPortOpen(host, 80, 350*time.Millisecond) }()
	go func() { defer wg.Done(); p443 = probeTCPPortOpen(host, 443, 350*time.Millisecond) }()
	go func() { defer wg.Done(); p8006 = probeTCPPortOpen(host, 8006, 350*time.Millisecond) }()
	wg.Wait()

	var out []protocol.LanDiscoveredService

	// Primary HTTP/HTTPS WebUI — strictly ONE entry per host (never duplicate 80 + 443!)
	if p80 || p443 {
		proto := "http"
		port := 80
		if !p80 && p443 {
			proto = "https"
			port = 443
		}
		snap := fetchLanHTTPSnapshot(host, port, proto)
		// If HTTP :80 explicitly redirects to HTTPS, promote cleanly to the single HTTPS entry
		if proto == "http" && snap.redirectHTTPS && p443 {
			proto = "https"
			port = 443
			if snap2 := fetchLanHTTPSnapshot(host, 443, "https"); snap2.ok {
				snap = snap2
			}
		}
		if svc, ok := classifyLanWebService(host, port, proto, isGateway, snap); ok {
			out = append(out, svc)
		}
	}

	// Proxmox VE on :8006 HTTPS
	if p8006 {
		snap := fetchLanHTTPSnapshot(host, 8006, "https")
		if svc, ok := classifyLanWebService(host, 8006, "https", false, snap); ok && svc.Vendor == "pve" {
			out = append(out, svc)
		}
	}

	return out
}

type httpProbeSnapshot struct {
	ok            bool
	status        int
	headers       http.Header
	location      string
	redirectHTTPS bool
	title         string
	bodyLower     string
}

func newLanProbeHTTPClient() *http.Client {
	return &http.Client{
		Timeout: 850 * time.Millisecond,
		Transport: &http.Transport{
			TLSClientConfig:   &tls.Config{InsecureSkipVerify: true},
			DisableKeepAlives: true,
			DialContext: (&net.Dialer{
				Timeout: 400 * time.Millisecond,
			}).DialContext,
		},
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func fetchLanHTTPSnapshot(host string, port int, proto string) httpProbeSnapshot {
	client := newLanProbeHTTPClient()
	baseURL := fmt.Sprintf("%s://%s:%d/", proto, host, port)

	doFetch := func(targetURL string) (*http.Response, string, error) {
		req, err := http.NewRequest(http.MethodGet, targetURL, nil)
		if err != nil {
			return nil, "", err
		}
		req.Header.Set("User-Agent", "Mozilla/5.0 WANGControl-Probe")
		resp, err := client.Do(req)
		if err != nil {
			return nil, "", err
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 16*1024))
		return resp, string(raw), nil
	}

	resp, body, err := doFetch(baseURL)
	if err != nil || resp == nil {
		return httpProbeSnapshot{}
	}
	snap := httpProbeSnapshot{
		ok:        true,
		status:    resp.StatusCode,
		headers:   resp.Header.Clone(),
		location:  resp.Header.Get("Location"),
		bodyLower: strings.ToLower(body),
	}
	if loc := strings.TrimSpace(snap.location); loc != "" {
		if strings.HasPrefix(strings.ToLower(loc), "https://") {
			snap.redirectHTTPS = true
		}
	}

	// Follow 1-hop HTTP 301/302 OR <meta http-equiv="refresh" content="0; URL=..."> (e.g. OpenWrt -> cgi-bin/luci/, iKuai -> /login)
	nextPath := ""
	if loc := strings.TrimSpace(snap.location); loc != "" && resp.StatusCode >= 300 && resp.StatusCode < 400 {
		nextPath = loc
	} else if m := metaRefreshURLRe.FindStringSubmatch(body); len(m) > 1 {
		nextPath = strings.Trim(m[1], `"' `)
	}
	if nextPath != "" {
		nextURL := nextPath
		if !strings.HasPrefix(strings.ToLower(nextPath), "http://") && !strings.HasPrefix(strings.ToLower(nextPath), "https://") {
			if strings.HasPrefix(nextPath, "/") {
				nextURL = fmt.Sprintf("%s://%s:%d%s", proto, host, port, nextPath)
			} else {
				nextURL = fmt.Sprintf("%s://%s:%d/%s", proto, host, port, nextPath)
			}
		}
		if resp2, body2, err2 := doFetch(nextURL); err2 == nil && resp2 != nil {
			snap.bodyLower += "\n" + strings.ToLower(body2)
			if t := extractHTMLTitle(body2); t != "" {
				snap.title = t
			}
			for k, vals := range resp2.Header {
				if snap.headers.Get(k) == "" && len(vals) > 0 {
					snap.headers.Set(k, vals[0])
				}
			}
		}
	}
	if snap.title == "" {
		snap.title = extractHTMLTitle(body)
	}
	return snap
}

func extractHTMLTitle(html string) string {
	m := htmlTitleRe.FindStringSubmatch(html)
	if len(m) < 2 {
		return ""
	}
	t := strings.TrimSpace(m[1])
	t = strings.Join(strings.Fields(t), " ")
	if len(t) > 48 {
		t = t[:48]
	}
	return t
}

func classifyLanWebService(host string, port int, proto string, isGateway bool, snap httpProbeSnapshot) (protocol.LanDiscoveredService, bool) {
	id := fmt.Sprintf("disc-%s-%d", host, port)
	makeSvc := func(name, kind, vendor string) (protocol.LanDiscoveredService, bool) {
		return protocol.LanDiscoveredService{
			ID:        id,
			Name:      name,
			Kind:      kind,
			Vendor:    vendor,
			Host:      host,
			Port:      port,
			Proto:     proto,
			IsGateway: isGateway,
		}, true
	}

	if !snap.ok {
		if isGateway {
			return makeSvc("默认网关路由后台", "router", "")
		}
		return protocol.LanDiscoveredService{}, false
	}

	body := snap.bodyLower
	titleLower := strings.ToLower(snap.title)
	serverLower := strings.ToLower(snap.headers.Get("Server"))
	locLower := strings.ToLower(snap.location)

	// 1. 爱快 iKuai (unique headers X-Enterprise / X-Arch / X-Sysbit / X-LANG, or Vue WebUI markers)
	hasIKuaiHeaders := snap.headers.Get("X-Enterprise") != "" ||
		(snap.headers.Get("X-Arch") != "" && snap.headers.Get("X-Sysbit") != "") ||
		(snap.headers.Get("X-LANG") != "" && snap.headers.Get("X-Timezone") != "")
	if hasIKuaiHeaders ||
		strings.Contains(body, "ikuai") ||
		strings.Contains(titleLower, "ikuai") ||
		strings.Contains(titleLower, "爱快") ||
		(strings.Contains(body, "qimoclientid") && strings.Contains(body, "favicon64.ico")) {
		return makeSvc("爱快 (iKuai) 路由后台", "router", "ikuai")
	}

	// 2. OpenWrt / ImmortalWrt / iStoreOS / LuCI
	if strings.Contains(body, "cgi-bin/luci") ||
		strings.Contains(body, "luci-static") ||
		strings.Contains(locLower, "cgi-bin/luci") ||
		strings.Contains(titleLower, "openwrt") ||
		strings.Contains(titleLower, "immortalwrt") ||
		strings.Contains(titleLower, "istoreos") ||
		strings.Contains(titleLower, "luci") {
		switch {
		case strings.Contains(titleLower, "istoreos") || strings.Contains(body, "istoreos"):
			return makeSvc("iStoreOS 路由后台", "router", "openwrt")
		case strings.Contains(titleLower, "immortalwrt") || strings.Contains(body, "immortalwrt"):
			return makeSvc("ImmortalWrt 路由后台", "router", "openwrt")
		default:
			return makeSvc("OpenWrt 路由后台", "router", "openwrt")
		}
	}

	// 3. RouterOS (MikroTik)
	if strings.Contains(titleLower, "routeros") ||
		strings.Contains(body, "mikrotik") ||
		strings.Contains(body, "webfig") {
		return makeSvc("RouterOS 路由后台", "router", "ros")
	}

	// 4. Asus / Merlin (Asuswrt)
	if strings.Contains(body, "main_login.asp") ||
		strings.Contains(titleLower, "asus") ||
		strings.Contains(body, "asuswrt") {
		return makeSvc("华硕路由后台", "router", "asus")
	}

	// 5. Xiaomi / Redmi Router
	if strings.Contains(body, "miwifi") ||
		strings.Contains(body, "xiaoqiang") ||
		strings.Contains(titleLower, "小米路由") ||
		strings.Contains(titleLower, "redmi") {
		return makeSvc("小米路由后台", "router", "xiaomi")
	}

	// 6. OPNsense / pfSense
	if strings.Contains(titleLower, "opnsense") || strings.Contains(body, "opnsense") {
		return makeSvc("OPNsense 路由后台", "router", "opnsense")
	}
	if strings.Contains(titleLower, "pfsense") || strings.Contains(body, "pfsense") {
		return makeSvc("pfSense 路由后台", "router", "opnsense")
	}

	// 7. TP-Link / Mercury
	if strings.Contains(titleLower, "tp-link") || strings.Contains(body, "tp-link") || strings.Contains(serverLower, "tp-link") {
		return makeSvc("TP-Link 路由后台", "router", "tplink")
	}

	// 8. Proxmox VE / VMware ESXi
	if strings.Contains(titleLower, "proxmox") || strings.Contains(body, "pve-manager") || strings.Contains(serverLower, "pve-api-daemon") {
		return makeSvc("Proxmox VE 后台", "hypervisor", "pve")
	}
	if strings.Contains(titleLower, "esxi") || strings.Contains(body, "vmware esxi") || strings.Contains(body, "vsphere") {
		return makeSvc("VMware ESXi 后台", "hypervisor", "esxi")
	}

	// 9. Optical Modem (Huawei / ZTE / CMCC / CT / CU ONT)
	if host == "192.168.100.1" ||
		strings.Contains(body, "html/bbsp") ||
		strings.Contains(body, "gpon") ||
		strings.Contains(titleLower, "光猫") ||
		strings.Contains(titleLower, "天翼网关") ||
		strings.Contains(titleLower, "和家亲") ||
		strings.Contains(titleLower, "中国移动") ||
		strings.Contains(titleLower, "中国电信") ||
		strings.Contains(titleLower, "中国联通") {
		return makeSvc("光猫管理后台", "modem", "modem")
	}

	// 10. Other NAS on the LAN (Synology / fnOS / TrueNAS / another UNRAID)
	if strings.Contains(titleLower, "synology") || strings.Contains(body, "synology") || strings.Contains(body, "webman/3rdparty") {
		return makeSvc("群晖 DSM 后台", "nas", "dsm")
	}
	if strings.Contains(titleLower, "fnos") || strings.Contains(titleLower, "飞牛") {
		return makeSvc("飞牛 fnOS 后台", "nas", "fnos")
	}
	if strings.Contains(titleLower, "truenas") {
		return makeSvc("TrueNAS 后台", "nas", "truenas")
	}
	if strings.Contains(titleLower, "unraid") || strings.Contains(body, "limetech") {
		return makeSvc("UNRAID 管理后台", "nas", "unraid")
	}

	// For the active default gateway, always keep a clean single entry even if vendor is custom/unrecognized
	if isGateway {
		if snap.title != "" && !strings.Contains(titleLower, "404") && !strings.Contains(titleLower, "error") {
			return makeSvc(snap.title, "router", "")
		}
		return makeSvc("默认网关路由后台", "router", "")
	}

	return protocol.LanDiscoveredService{}, false
}
