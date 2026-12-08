//go:build linux

package sysinfo

import (
	"net"
	"os"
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

type netPrev struct {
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

	hasPrevCPU   bool
	prevCPU      cpuSample
	prevProcTick map[int]uint64
	prevNet      map[string]netPrev
}

func newCollector() *collector {
	return &collector{
		prevProcTick: make(map[int]uint64),
		prevNet:      make(map[string]netPrev),
	}
}

func parseUnraidVersion(raw string) string {
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "version=") {
			val := strings.Trim(strings.TrimPrefix(line, "version="), `"' `)
			if val != "" {
				return "Unraid " + val
			}
		}
	}
	return ""
}

func (c *collector) ensureStaticLocked() {
	if c.staticLoaded {
		return
	}
	c.staticLoaded = true

	if b, err := os.ReadFile("/etc/unraid-version"); err == nil {
		if uv := parseUnraidVersion(string(b)); uv != "" {
			c.osPretty = uv
		}
	}
	if c.osPretty == "" {
		if b, err := os.ReadFile("/etc/os-release"); err == nil {
			c.osPretty = parseOSRelease(string(b))
		}
	}
	if c.osPretty == "" {
		c.osPretty = "Linux"
	}

	if b, err := os.ReadFile("/proc/sys/kernel/osrelease"); err == nil {
		c.kernel = strings.TrimSpace(string(b))
	}

	if b, err := os.ReadFile("/proc/cpuinfo"); err == nil {
		c.cpuModel = parseCPUModel(string(b))
	}
	if c.cpuModel == "" {
		if b, err := os.ReadFile("/proc/device-tree/model"); err == nil {
			c.cpuModel = strings.TrimSpace(strings.TrimRight(string(b), "\x00"))
		}
	}
	if c.cpuModel == "" {
		c.cpuModel = strings.ToUpper(runtime.GOARCH) + " CPU"
	}
}

func (c *collector) Collect() (*protocol.SysStats, error) {
	c.mu.Lock()
	defer c.mu.Unlock()

	c.ensureStaticLocked()
	now := time.Now()

	// 1. CPU % (delta from previous /proc/stat; on very first call take a quick 120ms delta)
	var cpuPct float64
	var cpuDeltaTotal uint64
	curCPU, hasCurCPU := readProcStatCPU()
	if hasCurCPU {
		if !c.hasPrevCPU {
			c.prevCPU = curCPU
			c.hasPrevCPU = true
			// Quick 120ms sample so even the first snapshot shows real CPU utilization
			c.mu.Unlock()
			time.Sleep(120 * time.Millisecond)
			c.mu.Lock()
			if second, ok := readProcStatCPU(); ok {
				curCPU = second
			}
		}
		if curCPU.total > c.prevCPU.total {
			cpuDeltaTotal = curCPU.total - c.prevCPU.total
			idleDelta := uint64(0)
			if curCPU.idle >= c.prevCPU.idle {
				idleDelta = curCPU.idle - c.prevCPU.idle
			}
			if cpuDeltaTotal > 0 {
				busy := float64(cpuDeltaTotal-idleDelta) / float64(cpuDeltaTotal) * 100.0
				if busy < 0 {
					busy = 0
				}
				if busy > 100 {
					busy = 100
				}
				cpuPct = round1(busy)
			}
		}
		c.prevCPU = curCPU
	}

	// 2. Memory & Swap
	var mem memSnapshot
	if b, err := os.ReadFile("/proc/meminfo"); err == nil {
		mem = parseMemInfo(string(b))
	}
	memPct := 0.0
	if mem.Total > 0 {
		memPct = round1(float64(mem.Used) / float64(mem.Total) * 100.0)
	}
	swapPct := 0.0
	if mem.SwapTotal > 0 {
		swapPct = round1(float64(mem.SwapUsed) / float64(mem.SwapTotal) * 100.0)
	}

	// 3. Uptime & Loadavg
	var uptimeSec uint64
	if b, err := os.ReadFile("/proc/uptime"); err == nil {
		fields := strings.Fields(string(b))
		if len(fields) > 0 {
			if f, err := strconv.ParseFloat(fields[0], 64); err == nil && f >= 0 {
				uptimeSec = uint64(f)
			}
		}
	}
	var load1, load5, load15 float64
	if b, err := os.ReadFile("/proc/loadavg"); err == nil {
		fields := strings.Fields(string(b))
		if len(fields) >= 3 {
			load1, _ = strconv.ParseFloat(fields[0], 64)
			load5, _ = strconv.ParseFloat(fields[1], 64)
			load15, _ = strconv.ParseFloat(fields[2], 64)
		}
	}

	// 4. Network interfaces & live rates
	ifIPs, primaryIPs := collectInterfaceIPs()
	var netIfaces []protocol.SysNetInterface
	if b, err := os.ReadFile("/proc/net/dev"); err == nil {
		raws := parseProcNetDev(string(b))
		sharedTraffic.RecordSamples(raws, now)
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
			c.prevNet[r.Name] = netPrev{rx: r.RxBytes, tx: r.TxBytes, at: now}
			medium, linkMbps := detectLinuxNICMedium(r.Name)
			netIfaces = append(netIfaces, protocol.SysNetInterface{
				Name:        r.Name,
				RxBytes:     r.RxBytes,
				TxBytes:     r.TxBytes,
				RxBytesRate: rxRate,
				TxBytesRate: txRate,
				IPs:         ifIPs[r.Name],
				Medium:      medium,
				LinkMbps:    linkMbps,
			})
		}
		sort.Slice(netIfaces, func(i, j int) bool {
			pi := nicPriority(netIfaces[i].Name)
			pj := nicPriority(netIfaces[j].Name)
			if pi != pj {
				return pi < pj
			}
			return (netIfaces[i].RxBytes + netIfaces[i].TxBytes) > (netIfaces[j].RxBytes + netIfaces[j].TxBytes)
		})
	}

	orderedNicNames := make([]string, 0, len(netIfaces))
	for _, n := range netIfaces {
		orderedNicNames = append(orderedNicNames, n.Name)
	}
	trafficSnap := sharedTraffic.Snapshot(now, orderedNicNames)

	// 5. Disk mounts
	disks := collectDiskMounts()

	// 6. Top processes
	procs, nextProcTick := collectTopProcesses(c.prevProcTick, cpuDeltaTotal, mem.Total, runtime.NumCPU(), 15)
	c.prevProcTick = nextProcTick

	return &protocol.SysStats{
		Hostname:      safeHostname(),
		OSPretty:      c.osPretty,
		Kernel:        c.kernel,
		Arch:          runtime.GOARCH,
		CPUModel:      c.cpuModel,
		CPUCores:      runtime.NumCPU(),
		CPUPct:        cpuPct,
		Load1:         round2(load1),
		Load5:         round2(load5),
		Load15:        round2(load15),
		UptimeSec:     uptimeSec,
		MemTotal:      mem.Total,
		MemUsed:       mem.Used,
		MemAvail:      mem.Available,
		MemPct:        memPct,
		SwapTotal:     mem.SwapTotal,
		SwapUsed:      mem.SwapUsed,
		SwapPct:       swapPct,
		PublicIP:      getCachedPublicIP(),
		PrimaryIPs:    primaryIPs,
		NetInterfaces: netIfaces,
		Disks:         disks,
		Processes:     procs,
		Traffic:       trafficSnap,
		SampledAt:     now.Unix(),
	}, nil
}

func readProcStatCPU() (cpuSample, bool) {
	b, err := os.ReadFile("/proc/stat")
	if err != nil {
		return cpuSample{}, false
	}
	return parseProcStatCPU(string(b))
}

func detectLinuxNICMedium(name string) (string, int) {
	base := filepath.Join("/sys/class/net", name)
	medium := ""
	if _, err := os.Stat(filepath.Join(base, "wireless")); err == nil {
		medium = "wifi"
	} else if _, err := os.Stat(filepath.Join(base, "phy80211")); err == nil {
		medium = "wifi"
	} else if strings.HasPrefix(name, "wlan") || strings.HasPrefix(name, "wlp") {
		medium = "wifi"
	} else if !strings.HasPrefix(name, "wg") &&
		!strings.HasPrefix(name, "tailscale") &&
		!strings.HasPrefix(name, "tun") &&
		!strings.HasPrefix(name, "docker") &&
		!strings.HasPrefix(name, "br-") &&
		!strings.HasPrefix(name, "virbr") &&
		!strings.HasPrefix(name, "veth") {
		if tb, err := os.ReadFile(filepath.Join(base, "type")); err == nil && strings.TrimSpace(string(tb)) == "1" {
			medium = "ethernet"
		} else if strings.HasPrefix(name, "eth") || strings.HasPrefix(name, "ens") || strings.HasPrefix(name, "enp") || strings.HasPrefix(name, "eno") {
			medium = "ethernet"
		}
	}

	var linkMbps int
	if sb, err := os.ReadFile(filepath.Join(base, "speed")); err == nil {
		if v, err := strconv.Atoi(strings.TrimSpace(string(sb))); err == nil && v > 0 && v < 1_000_000 {
			linkMbps = v
		}
	}
	return medium, linkMbps
}

func nicPriority(name string) int {
	switch {
	case name == "br0", strings.HasPrefix(name, "bond"),
		strings.HasPrefix(name, "eth"), strings.HasPrefix(name, "ens"), strings.HasPrefix(name, "enp"), strings.HasPrefix(name, "eno"):
		return 0
	case strings.HasPrefix(name, "wlan"), strings.HasPrefix(name, "wlp"):
		return 1
	case strings.HasPrefix(name, "wg"), strings.HasPrefix(name, "tailscale"), strings.HasPrefix(name, "tun"):
		return 2
	case strings.HasPrefix(name, "docker"), strings.HasPrefix(name, "br-"), strings.HasPrefix(name, "virbr"):
		return 4
	default:
		return 3
	}
}

func collectInterfaceIPs() (map[string][]string, []string) {
	byName := make(map[string][]string)
	var primary []string
	ifaces, err := net.Interfaces()
	if err != nil {
		return byName, primary
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagLoopback != 0 || iface.Flags&net.FlagUp == 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			var ip net.IP
			switch v := a.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if ip == nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() {
				continue
			}
			if v4 := ip.To4(); v4 != nil {
				s := v4.String()
				byName[iface.Name] = append(byName[iface.Name], s)
				if nicPriority(iface.Name) <= 1 {
					primary = append(primary, s)
				}
			}
		}
	}
	return byName, primary
}

var ignoredFSTypes = map[string]bool{
	"proc": true, "sysfs": true, "devpts": true, "cgroup": true, "cgroup2": true,
	"pstore": true, "securityfs": true, "debugfs": true, "tracefs": true,
	"configfs": true, "fusectl": true, "mqueue": true, "hugetlbfs": true,
	"autofs": true, "binfmt_misc": true, "nsfs": true, "efivarfs": true,
	"bpf": true, "rpc_pipefs": true, "overlay": true, "squashfs": true,
	"ramfs": true, "fuse.lxcfs": true, "fuse.portal": true,
}

func collectDiskMounts() []protocol.SysDiskMount {
	b, err := os.ReadFile("/proc/mounts")
	if err != nil {
		return nil
	}
	seenMount := make(map[string]bool)
	seenDev := make(map[string]bool)
	var disks []protocol.SysDiskMount

	for _, line := range strings.Split(string(b), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 3 {
			continue
		}
		dev, mount, fsType := fields[0], fields[1], fields[2]
		if ignoredFSTypes[fsType] {
			continue
		}
		if strings.HasPrefix(mount, "/snap/") || strings.HasPrefix(mount, "/proc") || strings.HasPrefix(mount, "/sys") || mount == "/mnt/user0" {
			continue
		}
		// Skip noisy per-user tmpfs mounts unless root/boot/shm/run
		if (fsType == "tmpfs" || fsType == "devtmpfs") && mount != "/run" && mount != "/dev/shm" && !strings.HasPrefix(mount, "/run/user/") {
			continue
		}
		if seenMount[mount] {
			continue
		}
		// Deduplicate bind mounts pointing to the same real block device (except keeping "/")
		if strings.HasPrefix(dev, "/dev/") && seenDev[dev] && mount != "/" {
			continue
		}
		var st syscall.Statfs_t
		if err := syscall.Statfs(mount, &st); err != nil {
			continue
		}
		total := st.Blocks * uint64(st.Bsize)
		if total == 0 {
			continue
		}
		avail := st.Bavail * uint64(st.Bsize)
		free := st.Bfree * uint64(st.Bsize)
		used := uint64(0)
		if total >= free {
			used = total - free
		}
		usedPct := round1(float64(used) / float64(total) * 100.0)
		seenMount[mount] = true
		if strings.HasPrefix(dev, "/dev/") {
			seenDev[dev] = true
		}
		disks = append(disks, protocol.SysDiskMount{
			Mount:      mount,
			Device:     dev,
			FSType:     fsType,
			TotalBytes: total,
			UsedBytes:  used,
			AvailBytes: avail,
			UsedPct:    usedPct,
		})
	}

	sort.Slice(disks, func(i, j int) bool {
		ri := diskRank(disks[i])
		rj := diskRank(disks[j])
		if ri != rj {
			return ri < rj
		}
		return disks[i].Mount < disks[j].Mount
	})
	if len(disks) > 10 {
		disks = disks[:10]
	}
	return disks
}

func diskRank(d protocol.SysDiskMount) int {
	// On Unraid OS, "/" is RAM rootfs whereas "/mnt/user" is the real Storage Array!
	if _, err := os.Stat("/etc/unraid-version"); err == nil {
		if d.Mount == "/mnt/user" {
			return 0
		}
		if d.Mount == "/mnt/cache" {
			return 1
		}
		if d.Mount == "/boot" || strings.HasPrefix(d.Mount, "/mnt/disk") {
			return 2
		}
	}
	if d.Mount == "/" {
		return 0
	}
	if strings.HasPrefix(d.Device, "/dev/") {
		return 1
	}
	if d.Mount == "/dev/shm" || d.Mount == "/run" {
		return 2
	}
	return 3
}

func collectTopProcesses(
	prevTicks map[int]uint64,
	cpuDeltaTotal uint64,
	memTotal uint64,
	numCPU int,
	limit int,
) ([]protocol.SysProcess, map[int]uint64) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, prevTicks
	}
	pageSize := uint64(os.Getpagesize())
	if numCPU <= 0 {
		numCPU = 1
	}
	nextTicks := make(map[int]uint64, len(entries))
	procs := make([]protocol.SysProcess, 0, 128)

	for _, ent := range entries {
		if !ent.IsDir() {
			continue
		}
		pid, err := strconv.Atoi(ent.Name())
		if err != nil || pid <= 0 {
			continue
		}
		statBytes, err := os.ReadFile(filepath.Join("/proc", ent.Name(), "stat"))
		if err != nil {
			continue
		}
		ps, ok := parseProcPIDStat(string(statBytes))
		if !ok {
			continue
		}
		nextTicks[pid] = ps.CPUTicks

		var cpuPct float64
		if cpuDeltaTotal > 0 {
			if prev, exists := prevTicks[pid]; exists && ps.CPUTicks >= prev {
				delta := ps.CPUTicks - prev
				cpuPct = round1(float64(delta) / float64(cpuDeltaTotal) * 100.0 * float64(numCPU))
			}
		}
		memBytes := ps.RSSPages * pageSize
		memPct := 0.0
		if memTotal > 0 {
			memPct = round1(float64(memBytes) / float64(memTotal) * 100.0)
		}

		// Skip idle kernel threads with 0 memory & 0 CPU to keep the process list relevant
		if memBytes == 0 && cpuPct == 0 {
			continue
		}

		cmd := ps.Comm
		if rawCmd, err := os.ReadFile(filepath.Join("/proc", ent.Name(), "cmdline")); err == nil && len(rawCmd) > 0 {
			parts := strings.Split(strings.TrimRight(string(rawCmd), "\x00"), "\x00")
			joined := strings.TrimSpace(strings.Join(parts, " "))
			if joined != "" {
				if len(joined) > 160 {
					joined = joined[:160]
				}
				cmd = joined
			}
		}

		procs = append(procs, protocol.SysProcess{
			PID:      pid,
			Name:     ps.Comm,
			Cmd:      cmd,
			CPUPct:   cpuPct,
			MemBytes: memBytes,
			MemPct:   memPct,
		})
	}

	sort.Slice(procs, func(i, j int) bool {
		if procs[i].CPUPct != procs[j].CPUPct {
			return procs[i].CPUPct > procs[j].CPUPct
		}
		if procs[i].MemBytes != procs[j].MemBytes {
			return procs[i].MemBytes > procs[j].MemBytes
		}
		return procs[i].PID < procs[j].PID
	})
	if len(procs) > limit {
		procs = procs[:limit]
	}
	return procs, nextTicks
}

func round1(v float64) float64 {
	return float64(int(v*10+0.5)) / 10.0
}

func round2(v float64) float64 {
	return float64(int(v*100+0.5)) / 100.0
}
