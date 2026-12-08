//go:build !linux && !windows && !darwin

package sysinfo

import (
	"runtime"
	"time"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

type collector struct{}

func newCollector() *collector { return &collector{} }

func (c *collector) Collect() (*protocol.SysStats, error) {
	return &protocol.SysStats{
		Hostname:  safeHostname(),
		OSPretty:  runtime.GOOS,
		Arch:      runtime.GOARCH,
		CPUCores:  runtime.NumCPU(),
		SampledAt: time.Now().Unix(),
	}, nil
}
