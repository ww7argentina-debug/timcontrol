//go:build windows

package updater

import (
	"os/exec"
	"syscall"
	"testing"
)

func TestWindowsDetachedPowerShellFlagsValid(t *testing.T) {
	// Proves CreateProcessW accepts winCreateNewProcessGroup | winCreateNoWindow
	// (unlike DETACHED_PROCESS | CREATE_NO_WINDOW which fails with ERROR_INVALID_PARAMETER 87).
	cmd := exec.Command(winSysPowerShellPath(), "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", "exit 0")
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: winCreateNewProcessGroup | winCreateNoWindow,
	}
	if err := cmd.Run(); err != nil {
		t.Fatalf("PowerShell launch with service restart flags failed: %v", err)
	}
}
