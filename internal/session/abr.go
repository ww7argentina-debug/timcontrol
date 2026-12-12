package session

import (
	"math"
	"sync"
	"time"
)

// abrController implements an anti-oscillating Adaptive Bitrate (ABR) state machine
// for continuous hardware H.264/HEVC video streams.
//
// When WAN Direct / Cellular Hotspot / Relay links experience sustained TCP bufferbloat
// (queuing delay = ackRTT - minAckRTT) or repeated congestion GOP drops, ABR steps the
// target encoder bitrate down cleanly so 60fps pacing & mouse latency stay crisp instead
// of stalling and dropping full 1s GOPs. Once the network remains clean, ABR gently probes
// back upward while honoring a temporary soft ceiling to prevent up/down oscillation.
type abrController struct {
	mu               sync.Mutex
	transportTag     string
	targetKbps       int
	currentKbps      int
	floorKbps        int
	width            int
	height           int
	lastAdjustAt     time.Time
	lastSampleAt     time.Time
	dropTimes        []time.Time
	highQueueSince   time.Time
	queuePressure    time.Duration
	cleanSince       time.Time
	softCeilingKbps  int
	softCeilingUntil time.Time
	lastStepUpAt     time.Time
	lastStepUpFrom   int
}

func minBitrateForResolution(width, height, targetKbps int) int {
	longEdge := width
	if height > longEdge {
		longEdge = height
	}
	var floor int
	switch {
	case longEdge >= 3000:
		floor = 2400 // 4K stays readable down to ~2.4 Mbps
	case longEdge >= 2200:
		floor = 1600 // 2K stays crisp down to ~1.6 Mbps
	case longEdge >= 1600:
		floor = 900 // 1080p stays crisp down to ~0.9 Mbps
	default:
		floor = 500
	}
	if targetKbps > 0 && floor > targetKbps {
		floor = targetKbps
	}
	if floor < 400 {
		floor = 400
	}
	return floor
}

func roundBitrate100(kbps float64) int {
	r := int(math.Round(kbps/100.0)) * 100
	if r < 400 {
		r = 400
	}
	return r
}

func newABRController(transportTag string, targetKbps, width, height int, now time.Time) *abrController {
	if targetKbps <= 0 {
		targetKbps = 5000
	}
	return &abrController{
		transportTag: transportTag,
		targetKbps:   targetKbps,
		currentKbps:  targetKbps,
		floorKbps:    minBitrateForResolution(width, height, targetKbps),
		width:        width,
		height:       height,
		lastAdjustAt: now,
	}
}

func (a *abrController) Matches(targetKbps, width, height int) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.targetKbps == targetKbps && a.width == width && a.height == height
}

func (a *abrController) CurrentKbps() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.currentKbps
}

func (a *abrController) TargetKbps() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.targetKbps
}

func (a *abrController) IsReduced() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.currentKbps < a.targetKbps
}

func (a *abrController) pruneDropsLocked(now time.Time) {
	cutoff := now.Add(-8 * time.Second)
	n := 0
	for _, ts := range a.dropTimes {
		if ts.After(cutoff) {
			a.dropTimes[n] = ts
			n++
		}
	}
	a.dropTimes = a.dropTimes[:n]
}

// RecordDrop records a congestion-induced GOP drop event and returns a lower bitrate if warranted.
func (a *abrController) RecordDrop(now time.Time) (int, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()

	a.cleanSince = time.Time{}
	a.dropTimes = append(a.dropTimes, now)
	a.pruneDropsLocked(now)

	if a.currentKbps <= a.floorKbps {
		return a.currentKbps, false
	}

	// If we just probed upward within the last 10s and immediately hit a drop, revert cleanly
	// and lock a 60s soft ceiling so we never oscillate up and down!
	if !a.lastStepUpAt.IsZero() && now.Sub(a.lastStepUpAt) < 10*time.Second {
		failed := a.currentKbps
		revert := a.lastStepUpFrom
		if revert < a.floorKbps || revert >= failed {
			revert = roundBitrate100(float64(failed) * 0.72)
		}
		if revert < a.floorKbps {
			revert = a.floorKbps
		}
		a.softCeilingKbps = roundBitrate100(float64(failed) * 0.85)
		if a.softCeilingKbps < revert {
			a.softCeilingKbps = revert
		}
		a.softCeilingUntil = now.Add(60 * time.Second)
		a.currentKbps = revert
		a.lastAdjustAt = now
		a.lastStepUpAt = time.Time{}
		a.dropTimes = a.dropTimes[:0]
		a.highQueueSince = time.Time{}
		a.queuePressure = 0
		return a.currentKbps, true
	}

	minDrops := 2
	if len(a.dropTimes) < minDrops {
		return a.currentKbps, false
	}
	if now.Sub(a.lastAdjustAt) < 5*time.Second {
		return a.currentKbps, false
	}

	next := roundBitrate100(float64(a.currentKbps) * 0.65)
	if next < a.floorKbps {
		next = a.floorKbps
	}
	if next >= a.currentKbps {
		return a.currentKbps, false
	}
	a.currentKbps = next
	a.lastAdjustAt = now
	a.dropTimes = a.dropTimes[:0]
	a.highQueueSince = time.Time{}
	a.queuePressure = 0
	return a.currentKbps, true
}

// ObserveSample evaluates live queuing delay (ackRTT - minAckRTT) and in-flight depth to either
// proactively shed bitrate during sustained/sawtooth Wi-Fi bufferbloat OR smoothly recover when clear.
func (a *abrController) ObserveSample(now time.Time, ackRTTMs, minRTTMs int64, inFlight, softLimit uint32) (int, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()

	var dt time.Duration
	if !a.lastSampleAt.IsZero() && now.After(a.lastSampleAt) {
		dt = now.Sub(a.lastSampleAt)
	}
	a.lastSampleAt = now

	if ackRTTMs <= 0 || minRTTMs <= 0 {
		return a.currentKbps, false
	}
	queueMs := ackRTTMs - minRTTMs
	if queueMs < 0 {
		queueMs = 0
	}

	var queueHighMs int64 = 50
	sustainDur := 2500 * time.Millisecond
	switch a.transportTag {
	case "LAN":
		// Wired Gigabit LAN stays <10ms queue delay (0 false positives), while home Wi-Fi
		// bufferbloat crosses 55ms immediately when 25-33Mbps bursts saturate the AP TX queue.
		queueHighMs = 55
		sustainDur = 2500 * time.Millisecond
	case "Relay":
		queueHighMs = 75
		sustainDur = 2500 * time.Millisecond
	}

	if queueMs >= queueHighMs {
		a.cleanSince = time.Time{}
		if a.highQueueSince.IsZero() {
			a.highQueueSince = now
			// Accumulate first tick only if we already had non-zero sawtooth pressure;
			// otherwise start fresh so a lone transient spike never triggers immediate step-down.
			if a.queuePressure == 0 {
				return a.currentKbps, false
			}
		}
		if dt > 0 {
			a.queuePressure += dt
		}
		if a.currentKbps <= a.floorKbps {
			return a.currentKbps, false
		}

		// Quick revert if a recent step-up caused immediate bufferbloat
		if !a.lastStepUpAt.IsZero() && now.Sub(a.lastStepUpAt) < 10*time.Second && a.queuePressure >= 1500*time.Millisecond {
			failed := a.currentKbps
			revert := a.lastStepUpFrom
			if revert < a.floorKbps || revert >= failed {
				revert = roundBitrate100(float64(failed) * 0.72)
			}
			if revert < a.floorKbps {
				revert = a.floorKbps
			}
			a.softCeilingKbps = roundBitrate100(float64(failed) * 0.85)
			if a.softCeilingKbps < revert {
				a.softCeilingKbps = revert
			}
			a.softCeilingUntil = now.Add(60 * time.Second)
			a.currentKbps = revert
			a.lastAdjustAt = now
			a.lastStepUpAt = time.Time{}
			a.highQueueSince = time.Time{}
			a.queuePressure = 0
			return a.currentKbps, true
		}

		if a.queuePressure >= sustainDur && now.Sub(a.lastAdjustAt) >= 5*time.Second {
			next := roundBitrate100(float64(a.currentKbps) * 0.68)
			if next < a.floorKbps {
				next = a.floorKbps
			}
			if next < a.currentKbps {
				a.currentKbps = next
				a.lastAdjustAt = now
				a.highQueueSince = time.Time{}
				a.queuePressure = 0
				return a.currentKbps, true
			}
		}
		return a.currentKbps, false
	}

	// Leaky-bucket decay: a single brief dip between Wi-Fi spikes no longer wipes out
	// accumulated bufferbloat pressure, whereas genuinely clean queues drain back to 0 rapidly.
	if a.queuePressure > 0 && dt > 0 {
		decay := dt
		if queueMs > queueHighMs/2 {
			decay = dt / 3
		}
		a.queuePressure -= decay
		if a.queuePressure <= 0 {
			a.queuePressure = 0
			a.highQueueSince = time.Time{}
		}
	} else if a.queuePressure == 0 {
		a.highQueueSince = time.Time{}
	}
	a.pruneDropsLocked(now)

	if a.currentKbps >= a.targetKbps {
		a.cleanSince = time.Time{}
		return a.currentKbps, false
	}

	if queueMs <= 20 && inFlight <= softLimit && len(a.dropTimes) == 0 {
		if a.cleanSince.IsZero() {
			a.cleanSince = now
			return a.currentKbps, false
		}
		if now.Sub(a.cleanSince) >= 18*time.Second && now.Sub(a.lastAdjustAt) >= 15*time.Second {
			capKbps := a.targetKbps
			if now.Before(a.softCeilingUntil) && a.softCeilingKbps > 0 && a.softCeilingKbps < capKbps {
				capKbps = a.softCeilingKbps
			}
			if a.currentKbps < capKbps {
				next := roundBitrate100(float64(a.currentKbps) * 1.25)
				if next > capKbps || capKbps-next <= capKbps/10 {
					next = capKbps
				}
				if next > a.currentKbps {
					a.lastStepUpFrom = a.currentKbps
					a.lastStepUpAt = now
					a.currentKbps = next
					a.lastAdjustAt = now
					a.cleanSince = now
					return a.currentKbps, true
				}
			}
		}
	} else {
		a.cleanSince = time.Time{}
	}

	return a.currentKbps, false
}
