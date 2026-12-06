//go:build linux

package sysinfo

import (
	"os"
	"time"
)

func samplePlatformTrafficOnce(tracker *TrafficTracker, now time.Time) {
	b, err := os.ReadFile("/proc/net/dev")
	if err != nil {
		return
	}
	raws := parseProcNetDev(string(b))
	tracker.RecordSamples(raws, now)
}
