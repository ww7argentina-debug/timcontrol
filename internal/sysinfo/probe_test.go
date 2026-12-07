package sysinfo

import (
	"net"
	"testing"
	"time"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

func TestProbeManagerRingAndStats(t *testing.T) {
	pm := newProbeManager()
	pm.enabled = true

	callCount := 0
	pm.dialFn = func(target string, _ time.Duration) (int, bool) {
		callCount++
		switch target {
		case "1.1.1.1:53":
			return 40, true
		case "2.2.2.2:53":
			if callCount%2 == 0 {
				return -1, false
			}
			return 120, true
		default:
			return 85, true
		}
	}

	pm.SetTargets([]protocol.ProbeTargetSpec{
		{Key: "CT", Label: "电信", Target: "1.1.1.1:53"},
		{Key: "CU", Label: "联通", Target: "2.2.2.2:53"},
		{Key: "CM", Label: "移动", Target: "3.3.3.3:53"},
	})

	// Run 25 probes to verify ring caps at 20
	for i := 0; i < 25; i++ {
		pm.ProbeOnce()
	}

	snap := pm.Snapshot()
	if len(snap) != 3 {
		t.Fatalf("expected 3 probe lines, got %d", len(snap))
	}
	if snap[0].Key != "CT" || snap[0].AvgMS != 40 || snap[0].LossPct != 0 || len(snap[0].History) != probeRingMax {
		t.Fatalf("unexpected CT probe stats: %+v", snap[0])
	}
	if snap[2].Key != "CM" || snap[2].AvgMS != 85 || len(snap[2].History) != probeRingMax {
		t.Fatalf("unexpected CM probe stats: %+v", snap[2])
	}
}

func TestDefaultTCPingPureIPv4Localhost(t *testing.T) {
	// Verify defaultTCPing measures pure tcp4 handshake accurately on a local listener
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen failed: %v", err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_ = c.Close()
		}
	}()
	ms, ok := defaultTCPing(ln.Addr().String(), time.Second)
	if !ok || ms < 1 || ms > 200 {
		t.Fatalf("expected fast local tcp4 ping, got ms=%d ok=%v", ms, ok)
	}
}

func TestBuildTelemetrySummary(t *testing.T) {
	st := &protocol.SysStats{
		OSPretty:  "Debian 12",
		CPUCores:  2,
		CPUPct:    12.5,
		Load1:     0.15,
		Load5:     0.2,
		Load15:    0.1,
		MemTotal:  2048,
		MemUsed:   512,
		MemPct:    25.0,
		UptimeSec: 86400 * 10,
		Disks: []protocol.SysDiskMount{
			{Mount: "/boot", TotalBytes: 500, UsedBytes: 100, UsedPct: 20},
			{Mount: "/", TotalBytes: 20000, UsedBytes: 5000, UsedPct: 25},
		},
		NetInterfaces: []protocol.SysNetInterface{
			{Name: "eth0", RxBytes: 9000, TxBytes: 4000, RxBytesRate: 1200, TxBytesRate: 800},
		},
		Traffic: &protocol.SysTrafficStats{
			Interface: "eth0",
			Cycle:     protocol.SysTrafficPeriod{RxBytes: 3000, TxBytes: 2000},
			Year:      protocol.SysTrafficPeriod{RxBytes: 9000, TxBytes: 6000},
			BilledBytes: 5000,
		},
		SampledAt: 1700000000,
	}
	geo := GeoInfo{CountryCode: "SG", Country: "Singapore", City: "Singapore", Lat: 1.35, Lon: 103.82}
	tel := BuildTelemetrySummary(st, nil, geo)
	if tel == nil || tel.DiskTotal != 20000 || tel.CycleBilled != 5000 || tel.GeoCountryCode != "SG" {
		t.Fatalf("unexpected telemetry summary: %+v", tel)
	}
}
