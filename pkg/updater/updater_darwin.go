//go:build darwin

package updater

import (
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

func syncUnraidFlashBinary(exePath string) {
	// On macOS, re-sign the .app bundle (if installed inside WangControlAgent.app) with network entitlements
	// so macOS 15 Sequoia Local Network and TCC bundle identity remain valid after remote self-upgrades.
	appIdx := strings.Index(exePath, ".app/")
	if appIdx <= 0 {
		return
	}
	appBundle := exePath[:appIdx+4]
	entPath := filepath.Join(appBundle, "Contents", "Resources", "entitlements.plist")
	args := []string{"--force", "--deep", "--sign", "-"}
	if _, err := os.Stat(entPath); err == nil {
		args = append(args, "--entitlements", entPath)
	}
	args = append(args, appBundle)
	if out, err := exec.Command("codesign", args...).CombinedOutput(); err != nil {
		log.Printf("[updater:darwin] codesign warning for %s: %v (%s)", appBundle, err, strings.TrimSpace(string(out)))
	} else {
		log.Printf("[updater:darwin] re-signed %s cleanly after upgrade", appBundle)
	}
}

func RepairLinuxSystemdUnit() {}

// RestartServiceNow restarts the macOS LaunchAgent (com.wangcontrol.agent) via launchctl kickstart
// after a brief delay so any in-flight RPC upgrade reply finishes cleanly.
func RestartServiceNow(component string) error {
	label := "com.wangcontrol.agent"
	if component == "relay" {
		label = "com.wangcontrol.relay"
	}
	uid := os.Getuid()
	script := fmt.Sprintf("sleep 0.6; launchctl kickstart -k gui/%d/%s >/dev/null 2>&1 || launchctl kickstart -k system/%s >/dev/null 2>&1", uid, label, label)
	cmd := exec.Command("/bin/sh", "-c", script)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	return cmd.Start()
}
