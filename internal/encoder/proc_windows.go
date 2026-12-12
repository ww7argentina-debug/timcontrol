//go:build windows

package encoder

import (
	"os/exec"
	"syscall"
)

const (
	createNoWindowFlag       = 0x08000000
	aboveNormalPriorityClass = 0x00008000
)

// hideConsoleWindow prevents ffmpeg.exe from flashing a visible console window
// when spawned inside an interactive Windows desktop session (Session 1+),
// and sets ABOVE_NORMAL priority so full-screen 100%-CPU games never starve capture/encode.
func hideConsoleWindow(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.HideWindow = true
	cmd.SysProcAttr.CreationFlags |= createNoWindowFlag | aboveNormalPriorityClass
}
