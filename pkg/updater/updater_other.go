//go:build !windows

package updater

import "os/exec"

// RestartServiceNow triggers systemd restart on Linux/Unix.
func RestartServiceNow(component string) error {
	unit := "timcontrol-agent"
	if component == "relay" {
		unit = "timcontrol-relay"
	}
	return exec.Command("systemctl", "restart", unit).Run()
}
