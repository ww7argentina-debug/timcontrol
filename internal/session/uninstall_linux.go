//go:build linux

package session

import (
	"fmt"
	"os"
	"os/exec"
	"syscall"
)

// ScheduleSelfUninstall spawns a detached background cleanup shell that waits ~1s
// (so the encrypted ControlResp flushes cleanly) and then stops & removes the Linux / UNRAID agent.
// Safety: if a co-located wangcontrol-relay service is installed, relay binaries and relay/vault configs are preserved.
func ScheduleSelfUninstall() error {
	// Detect UNRAID flash plugin directory vs standard systemd Linux
	isUnraid := false
	if st, err := os.Stat("/boot/config/plugins/wangcontrol"); err == nil && st.IsDir() {
		isUnraid = true
	}

	var script string
	if isUnraid {
		script = `sleep 1
if [ -x /etc/rc.d/rc.wangcontrol ]; then /etc/rc.d/rc.wangcontrol stop >/dev/null 2>&1 || true; fi
if [ -f /boot/config/go ]; then
  sed -i '/wangcontrol/d' /boot/config/go 2>/dev/null || true
fi
rm -f /etc/rc.d/rc.wangcontrol /usr/local/bin/wangcontrol-agent /usr/local/bin/wangcontrol-ctl
rm -rf /var/run/wangcontrol /boot/config/plugins/wangcontrol
`
	} else {
		script = `sleep 1
HAS_RELAY=0
if [ -f /etc/systemd/system/wangcontrol-relay.service ] || systemctl is-active --quiet wangcontrol-relay 2>/dev/null; then
  HAS_RELAY=1
fi
for svc in wangcontrol-agent timcontrol-agent wangcontrol-desktop timcontrol-desktop; do
  systemctl disable --now "$svc" >/dev/null 2>&1 || true
  rm -f "/etc/systemd/system/${svc}.service"
done
rm -f /usr/local/bin/wangcontrol-agent /usr/local/bin/timcontrol-agent /usr/local/bin/wangcontrol-start-desktop.sh /usr/local/bin/timcontrol-start-desktop.sh
rm -f /etc/X11/xorg-wangcontrol-dummy.conf /etc/X11/xorg-timcontrol-dummy.conf
rm -f /etc/wangcontrol/agent.json /etc/timcontrol/agent.json
if [ "$HAS_RELAY" = "0" ]; then
  rm -f /usr/local/bin/wangcontrol-ctl /usr/local/bin/timcontrol-ctl
  rm -rf /etc/wangcontrol /etc/timcontrol
fi
systemctl daemon-reload >/dev/null 2>&1 || true
`
	}

	cmd := exec.Command("/bin/sh", "-c", script)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("failed to schedule Linux agent uninstall: %w", err)
	}
	return nil
}
