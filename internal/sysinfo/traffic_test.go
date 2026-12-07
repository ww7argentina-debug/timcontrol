package sysinfo

import (
	"path/filepath"
	"testing"
	"time"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

func TestBillingCycleBounds(t *testing.T) {
	loc := time.FixedZone("CST", 8*3600)

	// Default natural month (resetDay=1)
	s, e := billingCycleBounds(time.Date(2026, 12, 7, 4, 15, 0, 0, loc), 1)
	if s.Format("2006-01-02") != "2026-12-01" || e.Format("2006-01-02") != "2027-01-01" {
		t.Fatalf("natural month mismatch: %s .. %s", s.Format("2006-01-02"), e.Format("2006-01-02"))
	}

	// Custom resetDay=15 before the 15th
	s, e = billingCycleBounds(time.Date(2026, 12, 7, 4, 15, 0, 0, loc), 15)
	if s.Format("2006-01-02") != "2026-11-15" || e.Format("2006-01-02") != "2026-12-15" {
		t.Fatalf("resetDay=15 before mismatch: %s .. %s", s.Format("2006-01-02"), e.Format("2006-01-02"))
	}

	// Custom resetDay=15 on/after the 15th
	s, e = billingCycleBounds(time.Date(2026, 12, 15, 0, 0, 1, 0, loc), 15)
	if s.Format("2006-01-02") != "2026-12-15" || e.Format("2006-01-02") != "2027-01-15" {
		t.Fatalf("resetDay=15 after mismatch: %s .. %s", s.Format("2006-01-02"), e.Format("2006-01-02"))
	}

	// Short month clamping: resetDay=31 in Feb 2026 (non-leap)
	s, e = billingCycleBounds(time.Date(2026, 2, 10, 12, 0, 0, 0, loc), 31)
	if s.Format("2006-01-02") != "2026-01-31" || e.Format("2006-01-02") != "2026-02-28" {
		t.Fatalf("resetDay=31 Feb mismatch: %s .. %s", s.Format("2006-01-02"), e.Format("2006-01-02"))
	}
	s, e = billingCycleBounds(time.Date(2026, 2, 28, 9, 0, 0, 0, loc), 31)
	if s.Format("2006-01-02") != "2026-02-28" || e.Format("2006-01-02") != "2026-03-31" {
		t.Fatalf("resetDay=31 Feb28 mismatch: %s .. %s", s.Format("2006-01-02"), e.Format("2006-01-02"))
	}
}

func TestTrafficTrackerRebootCalibrationAndPersistence(t *testing.T) {
	loc := time.FixedZone("CST", 8*3600)
	ledgerPath := filepath.Join(t.TempDir(), "traffic.json")
	tr := newTrafficTracker(ledgerPath)

	// Day 1: Nov 20 — initial baseline + delta
	t1 := time.Date(2026, 11, 20, 10, 0, 0, 0, loc)
	tr.RecordSamples([]netRawCounters{{Name: "eth0", RxBytes: 5000, TxBytes: 3000}}, t1)
	tr.RecordSamples([]netRawCounters{{Name: "eth0", RxBytes: 6000, TxBytes: 5000}}, t1.Add(time.Minute))
	// Recorded on Nov 20: Rx=1000, Tx=2000

	// Day 2: Dec 5 — normal increment + simulated OS reboot (counter wraps below prev!)
	t2 := time.Date(2026, 12, 5, 10, 0, 0, 0, loc)
	tr.RecordSamples([]netRawCounters{{Name: "eth0", RxBytes: 9000, TxBytes: 9000}}, t2)
	// Delta: Rx=+3000, Tx=+4000
	tr.RecordSamples([]netRawCounters{{Name: "eth0", RxBytes: 500, TxBytes: 700}}, t2.Add(2*time.Minute))
	// Reboot delta: Rx=+500, Tx=+700 -> Dec 5 total: Rx=3500, Tx=4700

	// Check default natural month (Dec 1..Jan 1)
	snap := tr.Snapshot(t2.Add(3*time.Minute), []string{"eth0"})
	if snap.CycleStart != "2026-12-01" || snap.CycleEnd != "2027-01-01" {
		t.Fatalf("unexpected natural cycle: %s..%s", snap.CycleStart, snap.CycleEnd)
	}
	if snap.Cycle.RxBytes != 3500 || snap.Cycle.TxBytes != 4700 {
		t.Fatalf("unexpected Dec cycle totals: %+v", snap.Cycle)
	}
	if snap.PrevCycle.RxBytes != 1000 || snap.PrevCycle.TxBytes != 2000 {
		t.Fatalf("unexpected Nov prev-cycle totals: %+v", snap.PrevCycle)
	}
	if snap.BilledBytes != 8200 {
		t.Fatalf("expected both billing=8200, got %d", snap.BilledBytes)
	}
	// Annual 2026 total sums Nov 20 (1000/2000) + Dec 5 (3500/4700) = 4500/6700
	if snap.YearLabel != "2026" || snap.Year.RxBytes != 4500 || snap.Year.TxBytes != 6700 || snap.YearBilledBytes != 11200 {
		t.Fatalf("unexpected 2026 annual totals: label=%s year=%+v billed=%d", snap.YearLabel, snap.Year, snap.YearBilledBytes)
	}

	// Switch resetDay to 15 (cycle becomes Nov 15..Dec 15) -> retroactively sums Nov 20 + Dec 5!
	if err := tr.ApplyConfig(protocol.TrafficConfigUpdate{
		ResetDay:    15,
		QuotaBytes:  100000,
		BillingMode: "tx",
		Interface:   "eth0",
	}, t2.Add(4*time.Minute)); err != nil {
		t.Fatalf("ApplyConfig: %v", err)
	}
	snap = tr.Snapshot(t2.Add(4*time.Minute), []string{"eth0"})
	if snap.CycleStart != "2026-11-15" || snap.CycleEnd != "2026-12-15" {
		t.Fatalf("unexpected custom cycle: %s..%s", snap.CycleStart, snap.CycleEnd)
	}
	if snap.Cycle.RxBytes != 4500 || snap.Cycle.TxBytes != 6700 {
		t.Fatalf("expected retroactive Nov20+Dec5 totals (4500/6700), got %+v", snap.Cycle)
	}
	if snap.BilledBytes != 6700 {
		t.Fatalf("expected tx-only billing=6700, got %d", snap.BilledBytes)
	}

	// Calibrate current cycle to exact provider panel numbers (Rx=50000, Tx=80000) & reload from disk!
	if err := tr.ApplyConfig(protocol.TrafficConfigUpdate{
		ResetDay:     15,
		QuotaBytes:   100000,
		BillingMode:  "max",
		Interface:    "eth0",
		Calibrate:    true,
		CalibRxBytes: 50000,
		CalibTxBytes: 80000,
	}, t2.Add(5*time.Minute)); err != nil {
		t.Fatalf("ApplyConfig calibrate: %v", err)
	}

	reloaded := newTrafficTracker(ledgerPath)
	snap2 := reloaded.Snapshot(t2.Add(6*time.Minute), []string{"eth0"})
	if snap2.Cycle.RxBytes != 50000 || snap2.Cycle.TxBytes != 80000 || snap2.BilledBytes != 80000 || snap2.UsedPct != 80.0 {
		t.Fatalf("reloaded calibrated snapshot mismatch: %+v", snap2)
	}

	// Verify calibration automatically expires in the NEXT billing cycle (Dec 16)
	nextCycleTime := time.Date(2026, 12, 16, 8, 0, 0, 0, loc)
	snapNext := reloaded.Snapshot(nextCycleTime, []string{"eth0"})
	if snapNext.CycleStart != "2026-12-15" || snapNext.Cycle.RxBytes != 0 || snapNext.Cycle.TxBytes != 0 {
		t.Fatalf("expected clean 0 start in next cycle, got %+v", snapNext)
	}

	// Verify multi-granularity Report (24h hourly, 30d daily, cycle days, 12 months)
	rep := reloaded.Report(t2.Add(6*time.Minute), 2026, "eth0", []string{"eth0"})
	if len(rep.Hourly24) != 24 {
		t.Fatalf("expected 24 hourly buckets, got %d", len(rep.Hourly24))
	}
	lastHour := rep.Hourly24[23]
	if lastHour.RxBytes != 3500 || lastHour.TxBytes != 4700 {
		t.Fatalf("expected latest hour bucket to record Dec 5 traffic (3500/4700), got %+v", lastHour)
	}
	if len(rep.Daily30) != 30 {
		t.Fatalf("expected 30 daily buckets, got %d", len(rep.Daily30))
	}
	if len(rep.Monthly12) != 12 {
		t.Fatalf("expected 12 monthly buckets, got %d", len(rep.Monthly12))
	}
	if rep.YearRxBytes != 50000 || rep.YearTxBytes != 80000 || rep.YearBilled != 80000 {
		t.Fatalf("expected calibrated 2026 annual report (50000/80000/80000), got rx=%d tx=%d billed=%d", rep.YearRxBytes, rep.YearTxBytes, rep.YearBilled)
	}
}
