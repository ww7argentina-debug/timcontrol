//go:build darwin

package sysinfo

import (
	"math"
	"net"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

type darwinNetPrev struct {
	rx uint64
	tx uint64
	at time.Time
}

type collector struct {
	mu           sync.Mutex
	staticLoaded bool
	osPretty     string
	kernel       string
	cpuModel     string
	memTotal     uint64
	bootSec      int64
	prevNet      map[string]darwinNetPrev
}

func newCollector() *collector {
	return &collector{
		prevNet: make(map[string]darwinNetPrev),
	}
}

func runDarwinCmd(name string, args ...string) string {
	out, err := exec.Command(name, args...).Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func (c *collector) ensureStaticLocked() {
	if c.staticLoaded {
		return
	}
	c.staticLoaded = true

	c.osPretty = parseDarwinSwVers(runDarwinCmd("sw_vers"))
	if k, err := syscall.Sysctl("kern.osrelease"); err == nil && k != "" {
		c.kernel = "Darwin " + strings.TrimRight(k, "\x00")
	}
	if model, err := syscall.Sysctl("machdep.cpu.brand_string"); err == nil && model != "" {
		c.cpuModel = strings.TrimSpace(strings.TrimRight(model, "\x00"))
	}
	if c.cpuModel == "" {
		c.cpuModel = runDarwinCmd("sysctl", "-n", "machdep.cpu.brand_string")
	}
	if c.cpuModel == "" {
		if runtime.GOARCH == "arm64" {
			c.cpuModel = "Apple Silicon"
		} else {
			c.cpuModel = strings.ToUpper(runtime.GOARCH) + " Mac"
		}
	}
	if memStr := runDarwinCmd("sysctl", "-n", "hw.memsize"); memStr != "" {
		if n, err := strconv.ParseUint(memStr, 10, 64); err == nil {
			c.memTotal = n
		}
	}
	if bootStr := runDarwinCmd("sysctl", "-n", "kern.boottime"); bootStr != "" {
		// "{ sec = 1712345678, usec = 0 } ..."
		if idx := strings.Index(bootStr, "sec = "); idx >= 0 {
			rest := bootStr[idx+len("sec = "):]
			if comma := strings.IndexAny(rest, ", }"); comma > 0 {
				if sec, err := strconv.ParseInt(strings.TrimSpace(rest[:comma]), 10, 64); err == nil {
					c.bootSec = sec
				}
			}
		}
	}
}

func darwinRound2(v float64) float64 {
	return math.Round(v*100) / 100
}

func darwinNicPriority(name string) int {
	switch {
	case name == "en0":
		return 0
	case strings.HasPrefix(name, "en"):
		return 1
	case strings.HasPrefix(name, "bridge"):
		return 3
	default:
		return 5
	}
}

func collectDarwinInterfaceIPs() (map[string][]string, []string) {
	byIf := make(map[string][]string)
	var primary []string
	ifaces, err := net.Interfaces()
	if err != nil {
		return byIf, primary
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			ipNet, ok := a.(*net.IPNet)
			if !ok || ipNet.IP == nil || ipNet.IP.IsLoopback() || ipNet.IP.IsLinkLocalUnicast() {
				continue
			}
			s := ipNet.IP.String()
			byIf[iface.Name] = append(byIf[iface.Name], s)
			if ip4 := ipNet.IP.To4(); ip4 != nil {
				primary = append(primary, s)
			}
		}
	}
	return byIf, primary
}

func collectDarwinDisks() []protocol.SysDiskMount {
	var st syscall.Statfs_t
	if err := syscall.Statfs("/", &st); err != nil {
		return nil
	}
	bsize := uint64(st.Bsize)
	total := st.Blocks * bsize
	avail := st.Bavail * bsize
	if total == 0 {
		return nil
	}
	used := uint64(0)
	if total >= avail {
		used = total - avail
	}
	pct := darwinRound2(float64(used) * 100.0 / float64(total))
	return []protocol.SysDiskMount{{
		Mount:      "/",
		FSType:     "apfs",
		TotalBytes: total,
		UsedBytes:  used,
		AvailBytes: avail,
		UsedPct:    pct,
	}}
}

func collectDarwinTopProcesses(memTotal uint64, limit int) []protocol.SysProcess {
	out := runDarwinCmd("ps", "-axo", "pid=,%cpu=,rss=,comm=")
	if out == "" {
		return nil
	}
	var procs []protocol.SysProcess
	for _, raw := range strings.Split(out, "\n") {
		fields := strings.Fields(raw)
		if len(fields) < 4 {
			continue
		}
		pid, err := strconv.Atoi(fields[0])
		if err != nil || pid <= 0 {
			continue
		}
		cpuPct, _ := strconv.ParseFloat(fields[1], 64)
		rssKB, _ := strconv.ParseUint(fields[2], 10, 64)
		rssBytes := rssKB * 1024
		fullCmd := strings.Join(fields[3:], " ")
		comm := filepath.Base(fullCmd)
		var memPct float64
		if memTotal > 0 {
			memPct = darwinRound2(float64(rssBytes) * 100.0 / float64(memTotal))
		}
		procs = append(procs, protocol.SysProcess{
			PID:      pid,
			Name:     comm,
			Cmd:      fullCmd,
			CPUPct:   darwinRound2(cpuPct),
			MemPct:   memPct,
			MemBytes: rssBytes,
		})
	}
	sort.Slice(procs, func(i, j int) bool {
		if procs[i].CPUPct != procs[j].CPUPct {
			return procs[i].CPUPct > procs[j].CPUPct
		}
		return procs[i].MemBytes > procs[j].MemBytes
	})
	if len(procs) > limit {
		procs = procs[:limit]
	}
	return procs
}

func (c *collector) Collect() (*protocol.SysStats, error) {
	c.mu.Lock()
	defer c.mu.Unlock()

	c.ensureStaticLocked()
	now := time.Now()

	cpuPct := 0.0
	if pct, ok := parseDarwinTopCPU(runDarwinCmd("top", "-l", "1", "-n", "0")); ok {
		cpuPct = darwinRound2(pct)
	}
	l1, l5, l15 := parseDarwinLoadAvg(runDarwinCmd("sysctl", "-n", "vm.loadavg"))

	var uptimeSec uint64
	if c.bootSec > 0 && now.Unix() > c.bootSec {
		uptimeSec = uint64(now.Unix() - c.bootSec)
	}

	mem := parseDarwinVMStat(runDarwinCmd("vm_stat"), c.memTotal)
	swapTotal, swapUsed := parseDarwinSwapUsage(runDarwinCmd("sysctl", "-n", "vm.swapusage"))
	memPct := 0.0
	if mem.Total > 0 {
		memPct = darwinRound2(float64(mem.Used) * 100.0 / float64(mem.Total))
	}
	swapPct := 0.0
	if swapTotal > 0 {
		swapPct = darwinRound2(float64(swapUsed) * 100.0 / float64(swapTotal))
	}

	ifIPs, primaryIPs := collectDarwinInterfaceIPs()
	raws := parseDarwinNetstatIBN(runDarwinCmd("netstat", "-ibn"))
	sharedTraffic.RecordSamples(raws, now)
	netIfaces := make([]protocol.SysNetInterface, 0, len(raws))
	for _, r := range raws {
		var rxRate, txRate float64
		if prev, ok := c.prevNet[r.Name]; ok {
			dt := now.Sub(prev.at).Seconds()
			if dt > 0.05 {
				if r.RxBytes >= prev.rx {
					rxRate = float64(r.RxBytes-prev.rx) / dt
				}
				if r.TxBytes >= prev.tx {
					txRate = float64(r.TxBytes-prev.tx) / dt
				}
			}
		}
		c.prevNet[r.Name] = darwinNetPrev{rx: r.RxBytes, tx: r.TxBytes, at: now}
		netIfaces = append(netIfaces, protocol.SysNetInterface{
			Name:        r.Name,
			RxBytes:     r.RxBytes,
			TxBytes:     r.TxBytes,
			RxBytesRate: rxRate,
			TxBytesRate: txRate,
			IPs:         ifIPs[r.Name],
		})
	}
	sort.Slice(netIfaces, func(i, j int) bool {
		pi := darwinNicPriority(netIfaces[i].Name)
		pj := darwinNicPriority(netIfaces[j].Name)
		if pi != pj {
			return pi < pj
		}
		return (netIfaces[i].RxBytes + netIfaces[i].TxBytes) > (netIfaces[j].RxBytes + netIfaces[j].TxBytes)
	})

	orderedNames := make([]string, 0, len(netIfaces))
	for _, n := range netIfaces {
		orderedNames = append(orderedNames, n.Name)
	}
	trafficSnap := sharedTraffic.Snapshot(now, orderedNames)

	return &protocol.SysStats{
		Hostname:      safeHostname(),
		OSPretty:      c.osPretty,
		Kernel:        c.kernel,
		Arch:          runtime.GOARCH,
		CPUModel:      c.cpuModel,
		CPUCores:      runtime.NumCPU(),
		CPUPct:        cpuPct,
		Load1:         darwinRound2(l1),
		Load5:         darwinRound2(l5),
		Load15:        darwinRound2(l15),
		UptimeSec:     uptimeSec,
		MemTotal:      mem.Total,
		MemUsed:       mem.Used,
		MemAvail:      mem.Available,
		MemPct:        memPct,
		SwapTotal:     swapTotal,
		SwapUsed:      swapUsed,
		SwapPct:       swapPct,
		PublicIP:      getCachedPublicIP(),
		PrimaryIPs:    primaryIPs,
		NetInterfaces: netIfaces,
		Disks:         collectDarwinDisks(),
		Processes:     collectDarwinTopProcesses(mem.Total, 15),
		Traffic:       trafficSnap,
		SampledAt:     now.Unix(),
	}, nil
}
