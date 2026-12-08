//go:build windows

package sysinfo

import (
	"fmt"
	"math"
	"net"
	"runtime"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
	"golang.org/x/sys/windows"
)

var (
	modKernel32          = windows.NewLazySystemDLL("kernel32.dll")
	modIphlpapi          = windows.NewLazySystemDLL("iphlpapi.dll")
	modNtdll             = windows.NewLazySystemDLL("ntdll.dll")
	procGetSystemTimes   = modKernel32.NewProc("GetSystemTimes")
	procGlobalMemStatus  = modKernel32.NewProc("GlobalMemoryStatusEx")
	procGetTickCount64   = modKernel32.NewProc("GetTickCount64")
	procGetLogicalDrives = modKernel32.NewProc("GetLogicalDrives")
	procGetDriveTypeW    = modKernel32.NewProc("GetDriveTypeW")
	procGetDiskFreeExW   = modKernel32.NewProc("GetDiskFreeSpaceExW")
	procGetIfTable2      = modIphlpapi.NewProc("GetIfTable2")
	procFreeMibTable     = modIphlpapi.NewProc("FreeMibTable")
	procRtlGetVersion    = modNtdll.NewProc("RtlGetVersion")
)

type memoryStatusEx struct {
	Length               uint32
	MemoryLoad           uint32
	TotalPhys            uint64
	AvailPhys            uint64
	TotalPageFile        uint64
	AvailPageFile        uint64
	TotalVirtual         uint64
	AvailVirtual         uint64
	AvailExtendedVirtual uint64
}

type rtlOSVersionInfoW struct {
	OSVersionInfoSize uint32
	MajorVersion      uint32
	MinorVersion      uint32
	BuildNumber       uint32
	PlatformId        uint32
	CSDVersion        [128]uint16
}

// mibIfRow2 mirrors Windows SDK MIB_IF_ROW2 (64-bit layout, 1352 bytes).
type mibIfRow2 struct {
	InterfaceLuid               uint64
	InterfaceIndex              uint32
	InterfaceGuid               [16]byte
	Alias                       [257]uint16
	Description                 [257]uint16
	PhysicalAddressLength       uint32
	PhysicalAddress             [32]byte
	PermanentPhysicalAddress    [32]byte
	Mtu                         uint32
	Type                        uint32
	TunnelType                  uint32
	MediaType                   uint32
	PhysicalMediumType          uint32
	AccessType                  uint32
	DirectionType               uint32
	InterfaceAndOperStatusFlags byte
	_                           [3]byte
	OperStatus                  uint32
	AdminStatus                 uint32
	MediaConnectState           uint32
	NetworkGuid                 [16]byte
	ConnectionType              uint32
	_                           uint32
	TransmitLinkSpeed           uint64
	ReceiveLinkSpeed            uint64
	InOctets                    uint64
	InUcastPkts                 uint64
	InNUcastPkts                uint64
	InDiscards                  uint64
	InErrors                    uint64
	InUnknownProtos             uint64
	InUcastOctets               uint64
	InMulticastOctets           uint64
	InBroadcastOctets           uint64
	OutOctets                   uint64
	OutUcastPkts                uint64
	OutNUcastPkts               uint64
	OutDiscards                 uint64
	OutErrors                   uint64
	OutUcastOctets              uint64
	OutMulticastOctets          uint64
	OutBroadcastOctets          uint64
	OutQLen                     uint64
}

type mibIfTable2 struct {
	NumEntries uint32
	_          uint32
	Table      [1]mibIfRow2
}

type winNetPrev struct {
	rx uint64
	tx uint64
	at time.Time
}

type collector struct {
	mu           sync.Mutex
	staticLoaded bool
	osPretty     string
	kernel       string

	hasPrevCPU bool
	prevIdle   uint64
	prevKernel uint64
	prevUser   uint64

	prevNet map[string]winNetPrev
}

func newCollector() *collector {
	return &collector{
		prevNet: make(map[string]winNetPrev),
	}
}

func filetimeToUint64(ft windows.Filetime) uint64 {
	return (uint64(ft.HighDateTime) << 32) | uint64(ft.LowDateTime)
}

func readWinCPU() (idle, kernel, user uint64, ok bool) {
	var ftIdle, ftKernel, ftUser windows.Filetime
	r1, _, _ := procGetSystemTimes.Call(
		uintptr(unsafe.Pointer(&ftIdle)),
		uintptr(unsafe.Pointer(&ftKernel)),
		uintptr(unsafe.Pointer(&ftUser)),
	)
	if r1 == 0 {
		return 0, 0, 0, false
	}
	return filetimeToUint64(ftIdle), filetimeToUint64(ftKernel), filetimeToUint64(ftUser), true
}

func (c *collector) ensureStaticLocked() {
	if c.staticLoaded {
		return
	}
	c.staticLoaded = true
	var info rtlOSVersionInfoW
	info.OSVersionInfoSize = uint32(unsafe.Sizeof(info))
	if r1, _, _ := procRtlGetVersion.Call(uintptr(unsafe.Pointer(&info))); r1 == 0 && info.MajorVersion > 0 {
		if info.MajorVersion == 10 && info.BuildNumber >= 22000 {
			c.osPretty = "Windows 11"
		} else if info.MajorVersion == 10 {
			c.osPretty = "Windows 10"
		} else {
			c.osPretty = fmt.Sprintf("Windows %d.%d", info.MajorVersion, info.MinorVersion)
		}
		c.kernel = fmt.Sprintf("Build %d", info.BuildNumber)
	} else {
		c.osPretty = "Windows"
	}
}

func round1Win(v float64) float64 {
	return math.Round(v*10) / 10
}

func collectWinDisks() []protocol.SysDiskMount {
	r1, _, _ := procGetLogicalDrives.Call()
	mask := uint32(r1)
	if mask == 0 {
		return nil
	}
	var out []protocol.SysDiskMount
	for i := 0; i < 26; i++ {
		if (mask & (1 << uint(i))) == 0 {
			continue
		}
		root := fmt.Sprintf("%c:\\", 'A'+i)
		ptr, err := syscall.UTF16PtrFromString(root)
		if err != nil {
			continue
		}
		dtype, _, _ := procGetDriveTypeW.Call(uintptr(unsafe.Pointer(ptr)))
		if dtype != 3 { // DRIVE_FIXED
			continue
		}
		var freeAvail, totalBytes, totalFree uint64
		ok, _, _ := procGetDiskFreeExW.Call(
			uintptr(unsafe.Pointer(ptr)),
			uintptr(unsafe.Pointer(&freeAvail)),
			uintptr(unsafe.Pointer(&totalBytes)),
			uintptr(unsafe.Pointer(&totalFree)),
		)
		if ok == 0 || totalBytes == 0 {
			continue
		}
		used := uint64(0)
		if totalBytes > totalFree {
			used = totalBytes - totalFree
		}
		pct := round1Win(float64(used) / float64(totalBytes) * 100.0)
		out = append(out, protocol.SysDiskMount{
			Mount:      strings.TrimSuffix(root, "\\"),
			TotalBytes: totalBytes,
			UsedBytes:  used,
			AvailBytes: freeAvail,
			UsedPct:    pct,
		})
	}
	return out
}

func isVirtualWinAdapter(desc, alias string) bool {
	low := strings.ToLower(desc + " " + alias)
	for _, bad := range []string{
		"loopback", "teredo", "isatap", "6to4", "miniport", "kernel debug",
		"wintun", "wireguard", "tailscale", "zerotier", "vmware", "virtualbox",
		"hyper-v virtual switch", "vethernet", "bluetooth", "npcap", "filter", "qos",
	} {
		if strings.Contains(low, bad) {
			return true
		}
	}
	return false
}

func collectWinNetRaw() []netRawCounters {
	var tablePtr uintptr
	r1, _, _ := procGetIfTable2.Call(uintptr(unsafe.Pointer(&tablePtr)))
	if r1 != 0 || tablePtr == 0 {
		return nil
	}
	defer procFreeMibTable.Call(tablePtr)

	hdr := (*mibIfTable2)(unsafe.Pointer(tablePtr))
	count := int(hdr.NumEntries)
	if count <= 0 || count > 4096 {
		return nil
	}
	rows := unsafe.Slice(&hdr.Table[0], count)

	type candidate struct {
		name     string
		rx       uint64
		tx       uint64
		medium   string
		linkMbps int
		score    int
	}
	var cands []candidate
	for i := range rows {
		row := &rows[i]
		// OperStatus == 1 (IfOperStatusUp); Type 6 = Ethernet, 71 = IEEE80211 Wi-Fi
		if row.OperStatus != 1 {
			continue
		}
		if row.Type != 6 && row.Type != 71 {
			continue
		}
		// Skip software/virtual/filter adapters; prefer hardware adapters (bit 0 of InterfaceAndOperStatusFlags)
		alias := windows.UTF16ToString(row.Alias[:])
		desc := windows.UTF16ToString(row.Description[:])
		if isVirtualWinAdapter(desc, alias) {
			continue
		}
		name := strings.TrimSpace(alias)
		if name == "" {
			name = strings.TrimSpace(desc)
		}
		if name == "" {
			continue
		}
		if row.InOctets == 0 && row.OutOctets == 0 {
			continue
		}
		medium := "ethernet"
		if row.Type == 71 || row.PhysicalMediumType == 1 || row.PhysicalMediumType == 9 {
			medium = "wifi"
		}
		var linkMbps int
		speedBps := row.TransmitLinkSpeed
		if speedBps == 0 || speedBps >= 1_000_000_000_000 {
			speedBps = row.ReceiveLinkSpeed
		}
		if speedBps >= 1_000_000 && speedBps < 1_000_000_000_000 {
			linkMbps = int(speedBps / 1_000_000)
		}
		score := 0
		if (row.InterfaceAndOperStatusFlags & 0x01) != 0 {
			score += 10 // HardwareInterface
		}
		if medium == "ethernet" {
			score += 5 // Ethernet over Wi-Fi
		}
		cands = append(cands, candidate{
			name:     name,
			rx:       row.InOctets,
			tx:       row.OutOctets,
			medium:   medium,
			linkMbps: linkMbps,
			score:    score,
		})
	}
	sort.Slice(cands, func(i, j int) bool {
		if cands[i].score != cands[j].score {
			return cands[i].score > cands[j].score
		}
		return (cands[i].rx + cands[i].tx) > (cands[j].rx + cands[j].tx)
	})
	out := make([]netRawCounters, 0, len(cands))
	seen := make(map[string]struct{}, len(cands))
	for _, c := range cands {
		if _, dup := seen[c.name]; dup {
			continue
		}
		seen[c.name] = struct{}{}
		out = append(out, netRawCounters{
			Name:     c.name,
			RxBytes:  c.rx,
			TxBytes:  c.tx,
			Medium:   c.medium,
			LinkMbps: c.linkMbps,
		})
	}
	return out
}

func (c *collector) Collect() (*protocol.SysStats, error) {
	c.mu.Lock()
	defer c.mu.Unlock()

	c.ensureStaticLocked()
	now := time.Now()

	// 1. CPU %
	var cpuPct float64
	if idle, kernel, user, ok := readWinCPU(); ok {
		if !c.hasPrevCPU {
			c.prevIdle, c.prevKernel, c.prevUser = idle, kernel, user
			c.hasPrevCPU = true
			c.mu.Unlock()
			time.Sleep(120 * time.Millisecond)
			c.mu.Lock()
			if i2, k2, u2, ok2 := readWinCPU(); ok2 {
				idle, kernel, user = i2, k2, u2
			}
		}
		// Note: Windows GetSystemTimes kernel time INCLUDES idle time.
		dIdle := idle - c.prevIdle
		dKernel := kernel - c.prevKernel
		dUser := user - c.prevUser
		total := dKernel + dUser
		if total > 0 && total >= dIdle {
			busy := float64(total-dIdle) / float64(total) * 100.0
			if busy < 0 {
				busy = 0
			}
			if busy > 100 {
				busy = 100
			}
			cpuPct = round1Win(busy)
		}
		c.prevIdle, c.prevKernel, c.prevUser = idle, kernel, user
	}

	// 2. Memory
	var memTotal, memUsed, memAvail uint64
	var memPct float64
	var ms memoryStatusEx
	ms.Length = uint32(unsafe.Sizeof(ms))
	if r1, _, _ := procGlobalMemStatus.Call(uintptr(unsafe.Pointer(&ms))); r1 != 0 && ms.TotalPhys > 0 {
		memTotal = ms.TotalPhys
		memAvail = ms.AvailPhys
		if memTotal >= memAvail {
			memUsed = memTotal - memAvail
		}
		memPct = round1Win(float64(memUsed) / float64(memTotal) * 100.0)
	}

	// 3. Uptime
	var uptimeSec uint64
	if ticks, _, _ := procGetTickCount64.Call(); ticks > 0 {
		uptimeSec = uint64(ticks) / 1000
	}

	// 4. Disks
	disks := collectWinDisks()

	// 5. Network rates & counters
	rawNet := collectWinNetRaw()
	ipByName := make(map[string][]string)
	if ifaces, err := net.Interfaces(); err == nil {
		for _, iface := range ifaces {
			addrs, _ := iface.Addrs()
			for _, a := range addrs {
				if ipNet, ok := a.(*net.IPNet); ok && ipNet.IP != nil && !ipNet.IP.IsLoopback() {
					if v4 := ipNet.IP.To4(); v4 != nil {
						ipByName[iface.Name] = append(ipByName[iface.Name], v4.String())
					}
				}
			}
		}
	}

	netIfaces := make([]protocol.SysNetInterface, 0, len(rawNet))
	for _, r := range rawNet {
		var rxRate, txRate float64
		if prev, ok := c.prevNet[r.Name]; ok {
			dt := now.Sub(prev.at).Seconds()
			if dt >= 0.2 {
				if r.RxBytes >= prev.rx {
					rxRate = float64(r.RxBytes-prev.rx) / dt
				}
				if r.TxBytes >= prev.tx {
					txRate = float64(r.TxBytes-prev.tx) / dt
				}
			}
		}
		c.prevNet[r.Name] = winNetPrev{rx: r.RxBytes, tx: r.TxBytes, at: now}
		netIfaces = append(netIfaces, protocol.SysNetInterface{
			Name:        r.Name,
			RxBytes:     r.RxBytes,
			TxBytes:     r.TxBytes,
			RxBytesRate: rxRate,
			TxBytesRate: txRate,
			IPs:         ipByName[r.Name],
			Medium:      r.Medium,
			LinkMbps:    r.LinkMbps,
		})
	}

	// Feed persistent monthly traffic tracker on Windows too!
	if len(rawNet) > 0 {
		sharedTraffic.RecordSamples(rawNet, now)
	}
	orderedNames := make([]string, 0, len(netIfaces))
	for _, n := range netIfaces {
		orderedNames = append(orderedNames, n.Name)
	}
	trafficStats := sharedTraffic.Snapshot(now, orderedNames)

	return &protocol.SysStats{
		Hostname:      safeHostname(),
		OSPretty:      c.osPretty,
		Kernel:        c.kernel,
		Arch:          runtime.GOARCH,
		CPUCores:      runtime.NumCPU(),
		CPUPct:        cpuPct,
		UptimeSec:     uptimeSec,
		MemTotal:      memTotal,
		MemUsed:       memUsed,
		MemAvail:      memAvail,
		MemPct:        memPct,
		NetInterfaces: netIfaces,
		Disks:         disks,
		Traffic:       trafficStats,
		SampledAt:     now.Unix(),
	}, nil
}

func samplePlatformTrafficOnce(t *TrafficTracker, now time.Time) {
	if raw := collectWinNetRaw(); len(raw) > 0 {
		t.RecordSamples(raw, now)
	}
}
