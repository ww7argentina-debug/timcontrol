//go:build darwin

package sysinfo

import (
	"os/exec"
	"time"
)

func samplePlatformTrafficOnce(tracker *TrafficTracker, now time.Time) {
	out, err := exec.Command("netstat", "-ibn").Output()
	if err != nil {
		return
	}
	raws := parseDarwinNetstatIBN(string(out))
	tracker.RecordSamples(raws, now)
}
