package sysinfo

import (
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

// sharedCollector is a process-wide singleton so CPU/network/process deltas are tracked smoothly.
var sharedCollector = newCollector()

// Collect returns a fresh snapshot of host hardware, OS, CPU, memory, network, disk, and process stats.
func Collect() (*protocol.SysStats, error) {
	return sharedCollector.Collect()
}

type publicIPCache struct {
	mu       sync.Mutex
	ip       string
	fetched  bool
	fetching bool
}

var pubIP publicIPCache

func getCachedPublicIP() string {
	pubIP.mu.Lock()
	ip := pubIP.ip
	shouldFetch := !pubIP.fetched && !pubIP.fetching
	if shouldFetch {
		pubIP.fetching = true
	}
	pubIP.mu.Unlock()

	if shouldFetch {
		go fetchPublicIPAsync()
	}
	return ip
}

func fetchPublicIPAsync() {
	client := &http.Client{Timeout: 3 * time.Second}
	endpoints := []string{
		"https://api.ipify.org",
		"https://ifconfig.me/ip",
		"https://icanhazip.com",
	}
	var found string
	for _, url := range endpoints {
		req, err := http.NewRequest(http.MethodGet, url, nil)
		if err != nil {
			continue
		}
		req.Header.Set("User-Agent", "curl/8.0")
		resp, err := client.Do(req)
		if err != nil {
			continue
		}
		body, err := io.ReadAll(io.LimitReader(resp.Body, 128))
		_ = resp.Body.Close()
		if err != nil || resp.StatusCode != http.StatusOK {
			continue
		}
		cand := strings.TrimSpace(string(body))
		if len(cand) >= 7 && len(cand) <= 45 && !strings.ContainsAny(cand, " \t\r\n<>") {
			found = cand
			break
		}
	}
	pubIP.mu.Lock()
	if found != "" {
		pubIP.ip = found
	}
	pubIP.fetched = true
	pubIP.fetching = false
	pubIP.mu.Unlock()
}

// --- Pure parsers (unit-tested on all platforms) ---

func parseOSRelease(content string) string {
	var pretty, name, version string
	for _, rawLine := range strings.Split(content, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		eq := strings.IndexByte(line, '=')
		if eq <= 0 {
			continue
		}
		k := strings.TrimSpace(line[:eq])
		v := strings.Trim(strings.TrimSpace(line[eq+1:]), `"'`)
		switch k {
		case "PRETTY_NAME":
			pretty = v
		case "NAME":
			name = v
		case "VERSION":
			version = v
		}
	}
	if pretty != "" {
		return pretty
	}
	if name != "" && version != "" {
		return name + " " + version
	}
	return name
}

func parseCPUModel(content string) string {
	var model, hardware string
	for _, rawLine := range strings.Split(content, "\n") {
		colon := strings.IndexByte(rawLine, ':')
		if colon <= 0 {
			continue
		}
		k := strings.ToLower(strings.TrimSpace(rawLine[:colon]))
		v := strings.TrimSpace(rawLine[colon+1:])
		if v == "" {
			continue
		}
		switch k {
		case "model name", "cpu model", "processor":
			// Skip numeric "processor : 0" lines
			if k == "processor" {
				if _, err := strconv.Atoi(v); err == nil {
					continue
				}
			}
			if model == "" {
				model = v
			}
		case "hardware":
			if hardware == "" {
				hardware = v
			}
		}
	}
	if model != "" {
		return strings.Join(strings.Fields(model), " ")
	}
	if hardware != "" {
		return strings.Join(strings.Fields(hardware), " ")
	}
	return ""
}

type memSnapshot struct {
	Total     uint64
	Available uint64
	Used      uint64
	SwapTotal uint64
	SwapUsed  uint64
}

func parseMemInfo(content string) memSnapshot {
	vals := make(map[string]uint64, 12)
	for _, rawLine := range strings.Split(content, "\n") {
		colon := strings.IndexByte(rawLine, ':')
		if colon <= 0 {
			continue
		}
		k := strings.TrimSpace(rawLine[:colon])
		fields := strings.Fields(rawLine[colon+1:])
		if len(fields) == 0 {
			continue
		}
		n, err := strconv.ParseUint(fields[0], 10, 64)
		if err != nil {
			continue
		}
		// /proc/meminfo reports values in KiB
		vals[k] = n * 1024
	}
	total := vals["MemTotal"]
	avail, hasAvail := vals["MemAvailable"]
	if !hasAvail {
		avail = vals["MemFree"] + vals["Buffers"] + vals["Cached"]
	}
	if avail > total {
		avail = total
	}
	used := uint64(0)
	if total >= avail {
		used = total - avail
	}
	swapTotal := vals["SwapTotal"]
	swapFree := vals["SwapFree"]
	swapUsed := uint64(0)
	if swapTotal >= swapFree {
		swapUsed = swapTotal - swapFree
	}
	return memSnapshot{
		Total:     total,
		Available: avail,
		Used:      used,
		SwapTotal: swapTotal,
		SwapUsed:  swapUsed,
	}
}

type cpuSample struct {
	total uint64
	idle  uint64
}

func parseProcStatCPU(content string) (cpuSample, bool) {
	for _, rawLine := range strings.Split(content, "\n") {
		if !strings.HasPrefix(rawLine, "cpu ") {
			continue
		}
		fields := strings.Fields(rawLine)
		if len(fields) < 5 {
			return cpuSample{}, false
		}
		var nums []uint64
		for _, f := range fields[1:] {
			v, err := strconv.ParseUint(f, 10, 64)
			if err != nil {
				break
			}
			nums = append(nums, v)
		}
		if len(nums) < 4 {
			return cpuSample{}, false
		}
		var total uint64
		for _, v := range nums {
			total += v
		}
		idle := nums[3]
		if len(nums) > 4 {
			idle += nums[4] // iowait
		}
		return cpuSample{total: total, idle: idle}, true
	}
	return cpuSample{}, false
}

type netRawCounters struct {
	Name     string
	RxBytes  uint64
	TxBytes  uint64
	Medium   string
	LinkMbps int
}

func parseProcNetDev(content string) []netRawCounters {
	var out []netRawCounters
	for _, rawLine := range strings.Split(content, "\n") {
		colon := strings.IndexByte(rawLine, ':')
		if colon <= 0 {
			continue
		}
		name := strings.TrimSpace(rawLine[:colon])
		if name == "" || name == "lo" || strings.HasPrefix(name, "veth") {
			continue
		}
		fields := strings.Fields(rawLine[colon+1:])
		if len(fields) < 10 {
			continue
		}
		rx, err1 := strconv.ParseUint(fields[0], 10, 64)
		tx, err2 := strconv.ParseUint(fields[8], 10, 64)
		if err1 != nil || err2 != nil {
			continue
		}
		out = append(out, netRawCounters{Name: name, RxBytes: rx, TxBytes: tx})
	}
	return out
}

type procPIDStat struct {
	Comm     string
	CPUTicks uint64
	RSSPages uint64
}

// parseProcPIDStat parses a single /proc/<pid>/stat line, handling process names that contain spaces or parentheses.
func parseProcPIDStat(content string) (procPIDStat, bool) {
	openIdx := strings.IndexByte(content, '(')
	closeIdx := strings.LastIndexByte(content, ')')
	if openIdx < 0 || closeIdx <= openIdx || closeIdx+2 >= len(content) {
		return procPIDStat{}, false
	}
	comm := content[openIdx+1 : closeIdx]
	rest := strings.Fields(content[closeIdx+2:])
	// After "(comm) ":
	// rest[0] = state (field 3)
	// rest[11] = utime (field 14)
	// rest[12] = stime (field 15)
	// rest[21] = rss (field 24)
	if len(rest) < 22 {
		return procPIDStat{}, false
	}
	utime, _ := strconv.ParseUint(rest[11], 10, 64)
	stime, _ := strconv.ParseUint(rest[12], 10, 64)
	rss, _ := strconv.ParseUint(rest[21], 10, 64)
	return procPIDStat{
		Comm:     comm,
		CPUTicks: utime + stime,
		RSSPages: rss,
	}, true
}

func safeHostname() string {
	h, err := os.Hostname()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(h)
}
