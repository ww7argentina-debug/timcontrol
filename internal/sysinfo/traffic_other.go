//go:build !linux

package sysinfo

import "time"

func samplePlatformTrafficOnce(_ *TrafficTracker, _ time.Time) {}
