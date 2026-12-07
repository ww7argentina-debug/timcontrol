//go:build !windows

package updater

import (
	"log"
	"os"
	"os/exec"
	"runtime"
	"strings"
)

// RepairLinuxSystemdUnit automatically fixes legacy wangcontrol-agent.service units that had
// an ordering cycle (`After=network-online.target graphical.target` with `WantedBy=multi-user.target`),
// which caused systemd to drop wangcontrol-agent on boot after reboot.
func RepairLinuxSystemdUnit() {
	if runtime.GOOS != "linux" {
		return
	}
	const unitPath = "/etc/systemd/system/wangcontrol-agent.service"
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
	_ = exec.Command("systemctl", "enable", "wangcontrol-agent").Run()
	log.Printf("[updater] auto-repaired legacy systemd ordering cycle in %s", unitPath)
}

// RestartServiceNow triggers systemd restart on Linux/Unix.
func RestartServiceNow(component string) error {
	unit := "wangcontrol-agent"
	if component == "relay" {
		unit = "wangcontrol-relay"
	} else {
		RepairLinuxSystemdUnit()
	}
	return exec.Command("systemctl", "restart", unit).Run()
}
