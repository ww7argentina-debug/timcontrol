//go:build !windows

package updater

import (
	"log"
	"os"
	"os/exec"
	"runtime"
	"strings"
)

// RepairLinuxSystemdUnit automatically fixes legacy timcontrol-agent.service units that had
// an ordering cycle (`After=network-online.target graphical.target` with `WantedBy=multi-user.target`),
// which caused systemd to drop timcontrol-agent on boot after reboot.
func RepairLinuxSystemdUnit() {
	if runtime.GOOS != "linux" {
		return
	}
	const unitPath = "/etc/systemd/system/timcontrol-agent.service"
	raw, err := os.ReadFile(unitPath)
	if err != nil {
		return
	}
	text := string(raw)
	if !strings.Contains(text, "After=network-online.target graphical.target") {
		return
	}
	fixed := strings.ReplaceAll(text, "After=network-online.target graphical.target", "After=network-online.target")
	if err := os.WriteFile(unitPath, []byte(fixed), 0644); err != nil {
		return
	}
	_ = exec.Command("systemctl", "daemon-reload").Run()
	_ = exec.Command("systemctl", "enable", "timcontrol-agent").Run()
	log.Printf("[updater] auto-repaired legacy systemd ordering cycle in %s", unitPath)
}

// RestartServiceNow triggers systemd restart on Linux/Unix.
func RestartServiceNow(component string) error {
	unit := "timcontrol-agent"
	if component == "relay" {
		unit = "timcontrol-relay"
	} else {
		RepairLinuxSystemdUnit()
	}
	return exec.Command("systemctl", "restart", unit).Run()
}
