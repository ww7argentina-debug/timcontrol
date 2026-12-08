package sysinfo

import (
	"context"
	"math"
	"sync"
	"time"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

// TelemetryOptions configures background live telemetry & WAN probing.
type TelemetryOptions struct {
	EnableWANProbe bool
	EnableGeoIP    bool
	ProbeTargets   []protocol.ProbeTargetSpec
}

var (
	sharedProbeManager = newProbeManager()

	telemetryMu     sync.RWMutex
	latestTelemetry *protocol.DeviceTelemetry
)

// SetProbeTargets updates the active TCPing targets (e.g. CT / CU / CM) at runtime, runs one
// immediate probe pass, and updates the cached telemetry snapshot so heartbeats broadcast right away.
func SetProbeTargets(targets []protocol.ProbeTargetSpec) {
	sharedProbeManager.SetTargets(targets)
	telemetryMu.Lock()
	if latestTelemetry != nil {
		cp := *latestTelemetry
		cp.Probes = sharedProbeManager.Snapshot()
		latestTelemetry = &cp
	}
	telemetryMu.Unlock()
}

// StartTelemetryLoop begins lightweight background sampling (every 4s) so Agent.deviceInfo()
// can attach live CPU, memory, disk, network rate, monthly traffic, GeoIP, and carrier TCPing
// metrics to heartbeats and /health in nanoseconds with zero blocking.
func StartTelemetryLoop(ctx context.Context, opts TelemetryOptions) {
	if opts.EnableGeoIP {
		triggerGeoLookupOnce(ctx)
	}
	if opts.EnableWANProbe {
		sharedProbeManager.Start(ctx, opts.ProbeTargets)
	}

	refreshOnce := func() {
		st, err := Collect()
		if err != nil || st == nil {
			return
		}
		summary := BuildTelemetrySummary(st, sharedProbeManager.Snapshot(), getCachedGeo())
		telemetryMu.Lock()
		latestTelemetry = summary
		telemetryMu.Unlock()
	}

	// Prime immediately in background so first heartbeat already carries live telemetry
	go func() {
		refreshOnce()
		ticker := time.NewTicker(4 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				refreshOnce()
			}
		}
	}()
}

// LatestTelemetry returns the latest cached lightweight telemetry summary (may be nil during initial 200ms boot).
func LatestTelemetry() *protocol.DeviceTelemetry {
	telemetryMu.RLock()
	snap := latestTelemetry
	telemetryMu.RUnlock()
	return snap
}

// BuildTelemetrySummary condenses a full SysStats snapshot + carrier probe lines + GeoIP into a
// compact DeviceTelemetry payload (~350 bytes JSON) safe for frequent relay heartbeats.
func BuildTelemetrySummary(st *protocol.SysStats, probes []protocol.ProbeLine, geo GeoInfo) *protocol.DeviceTelemetry {
	if st == nil {
		return nil
	}
	out := &protocol.DeviceTelemetry{
		OSPretty:       st.OSPretty,
		CPUCores:       st.CPUCores,
		CPUPct:         st.CPUPct,
		Load1:          st.Load1,
		Load5:          st.Load5,
		Load15:         st.Load15,
		MemTotal:       st.MemTotal,
		MemUsed:        st.MemUsed,
		MemPct:         st.MemPct,
		UptimeSec:      st.UptimeSec,
		GeoCountryCode: geo.CountryCode,
		GeoCountry:     geo.Country,
		GeoCity:        geo.City,
		GeoLat:         geo.Lat,
		GeoLon:         geo.Lon,
		Probes:         probes,
		SampledAt:      st.SampledAt,
	}

	// Pick root/system disk ("/" on Linux, "C:" on Windows) or largest mount
	if len(st.Disks) > 0 {
		chosen := st.Disks[0]
		for _, d := range st.Disks {
			if d.Mount == "/" || d.Mount == "C:" || d.Mount == "c:" {
				chosen = d
				break
			}
		}
		out.DiskTotal = chosen.TotalBytes
		out.DiskUsed = chosen.UsedBytes
		out.DiskPct = chosen.UsedPct
	}

	// Pick primary NIC (matches active traffic interface if known, else first sorted NIC)
	if len(st.NetInterfaces) > 0 {
		primary := st.NetInterfaces[0]
		if st.Traffic != nil && st.Traffic.Interface != "" {
			for _, n := range st.NetInterfaces {
				if n.Name == st.Traffic.Interface {
					primary = n
					break
				}
			}
		}
		out.NetTxRate = math.Round(primary.TxBytesRate*10) / 10
		out.NetRxRate = math.Round(primary.RxBytesRate*10) / 10
		out.NetMedium = primary.Medium
		out.NetLinkMbps = primary.LinkMbps
		out.BootTxBytes = primary.TxBytes
		out.BootRxBytes = primary.RxBytes
	}

	// Attach persistent billing-cycle & annual traffic totals
	if st.Traffic != nil {
		out.CycleTxBytes = st.Traffic.Cycle.TxBytes
		out.CycleRxBytes = st.Traffic.Cycle.RxBytes
		out.CycleBilled = st.Traffic.BilledBytes
		out.CycleQuota = st.Traffic.Config.QuotaBytes
		out.CycleUsedPct = st.Traffic.UsedPct
		out.YearTxBytes = st.Traffic.Year.TxBytes
		out.YearRxBytes = st.Traffic.Year.RxBytes
	}

	return out
}
