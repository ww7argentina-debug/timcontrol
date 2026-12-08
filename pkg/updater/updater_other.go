//go:build !windows && !darwin

package updater

import (
	"io"
	"log"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"syscall"
)

func isUnraidOS() bool {
	if runtime.GOOS != "linux" {
		return false
	}
	if _, err := os.Stat("/etc/unraid-version"); err == nil {
		return true
	}
	_, err := os.Stat("/etc/rc.d/rc.wangcontrol-agent")
	return err == nil
}

// syncUnraidFlashBinary mirrors an upgraded /usr/local/bin/wangcontrol-agent binary back onto
// the Unraid USB flash plugin directory so one-click remote upgrades survive Unraid reboots.
func syncUnraidFlashBinary(exePath string) {
	if !isUnraidOS() {
		return
	}
	const flashDir = "/boot/config/plugins/wangcontrol"
	if st, err := os.Stat(flashDir); err != nil || !st.IsDir() {
		return
	}
	const flashDst = flashDir + "/wangcontrol-agent"
	if exePath == flashDst {
		return
	}
	src, err := os.Open(exePath)
	if err != nil {
		return
	}
	defer src.Close()
	tmp := flashDst + ".tmp"
	dst, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0755)
	if err != nil {
		return
	}
	_, cpErr := io.Copy(dst, src)
	clErr := dst.Close()
	if cpErr != nil || clErr != nil {
		_ = os.Remove(tmp)
		return
	}
	if err := os.Rename(tmp, flashDst); err != nil {
		_ = os.Remove(tmp)
		return
	}
	log.Printf("[updater] persisted upgraded binary to Unraid USB flash: %s", flashDst)
}

// RepairLinuxSystemdUnit automatically fixes legacy wangcontrol-agent.service units that had
// an ordering cycle (`After=network-online.target graphical.target` with `WantedBy=multi-user.target`),
// which caused systemd to drop wangcontrol-agent on boot after reboot.
func RepairLinuxSystemdUnit() {
	if runtime.GOOS != "linux" || isUnraidOS() {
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

// RestartServiceNow triggers systemd restart on Linux/Unix, or rc.wangcontrol-agent on Unraid OS.
func RestartServiceNow(component string) error {
	if component != "relay" && isUnraidOS() {
		const rcScript = "/etc/rc.d/rc.wangcontrol-agent"
		if _, err := os.Stat(rcScript); err == nil {
			cmd := exec.Command("/bin/sh", "-c", "sleep 0.6; "+rcScript+" restart >/var/log/wangcontrol-agent.log 2>&1")
			cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
			return cmd.Start()
		}
	}
	unit := "wangcontrol-agent"
	if component == "relay" {
		unit = "wangcontrol-relay"
	} else {
		RepairLinuxSystemdUnit()
	}
	return exec.Command("systemctl", "restart", unit).Run()
}
