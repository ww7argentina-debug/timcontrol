package sysinfo

import (
	"context"
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/timcontrol/timcontrol/pkg/protocol"
)

type trafficCounters struct {
	Rx uint64 `json:"rx"`
	Tx uint64 `json:"tx"`
}

type trafficCalibration struct {
	CycleStart string `json:"cycle_start,omitempty"`
	Interface  string `json:"interface,omitempty"`
	OffsetRx   int64  `json:"offset_rx,omitempty"`
	OffsetTx   int64  `json:"offset_tx,omitempty"`
}

type trafficLedgerFile struct {
	Version     int                                   `json:"version"`
	Config      protocol.SysTrafficConfig             `json:"config"`
	Calibration trafficCalibration                    `json:"calibration,omitempty"`
	LastRaw     map[string]trafficCounters            `json:"last_raw,omitempty"`
	Daily       map[string]map[string]trafficCounters `json:"daily,omitempty"` // iface -> "YYYY-MM-DD" -> bytes
	UpdatedAt   int64                                 `json:"updated_at"`
}

// TrafficTracker maintains persistent, reboot-safe daily & billing-cycle network traffic totals.
type TrafficTracker struct {
	mu        sync.Mutex
	filePath  string
	state     trafficLedgerFile
	dirty     bool
	lastSaved time.Time
}

var sharedTraffic = newTrafficTracker("")

func newTrafficTracker(filePath string) *TrafficTracker {
	t := &TrafficTracker{
		filePath: filePath,
		state: trafficLedgerFile{
			Version: 1,
			Config: protocol.SysTrafficConfig{
				ResetDay:    1,
				BillingMode: "both",
			},
			LastRaw: make(map[string]trafficCounters),
			Daily:   make(map[string]map[string]trafficCounters),
		},
	}
	if filePath != "" {
		t.loadLocked()
	}
	return t
}

// InitTrafficTracker loads persisted traffic history from filePath and starts a lightweight
// background sampler (30s tick, 5m periodic flush + graceful shutdown flush).
func InitTrafficTracker(ctx context.Context, filePath string) {
	sharedTraffic.mu.Lock()
	sharedTraffic.filePath = filePath
	sharedTraffic.loadLocked()
	sharedTraffic.mu.Unlock()

	// Seed immediately so counters start tracking from agent startup even with zero UI clients connected.
	samplePlatformTrafficOnce(sharedTraffic, time.Now())

	go func() {
		sampleTicker := time.NewTicker(30 * time.Second)
		flushTicker := time.NewTicker(5 * time.Minute)
		defer sampleTicker.Stop()
		defer flushTicker.Stop()
		for {
			select {
			case <-ctx.Done():
				samplePlatformTrafficOnce(sharedTraffic, time.Now())
				sharedTraffic.Flush()
				return
			case now := <-sampleTicker.C:
				samplePlatformTrafficOnce(sharedTraffic, now)
			case <-flushTicker.C:
				sharedTraffic.Flush()
			}
		}
	}()
}

// UpdateTrafficConfig updates billing cycle / quota / billing mode / optional calibration and persists immediately.
func UpdateTrafficConfig(upd protocol.TrafficConfigUpdate) (*protocol.SysTrafficStats, error) {
	now := time.Now()
	samplePlatformTrafficOnce(sharedTraffic, now)
	if err := sharedTraffic.ApplyConfig(upd, now); err != nil {
		return nil, err
	}
	return sharedTraffic.Snapshot(now, nil), nil
}

func (t *TrafficTracker) loadLocked() {
	if t.filePath == "" {
		return
	}
	raw, err := os.ReadFile(t.filePath)
	if err != nil {
		return
	}
	var loaded trafficLedgerFile
	if err := json.Unmarshal(raw, &loaded); err != nil {
		return
	}
	loaded.Config = normalizeTrafficConfig(loaded.Config)
	if loaded.LastRaw == nil {
		loaded.LastRaw = make(map[string]trafficCounters)
	}
	if loaded.Daily == nil {
		loaded.Daily = make(map[string]map[string]trafficCounters)
	}
	if loaded.Version == 0 {
		loaded.Version = 1
	}
	t.state = loaded
	t.lastSaved = time.Now()
	t.dirty = false
}

// Flush persists the ledger atomically if modified.
func (t *TrafficTracker) Flush() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if !t.dirty || t.filePath == "" {
		return
	}
	_ = t.saveLocked()
}

func (t *TrafficTracker) saveLocked() error {
	if t.filePath == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(t.filePath), 0o700); err != nil {
		return err
	}
	t.state.UpdatedAt = time.Now().Unix()
	data, err := json.MarshalIndent(t.state, "", "  ")
	if err != nil {
		return err
	}
	tmp := t.filePath + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, t.filePath); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	t.dirty = false
	t.lastSaved = time.Now()
	return nil
}

func normalizeTrafficConfig(cfg protocol.SysTrafficConfig) protocol.SysTrafficConfig {
	if cfg.ResetDay < 1 || cfg.ResetDay > 31 {
		cfg.ResetDay = 1
	}
	switch strings.ToLower(strings.TrimSpace(cfg.BillingMode)) {
	case "tx", "rx", "max", "both":
		cfg.BillingMode = strings.ToLower(strings.TrimSpace(cfg.BillingMode))
	default:
		cfg.BillingMode = "both"
	}
	cfg.Interface = strings.TrimSpace(cfg.Interface)
	return cfg
}

// RecordSamples ingests raw monotonic /proc/net/dev byte counters for all interfaces.
// Reboot/counter resets (cur < prev) seamlessly add cur as the delta instead of losing data.
func (t *TrafficTracker) RecordSamples(samples []netRawCounters, now time.Time) {
	if len(samples) == 0 {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()

	dayKey := now.Format("2006-01-02")
	changed := false
	for _, s := range samples {
		if s.Name == "" {
			continue
		}
		prev, hadPrev := t.state.LastRaw[s.Name]
		t.state.LastRaw[s.Name] = trafficCounters{Rx: s.RxBytes, Tx: s.TxBytes}
		if !hadPrev {
			// First observation ever for this NIC: set baseline without dumping past boot history into today.
			changed = true
			continue
		}
		var dRx, dTx uint64
		if s.RxBytes >= prev.Rx {
			dRx = s.RxBytes - prev.Rx
		} else {
			// Counter reset (OS reboot or NIC reset): treat current counter as delta since boot.
			dRx = s.RxBytes
		}
		if s.TxBytes >= prev.Tx {
			dTx = s.TxBytes - prev.Tx
		} else {
			dTx = s.TxBytes
		}
		if dRx == 0 && dTx == 0 {
			continue
		}
		nicDays := t.state.Daily[s.Name]
		if nicDays == nil {
			nicDays = make(map[string]trafficCounters)
			t.state.Daily[s.Name] = nicDays
		}
		cur := nicDays[dayKey]
		cur.Rx += dRx
		cur.Tx += dTx
		nicDays[dayKey] = cur
		changed = true
	}

	if changed {
		t.pruneOldDaysLocked(now)
		t.dirty = true
		if t.filePath != "" && (t.lastSaved.IsZero() || now.Sub(t.lastSaved) >= 5*time.Minute) {
			_ = t.saveLocked()
		}
	}
}

func (t *TrafficTracker) pruneOldDaysLocked(now time.Time) {
	cutoff := now.AddDate(0, 0, -800).Format("2006-01-02")
	for _, days := range t.state.Daily {
		for k := range days {
			if k < cutoff {
				delete(days, k)
			}
		}
	}
}

// ApplyConfig updates billing settings and optional calibration for the active billing cycle, then saves immediately.
func (t *TrafficTracker) ApplyConfig(upd protocol.TrafficConfigUpdate, now time.Time) error {
	t.mu.Lock()
	defer t.mu.Unlock()

	t.state.Config = normalizeTrafficConfig(protocol.SysTrafficConfig{
		ResetDay:    upd.ResetDay,
		QuotaBytes:  upd.QuotaBytes,
		BillingMode: upd.BillingMode,
		Interface:   upd.Interface,
	})

	if upd.Calibrate {
		iface := t.pickActiveInterfaceLocked(nil)
		start, end := billingCycleBounds(now, t.state.Config.ResetDay)
		rawCycle := t.sumRangeLocked(iface, start, end)
		t.state.Calibration = trafficCalibration{
			CycleStart: start.Format("2006-01-02"),
			Interface:  iface,
			OffsetRx:   int64(upd.CalibRxBytes) - int64(rawCycle.RxBytes),
			OffsetTx:   int64(upd.CalibTxBytes) - int64(rawCycle.TxBytes),
		}
	}

	t.dirty = true
	return t.saveLocked()
}

// Snapshot computes today, current billing cycle, previous cycle, quota usage, and last 7 days.
func (t *TrafficTracker) Snapshot(now time.Time, orderedIfaces []string) *protocol.SysTrafficStats {
	t.mu.Lock()
	defer t.mu.Unlock()

	cfg := normalizeTrafficConfig(t.state.Config)
	iface := t.pickActiveInterfaceLocked(orderedIfaces)

	start, end := billingCycleBounds(now, cfg.ResetDay)
	prevStart, prevEnd := billingCycleBounds(start.AddDate(0, 0, -1), cfg.ResetDay)
	cycleKey := start.Format("2006-01-02")
	todayKey := now.Format("2006-01-02")

	var today protocol.SysTrafficPeriod
	if nicDays := t.state.Daily[iface]; nicDays != nil {
		c := nicDays[todayKey]
		today = protocol.SysTrafficPeriod{RxBytes: c.Rx, TxBytes: c.Tx}
	}

	cycle := t.sumRangeLocked(iface, start, end)
	prevCycle := t.sumRangeLocked(iface, prevStart, prevEnd)

	yearStart := time.Date(now.Year(), time.January, 1, 0, 0, 0, 0, now.Location())
	yearEnd := time.Date(now.Year()+1, time.January, 1, 0, 0, 0, 0, now.Location())
	prevYearStart := time.Date(now.Year()-1, time.January, 1, 0, 0, 0, 0, now.Location())
	yearTotals := t.sumRangeLocked(iface, yearStart, yearEnd)
	prevYearTotals := t.sumRangeLocked(iface, prevYearStart, yearStart)

	// Apply manual baseline calibration ONLY while still inside the exact same billing cycle.
	calibMatchesCycle := t.state.Calibration.CycleStart == cycleKey &&
		(t.state.Calibration.Interface == "" || t.state.Calibration.Interface == iface)
	if calibMatchesCycle {
		cycle.RxBytes = applySignedOffset(cycle.RxBytes, t.state.Calibration.OffsetRx)
		cycle.TxBytes = applySignedOffset(cycle.TxBytes, t.state.Calibration.OffsetTx)
		// Keep annual total consistent with active cycle calibration in the same calendar year.
		if t.state.Calibration.CycleStart >= yearStart.Format("2006-01-02") &&
			t.state.Calibration.CycleStart < yearEnd.Format("2006-01-02") {
			yearTotals.RxBytes = applySignedOffset(yearTotals.RxBytes, t.state.Calibration.OffsetRx)
			yearTotals.TxBytes = applySignedOffset(yearTotals.TxBytes, t.state.Calibration.OffsetTx)
		}
	}
	yearBilled := computeBilledBytes(yearTotals.RxBytes, yearTotals.TxBytes, cfg.BillingMode)

	// Build per-NIC current cycle summary so switching NIC in UI stays accurate.
	perNic := make(map[string]protocol.SysTrafficPeriod)
	seenNic := make(map[string]struct{})
	for _, n := range orderedIfaces {
		seenNic[n] = struct{}{}
	}
	for n := range t.state.Daily {
		seenNic[n] = struct{}{}
	}
	for n := range t.state.LastRaw {
		seenNic[n] = struct{}{}
	}
	for n := range seenNic {
		p := t.sumRangeLocked(n, start, end)
		if t.state.Calibration.CycleStart == cycleKey && t.state.Calibration.Interface == n {
			p.RxBytes = applySignedOffset(p.RxBytes, t.state.Calibration.OffsetRx)
			p.TxBytes = applySignedOffset(p.TxBytes, t.state.Calibration.OffsetTx)
		}
		perNic[n] = p
	}

	// Last 7 days (oldest -> newest) for optional mini breakdown/tooltips.
	recent := make([]protocol.SysTrafficDay, 0, 7)
	nicDays := t.state.Daily[iface]
	for i := 6; i >= 0; i-- {
		dk := now.AddDate(0, 0, -i).Format("2006-01-02")
		var c trafficCounters
		if nicDays != nil {
			c = nicDays[dk]
		}
		recent = append(recent, protocol.SysTrafficDay{
			Date:    dk,
			RxBytes: c.Rx,
			TxBytes: c.Tx,
		})
	}

	billed := computeBilledBytes(cycle.RxBytes, cycle.TxBytes, cfg.BillingMode)
	usedPct := 0.0
	if cfg.QuotaBytes > 0 {
		usedPct = math.Round(float64(billed)/float64(cfg.QuotaBytes)*1000.0) / 10.0
	}

	todayMidnight := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location())
	daysLeft := int(math.Ceil(end.Sub(todayMidnight).Hours() / 24.0))
	if daysLeft < 1 {
		daysLeft = 1
	}

	return &protocol.SysTrafficStats{
		Config:      cfg,
		Interface:   iface,
		CycleStart:  cycleKey,
		CycleEnd:    end.Format("2006-01-02"),
		DaysLeft:    daysLeft,
		Today:           today,
		Cycle:           cycle,
		PrevCycle:       prevCycle,
		YearLabel:       now.Format("2006"),
		Year:            yearTotals,
		YearBilledBytes: yearBilled,
		PrevYear:        prevYearTotals,
		BilledBytes:     billed,
		UsedPct:     usedPct,
		RecentDays:  recent,
		PerNicCycle: perNic,
		TrackedAt:   now.Unix(),
	}
}

func (t *TrafficTracker) pickActiveInterfaceLocked(orderedIfaces []string) string {
	if cfgIf := strings.TrimSpace(t.state.Config.Interface); cfgIf != "" {
		return cfgIf
	}
	if len(orderedIfaces) > 0 && orderedIfaces[0] != "" {
		return orderedIfaces[0]
	}
	cands := make([]string, 0, len(t.state.LastRaw)+len(t.state.Daily))
	seen := make(map[string]struct{})
	for k := range t.state.LastRaw {
		seen[k] = struct{}{}
		cands = append(cands, k)
	}
	for k := range t.state.Daily {
		if _, ok := seen[k]; !ok {
			seen[k] = struct{}{}
			cands = append(cands, k)
		}
	}
	if len(cands) == 0 {
		return ""
	}
	sort.Slice(cands, func(i, j int) bool {
		pi := trafficNicRank(cands[i])
		pj := trafficNicRank(cands[j])
		if pi != pj {
			return pi < pj
		}
		ri := t.state.LastRaw[cands[i]]
		rj := t.state.LastRaw[cands[j]]
		if ri.Rx+ri.Tx != rj.Rx+rj.Tx {
			return (ri.Rx + ri.Tx) > (rj.Rx + rj.Tx)
		}
		return cands[i] < cands[j]
	})
	return cands[0]
}

func trafficNicRank(name string) int {
	switch {
	case strings.HasPrefix(name, "eth"), strings.HasPrefix(name, "ens"), strings.HasPrefix(name, "enp"), strings.HasPrefix(name, "eno"):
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

func (t *TrafficTracker) sumRangeLocked(iface string, start, end time.Time) protocol.SysTrafficPeriod {
	var out protocol.SysTrafficPeriod
	if iface == "" {
		return out
	}
	nicDays := t.state.Daily[iface]
	if len(nicDays) == 0 {
		return out
	}
	startKey := start.Format("2006-01-02")
	endKey := end.Format("2006-01-02")
	for dk, c := range nicDays {
		if dk >= startKey && dk < endKey {
			out.RxBytes += c.Rx
			out.TxBytes += c.Tx
		}
	}
	return out
}

func applySignedOffset(base uint64, offset int64) uint64 {
	if offset >= 0 {
		return base + uint64(offset)
	}
	sub := uint64(-offset)
	if sub >= base {
		return 0
	}
	return base - sub
}

func computeBilledBytes(rx, tx uint64, mode string) uint64 {
	switch mode {
	case "tx":
		return tx
	case "rx":
		return rx
	case "max":
		if tx >= rx {
			return tx
		}
		return rx
	default:
		return rx + tx
	}
}

func daysInMonth(year int, month time.Month) int {
	return time.Date(year, month+1, 0, 0, 0, 0, 0, time.UTC).Day()
}

func clampResetDay(year int, month time.Month, resetDay int) int {
	if resetDay < 1 {
		resetDay = 1
	}
	maxDay := daysInMonth(year, month)
	if resetDay > maxDay {
		return maxDay
	}
	return resetDay
}

func shiftMonth(year int, month time.Month, delta int) (int, time.Month) {
	total := year*12 + int(month-1) + delta
	y := total / 12
	m := total % 12
	if m < 0 {
		m += 12
		y--
	}
	return y, time.Month(m + 1)
}

// billingCycleBounds returns [start, end) at local midnight for the billing cycle containing now.
// resetDay=1 corresponds to standard calendar months (e.g. Dec 1 .. Jan 1).
func billingCycleBounds(now time.Time, resetDay int) (time.Time, time.Time) {
	if resetDay < 1 || resetDay > 31 {
		resetDay = 1
	}
	loc := now.Location()
	thisReset := time.Date(now.Year(), now.Month(), clampResetDay(now.Year(), now.Month(), resetDay), 0, 0, 0, 0, loc)
	if !now.Before(thisReset) {
		ny, nm := shiftMonth(now.Year(), now.Month(), 1)
		nextReset := time.Date(ny, nm, clampResetDay(ny, nm, resetDay), 0, 0, 0, 0, loc)
		return thisReset, nextReset
	}
	py, pm := shiftMonth(now.Year(), now.Month(), -1)
	prevReset := time.Date(py, pm, clampResetDay(py, pm, resetDay), 0, 0, 0, 0, loc)
	return prevReset, thisReset
}
