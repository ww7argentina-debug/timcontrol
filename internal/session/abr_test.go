package session

import (
	"testing"
	"time"
)

func TestABRStepsDownOnSustainedBufferbloat(t *testing.T) {
	t0 := time.Now()
	abr := newABRController("Direct", 18000, 3840, 2160, t0)

	// Cellular hotspot 4K congestion: baseline 44ms -> bloated 124ms (+80ms queue!)
	if _, changed := abr.ObserveSample(t0.Add(7*time.Second), 124, 44, 12, 10); changed {
		t.Fatal("should not step down on first sample before sustain window")
	}
	next, changed := abr.ObserveSample(t0.Add(10*time.Second), 124, 44, 14, 10)
	if !changed {
		t.Fatal("expected ABR step-down after 3s sustained +80ms bufferbloat")
	}
	if next >= 18000 || next < 10000 {
		t.Fatalf("unexpected stepped-down bitrate: %d", next)
	}
}

func TestABRStepsDownOnDropsAndRecoversWithAntiOscillationCeiling(t *testing.T) {
	t0 := time.Now()
	abr := newABRController("Direct", 10000, 2560, 1440, t0)

	// First drop alone should not trigger restart
	if _, changed := abr.RecordDrop(t0.Add(6 * time.Second)); changed {
		t.Fatal("single transient drop should not trigger downshift")
	}
	// Second drop within 8s window should step down 10000 -> 6500
	reduced, changed := abr.RecordDrop(t0.Add(8 * time.Second))
	if !changed || reduced != 6500 {
		t.Fatalf("expected downshift to 6500, got (%d, %v)", reduced, changed)
	}

	// Clean streaming for 20s should probe back up (6500 -> 8100)
	tClean := t0.Add(15 * time.Second)
	if _, changed := abr.ObserveSample(tClean, 50, 44, 4, 10); changed {
		t.Fatal("should not recover immediately")
	}
	probed, changed := abr.ObserveSample(tClean.Add(20*time.Second), 50, 44, 4, 10)
	if !changed || probed <= reduced {
		t.Fatalf("expected upward probe after clean period, got (%d, %v)", probed, changed)
	}

	// Immediate congestion drop 3s after probing up must revert immediately & install soft ceiling
	reverted, changed := abr.RecordDrop(tClean.Add(23 * time.Second))
	if !changed || reverted != reduced {
		t.Fatalf("expected immediate revert back to %d, got (%d, %v)", reduced, reverted, changed)
	}

	// Subsequent recovery within 60s must NOT exceed softCeilingKbps (~0.85 * probed)
	tNext := tClean.Add(26 * time.Second)
	abr.ObserveSample(tNext, 48, 44, 3, 10)
	capped, _ := abr.ObserveSample(tNext.Add(20*time.Second), 48, 44, 3, 10)
	if capped >= probed {
		t.Fatalf("expected recovery capped below failed probe %d, got %d", probed, capped)
	}
}

func TestABRLANIgnoresMildJitter(t *testing.T) {
	t0 := time.Now()
	abr := newABRController("LAN", 25000, 3840, 2160, t0)

	// Mild 25ms LAN/Wi-Fi jitter (+20ms queue) stays well below LAN 55ms threshold -> keep full 25Mbps!
	abr.ObserveSample(t0.Add(7*time.Second), 25, 5, 6, 12)
	if kbps, changed := abr.ObserveSample(t0.Add(15*time.Second), 25, 5, 6, 12); changed || kbps != 25000 {
		t.Fatalf("LAN should stay at 25000kbps under mild jitter, got (%d, %v)", kbps, changed)
	}
}

func TestABRLANWiFiSawtoothStepsDown(t *testing.T) {
	t0 := time.Now()
	abr := newABRController("LAN", 25000, 1600, 1200, t0)

	// Simulate sawtooth Wi-Fi bufferbloat under 120Hz gaming: 150ms spikes interleaved with brief 40ms dips.
	samples := []struct {
		sec    int
		ackRTT int64
	}{
		{6, 150},
		{7, 145},
		{8, 42}, // brief dip in gray zone (37ms queue) should NOT wipe accumulated pressure
		{9, 170},
		{10, 190},
	}
	stepped := false
	finalKbps := 25000
	for _, s := range samples {
		kbps, changed := abr.ObserveSample(t0.Add(time.Duration(s.sec)*time.Second), s.ackRTT, 5, 14, 12)
		if changed {
			stepped = true
			finalKbps = kbps
			break
		}
	}
	if !stepped || finalKbps >= 25000 {
		t.Fatalf("expected LAN Wi-Fi sawtooth bufferbloat to step down bitrate, got stepped=%v kbps=%d", stepped, finalKbps)
	}
}
