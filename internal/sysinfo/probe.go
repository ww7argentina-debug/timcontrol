package sysinfo

import (
	"context"
	"encoding/json"
	"io"
	"math"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

const (
	probeRingMax      = 20
	probeDialTimeout  = 2500 * time.Millisecond
	probeTickInterval = 30 * time.Second
)

// DefaultCarrierProbeTargets provides reliable mainland China CT / CU / CM TCPing targets
// that accept overseas TCP handshakes without port-53 foreign-IP blocking.
func DefaultCarrierProbeTargets() []protocol.ProbeTargetSpec {
	return []protocol.ProbeTargetSpec{
		{Key: "CT", Label: "电信", Target: "sh.189.cn:443"},
		{Key: "CU", Label: "联通", Target: "sh-cu-v4.ip.zstaticcdn.com:80"},
		{Key: "CM", Label: "移动", Target: "sh-cm-v4.ip.zstaticcdn.com:80"},
	}
}

type probeDNSCacheEntry struct {
	ip        string
	expiresAt time.Time
}

var (
	probeDNSMu    sync.RWMutex
	probeDNSCache = make(map[string]probeDNSCacheEntry)
)

func resolveProbeIPv4(host string) (string, error) {
	if ip := net.ParseIP(host); ip != nil {
		if v4 := ip.To4(); v4 != nil {
			return v4.String(), nil
		}
		return host, nil
	}
	key := strings.ToLower(host)
	now := time.Now()
	probeDNSMu.RLock()
	if ent, ok := probeDNSCache[key]; ok && now.Before(ent.expiresAt) && ent.ip != "" {
		probeDNSMu.RUnlock()
		return ent.ip, nil
	}
	probeDNSMu.RUnlock()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	ips, err := net.DefaultResolver.LookupIP(ctx, "ip4", host)
	if err != nil || len(ips) == 0 {
		return "", err
	}
	resolved := ips[0].String()
	probeDNSMu.Lock()
	probeDNSCache[key] = probeDNSCacheEntry{
		ip:        resolved,
		expiresAt: time.Now().Add(10 * time.Minute),
	}
	probeDNSMu.Unlock()
	return resolved, nil
}

func invalidateProbeDNS(host string) {
	if net.ParseIP(host) != nil {
		return
	}
	probeDNSMu.Lock()
	delete(probeDNSCache, strings.ToLower(host))
	probeDNSMu.Unlock()
}

type probeSeries struct {
	spec    protocol.ProbeTargetSpec
	history []int // up to probeRingMax samples; -1 means timeout/error
}

type ProbeManager struct {
	mu      sync.RWMutex
	enabled bool
	series  []*probeSeries
	dialFn  func(target string, timeout time.Duration) (int, bool)
}

func newProbeManager() *ProbeManager {
	pm := &ProbeManager{
		dialFn: defaultTCPing,
	}
	pm.setTargetsLocked(DefaultCarrierProbeTargets())
	return pm
}

// defaultTCPing resolves IPv4 BEFORE starting the stopwatch and dials pure tcp4 so DNS lookup
// and IPv6 fallback latency are NEVER mixed into the measured TCP handshake RTT.
func defaultTCPing(target string, timeout time.Duration) (int, bool) {
	host, port, err := net.SplitHostPort(target)
	if err != nil {
		return -1, false
	}
	ip, err := resolveProbeIPv4(host)
	if err != nil || ip == "" {
		return -1, false
	}
	addr := net.JoinHostPort(ip, port)
	start := time.Now()
	conn, err := net.DialTimeout("tcp4", addr, timeout)
	if err != nil {
		invalidateProbeDNS(host)
		return -1, false
	}
	elapsed := time.Since(start)
	_ = conn.Close()
	ms := int(math.Round(float64(elapsed.Microseconds()) / 1000.0))
	if ms < 1 {
		ms = 1
	}
	return ms, true
}

func sanitizeProbeTargets(in []protocol.ProbeTargetSpec) []protocol.ProbeTargetSpec {
	var out []protocol.ProbeTargetSpec
	for _, t := range in {
		key := strings.TrimSpace(t.Key)
		target := strings.TrimSpace(t.Target)
		label := strings.TrimSpace(t.Label)
		if key == "" || target == "" {
			continue
		}
		if _, _, err := net.SplitHostPort(target); err != nil {
			continue
		}
		if label == "" {
			label = key
		}
		out = append(out, protocol.ProbeTargetSpec{
			Key:    key,
			Label:  label,
			Target: target,
		})
		if len(out) >= 6 {
			break
		}
	}
	if len(out) == 0 {
		return DefaultCarrierProbeTargets()
	}
	return out
}

func (p *ProbeManager) setTargetsLocked(specs []protocol.ProbeTargetSpec) {
	clean := sanitizeProbeTargets(specs)
	prevByKeyTarget := make(map[string][]int, len(p.series))
	for _, s := range p.series {
		prevByKeyTarget[s.spec.Key+"|"+s.spec.Target] = s.history
	}
	next := make([]*probeSeries, 0, len(clean))
	for _, sp := range clean {
		hist := prevByKeyTarget[sp.Key+"|"+sp.Target]
		next = append(next, &probeSeries{
			spec:    sp,
			history: append([]int(nil), hist...),
		})
	}
	p.series = next
}

func (p *ProbeManager) SetTargets(specs []protocol.ProbeTargetSpec) {
	p.mu.Lock()
	p.setTargetsLocked(specs)
	enabled := p.enabled
	p.mu.Unlock()
	if enabled {
		p.ProbeOnce()
	}
}

func (p *ProbeManager) ProbeOnce() {
	p.mu.RLock()
	specs := make([]protocol.ProbeTargetSpec, len(p.series))
	for i, s := range p.series {
		specs[i] = s.spec
	}
	dial := p.dialFn
	p.mu.RUnlock()

	if len(specs) == 0 || dial == nil {
		return
	}

	results := make([]int, len(specs))
	var wg sync.WaitGroup
	for i, sp := range specs {
		wg.Add(1)
		go func(idx int, target string) {
			defer wg.Done()
			ms, ok := dial(target, probeDialTimeout)
			if !ok {
				results[idx] = -1
			} else {
				results[idx] = ms
			}
		}(i, sp.Target)
	}
	wg.Wait()

	p.mu.Lock()
	defer p.mu.Unlock()
	for i, sp := range specs {
		if i >= len(p.series) || p.series[i].spec.Key != sp.Key || p.series[i].spec.Target != sp.Target {
			continue
		}
		h := append(p.series[i].history, results[i])
		if len(h) > probeRingMax {
			h = h[len(h)-probeRingMax:]
		}
		p.series[i].history = h
	}
}

func (p *ProbeManager) Snapshot() []protocol.ProbeLine {
	p.mu.RLock()
	defer p.mu.RUnlock()
	if !p.enabled || len(p.series) == 0 {
		return nil
	}
	out := make([]protocol.ProbeLine, 0, len(p.series))
	for _, s := range p.series {
		hist := append([]int(nil), s.history...)
		lastMS := -1
		var sumOK, okCount, lossCount int
		for _, v := range hist {
			lastMS = v
			if v >= 0 {
				sumOK += v
				okCount++
			} else {
				lossCount++
			}
		}
		avgMS := -1
		if okCount > 0 {
			avgMS = sumOK / okCount
		}
		lossPct := 0
		if len(hist) > 0 {
			lossPct = (lossCount * 100) / len(hist)
		}
		out = append(out, protocol.ProbeLine{
			Key:     s.spec.Key,
			Label:   s.spec.Label,
			Target:  s.spec.Target,
			LastMS:  lastMS,
			AvgMS:   avgMS,
			LossPct: lossPct,
			History: hist,
		})
	}
	return out
}

func (p *ProbeManager) Start(ctx context.Context, customTargets []protocol.ProbeTargetSpec) {
	p.mu.Lock()
	p.enabled = true
	if len(customTargets) > 0 {
		hasLegacyBlocked := false
		for _, t := range customTargets {
			if t.Target == "202.96.209.133:53" || t.Target == "211.136.112.50:53" {
				hasLegacyBlocked = true
				break
			}
		}
		if !hasLegacyBlocked {
			p.setTargetsLocked(customTargets)
		}
	}
	p.mu.Unlock()

	go func() {
		// Short initial delay so network startup settles, then measure immediately
		select {
		case <-ctx.Done():
			return
		case <-time.After(1500 * time.Millisecond):
		}
		p.ProbeOnce()

		ticker := time.NewTicker(probeTickInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				p.ProbeOnce()
			}
		}
	}()
}

// --- One-Time Cached GeoIP Auto-Lookup ---

type GeoInfo struct {
	CountryCode string
	Country     string
	City        string
	Lat         float64
	Lon         float64
}

var (
	geoMu       sync.RWMutex
	geoCached   GeoInfo
	geoResolved bool
	geoFetching bool
)

func getCachedGeo() GeoInfo {
	geoMu.RLock()
	info := geoCached
	geoMu.RUnlock()
	return info
}

func triggerGeoLookupOnce(ctx context.Context) {
	geoMu.Lock()
	if geoResolved || geoFetching {
		geoMu.Unlock()
		return
	}
	geoFetching = true
	geoMu.Unlock()

	go func() {
		info := fetchGeoInfo(ctx)
		geoMu.Lock()
		if info.CountryCode != "" {
			geoCached = info
		}
		geoResolved = true
		geoFetching = false
		geoMu.Unlock()
	}()
}

func fetchGeoInfo(ctx context.Context) GeoInfo {
	client := &http.Client{Timeout: 5 * time.Second}

	// Primary: ipwho.is (HTTPS, free, returns country_code, country, city, latitude, longitude)
	if req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://ipwho.is/", nil); err == nil {
		req.Header.Set("User-Agent", "WangControl/1.0")
		if resp, err := client.Do(req); err == nil {
			body, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
			if err == nil && resp.StatusCode == http.StatusOK {
				var parsed struct {
					Success     bool    `json:"success"`
					CountryCode string  `json:"country_code"`
					Country     string  `json:"country"`
					City        string  `json:"city"`
					Latitude    float64 `json:"latitude"`
					Longitude   float64 `json:"longitude"`
				}
				if json.Unmarshal(body, &parsed) == nil && parsed.Success && len(parsed.CountryCode) == 2 {
					return GeoInfo{
						CountryCode: strings.ToUpper(parsed.CountryCode),
						Country:     strings.TrimSpace(parsed.Country),
						City:        strings.TrimSpace(parsed.City),
						Lat:         parsed.Latitude,
						Lon:         parsed.Longitude,
					}
				}
			}
		}
	}

	// Fallback: get.geojs.io (HTTPS, free)
	if req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://get.geojs.io/v1/ip/geo.json", nil); err == nil {
		req.Header.Set("User-Agent", "WangControl/1.0")
		if resp, err := client.Do(req); err == nil {
			body, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
			if err == nil && resp.StatusCode == http.StatusOK {
				var parsed struct {
					CountryCode string  `json:"country_code"`
					Country     string  `json:"country"`
					City        string  `json:"city"`
					Latitude    string  `json:"latitude"`
					Longitude   string  `json:"longitude"`
				}
				if json.Unmarshal(body, &parsed) == nil && len(parsed.CountryCode) == 2 {
					var lat, lon float64
					_ = json.Unmarshal([]byte(parsed.Latitude), &lat)
					_ = json.Unmarshal([]byte(parsed.Longitude), &lon)
					return GeoInfo{
						CountryCode: strings.ToUpper(parsed.CountryCode),
						Country:     strings.TrimSpace(parsed.Country),
						City:        strings.TrimSpace(parsed.City),
						Lat:         lat,
						Lon:         lon,
					}
				}
			}
		}
	}

	return GeoInfo{}
}
