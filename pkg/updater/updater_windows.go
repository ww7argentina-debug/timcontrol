//go:build windows

package updater

import (
	"fmt"
	"os/exec"
	"syscall"
)

// RestartServiceNow launches a detached hidden PowerShell helper that waits briefly,
// stops the Windows service cleanly (never relying on `timeout` which fails in Session 0),
// and starts the newly upgraded binary.
func RestartServiceNow(component string) error {
	svcName := "TimControlAgent"
	if component == "relay" {
		svcName = "TimControlRelay"
	}
	psScript := fmt.Sprintf(
		"Start-Sleep -Seconds 2; Stop-Service -Name '%s' -Force -ErrorAction SilentlyContinue; Start-Sleep -Seconds 2; Start-Service -Name '%s'",
		svcName, svcName,
	)
	cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript)
	const (
		createNewProcessGroup = 0x00000200
		detachedProcess       = 0x00000008
		createNoWindow        = 0x08000000
	)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: createNewProcessGroup | detachedProcess | createNoWindow,
	}
	return cmd.Start()
}
