//go:build !linux && !windows && !darwin

package sysinfo

import "time"

func samplePlatformTrafficOnce(_ *TrafficTracker, _ time.Time) {}
