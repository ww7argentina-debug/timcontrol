//go:build windows

package main

import (
	"syscall"
)

const aboveNormalPriorityClass = 0x00008000

var (
	modKernel32Prio       = syscall.NewLazyDLL("kernel32.dll")
	procGetCurrentProcess = modKernel32Prio.NewProc("GetCurrentProcess")
	procSetPriorityClass  = modKernel32Prio.NewProc("SetPriorityClass")
)

// boostAgentProcessPriority raises wangcontrol-agent (and its Session 1 desktop worker)
// slightly above normal so full-screen 3D games running at 100% CPU never starve
// remote Ping/Pong, mouse/keyboard injection, or video pipe forwarding.
func boostAgentProcessPriority() {
	h, _, _ := procGetCurrentProcess.Call()
	if h != 0 {
		_, _, _ = procSetPriorityClass.Call(h, uintptr(aboveNormalPriorityClass))
	}
}
