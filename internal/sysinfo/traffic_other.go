//go:build !linux && !windows

package sysinfo

import "time"

func samplePlatformTrafficOnce(_ *TrafficTracker, _ time.Time) {}
