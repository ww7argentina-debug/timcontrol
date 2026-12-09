//go:build linux

package session

import (
	"fmt"
	"os"
	"os/exec"
	"syscall"
	"time"
)

// ScheduleSelfUninstall spawns a detached background cleanup shell that waits ~1s
// (so the encrypted ControlResp flushes cleanly) and then stops & removes the Linux / UNRAID agent.
// Safety:
//   - If a co-located wangcontrol-relay service is installed, relay binaries and relay/vault configs are preserved.
//   - On systemd Linux, writes the cleanup script to a temporary file and runs it via `systemd-run --no-block --collect`
//     so: (1) systemd never performs `$`/`${...}` unit-file expansion on script body, (2) the script runs outside
//     wangcontrol-agent.service's cgroup and stops the agent FIRST (waiting for graceful traffic.json flush to finish)
//     before wiping all unit files, binaries, and /etc/wangcontrol with zero residual files.
func ScheduleSelfUninstall() error {
	// Detect UNRAID flash plugin directory vs standard systemd Linux
	isUnraid := false
	if st, err := os.Stat("/boot/config/plugins/wangcontrol"); err == nil && st.IsDir() {
		isUnraid = true
	}

	if isUnraid {
		const unraidScript = `sleep 1
if [ -x /etc/rc.d/rc.wangcontrol-agent ]; then /etc/rc.d/rc.wangcontrol-agent stop >/dev/null 2>&1 || true; fi
if [ -x /etc/rc.d/rc.wangcontrol ]; then /etc/rc.d/rc.wangcontrol stop >/dev/null 2>&1 || true; fi
for pf in /var/run/wangcontrol/watchdog.pid /var/run/wangcontrol/agent.pid; do
  if [ -f "$pf" ]; then
    pid="$(cat "$pf" 2>/dev/null || true)"
    [ -n "$pid" ] && kill "$pid" >/dev/null 2>&1 || true
  fi
done
pkill -x wangcontrol-agent >/dev/null 2>&1 || true
sleep 1
if [ -f /boot/config/go ]; then
  tmp="/boot/config/go.wc.$$"
  awk '
    /# >>> WANG Control Unraid >>>/ { skip=1; next }
    /# <<< WANG Control Unraid <<</ { skip=0; next }
    !skip { print }
  ' /boot/config/go > "$tmp" && mv -f "$tmp" /boot/config/go || rm -f "$tmp"
fi
rm -f /etc/rc.d/rc.wangcontrol-agent /etc/rc.d/rc.wangcontrol \
      /usr/local/bin/wangcontrol-agent \
      /usr/local/sbin/wangcontrol-ctl /usr/local/bin/wangcontrol-ctl \
      /var/log/wangcontrol-agent.log
rm -rf /var/run/wangcontrol /boot/config/plugins/wangcontrol
`
		cmd := exec.Command("/bin/sh", "-c", unraidScript)
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		if err := cmd.Start(); err != nil {
			return fmt.Errorf("failed to schedule UNRAID agent uninstall: %w", err)
		}
		return nil
	}

	// Primary path (systemd Linux): run an independent transient unit from a temp script file so
	// systemd stops wangcontrol-agent cleanly first (draining any traffic.json shutdown flush) and
	// then deletes every unit file, binary, and /etc/wangcontrol cleanly with zero leftovers.
	const systemdScript = `#!/bin/sh
sleep 1
HAS_RELAY=0
if [ -f /etc/systemd/system/wangcontrol-relay.service ] || systemctl is-active --quiet wangcontrol-relay 2>/dev/null; then
  HAS_RELAY=1
fi
for svc in wangcontrol-desktop timcontrol-desktop timcontrol-agent wangcontrol-agent; do
  systemctl disable --now "$svc" >/dev/null 2>&1 || true
done
pkill -x wangcontrol-agent >/dev/null 2>&1 || true
pkill -x timcontrol-agent >/dev/null 2>&1 || true
sleep 1
rm -f /etc/systemd/system/wangcontrol-agent.service \
      /etc/systemd/system/timcontrol-agent.service \
      /etc/systemd/system/wangcontrol-desktop.service \
      /etc/systemd/system/timcontrol-desktop.service
rm -f /usr/local/bin/wangcontrol-agent /usr/local/bin/timcontrol-agent \
      /usr/local/bin/wangcontrol-start-desktop.sh /usr/local/bin/timcontrol-start-desktop.sh
rm -f /etc/X11/xorg-wangcontrol-dummy.conf /etc/X11/xorg-timcontrol-dummy.conf
rm -f /etc/wangcontrol/agent.json /etc/timcontrol/agent.json \
      /etc/wangcontrol/cli.env /etc/timcontrol/cli.env
if [ "$HAS_RELAY" = "0" ]; then
  rm -f /usr/local/bin/wangcontrol-ctl /usr/local/bin/timcontrol-ctl
  rm -rf /etc/wangcontrol /etc/timcontrol
fi
systemctl daemon-reload >/dev/null 2>&1 || true
systemctl reset-failed >/dev/null 2>&1 || true
rm -f "$0"
`
	if sdRun, err := exec.LookPath("systemd-run"); err == nil {
		if tmpFile, terr := os.CreateTemp("/tmp", "wangcontrol-uninstall-*.sh"); terr == nil {
			tmpPath := tmpFile.Name()
			_, werr := tmpFile.WriteString(systemdScript)
			_ = tmpFile.Chmod(0700)
			_ = tmpFile.Close()
			if werr == nil {
				unit := fmt.Sprintf("wangcontrol-uninstall-%d", time.Now().Unix())
				runCmd := exec.Command(sdRun, "--no-block", "--collect", "--unit="+unit, "/bin/sh", tmpPath)
				if rerr := runCmd.Run(); rerr == nil {
					return nil
				}
			}
			_ = os.Remove(tmpPath)
		}
	}

	// Fallback path (non-systemd or restricted D-Bus): remove files before stopping so cgroup kill cannot leave files behind
	const fallbackScript = `sleep 1
HAS_RELAY=0
if [ -f /etc/systemd/system/wangcontrol-relay.service ] || systemctl is-active --quiet wangcontrol-relay 2>/dev/null; then
  HAS_RELAY=1
fi
for svc in wangcontrol-agent timcontrol-agent wangcontrol-desktop timcontrol-desktop; do
  systemctl disable "$svc" >/dev/null 2>&1 || true
done
rm -f /etc/systemd/system/wangcontrol-agent.service \
      /etc/systemd/system/timcontrol-agent.service \
      /etc/systemd/system/wangcontrol-desktop.service \
      /etc/systemd/system/timcontrol-desktop.service
rm -f /usr/local/bin/wangcontrol-agent /usr/local/bin/timcontrol-agent \
      /usr/local/bin/wangcontrol-start-desktop.sh /usr/local/bin/timcontrol-start-desktop.sh
rm -f /etc/X11/xorg-wangcontrol-dummy.conf /etc/X11/xorg-timcontrol-dummy.conf
rm -f /etc/wangcontrol/agent.json /etc/timcontrol/agent.json \
      /etc/wangcontrol/cli.env /etc/timcontrol/cli.env
if [ "$HAS_RELAY" = "0" ]; then
  rm -f /usr/local/bin/wangcontrol-ctl /usr/local/bin/timcontrol-ctl
  rm -rf /etc/wangcontrol /etc/timcontrol
fi
systemctl daemon-reload >/dev/null 2>&1 || true
for svc in wangcontrol-desktop timcontrol-desktop timcontrol-agent wangcontrol-agent; do
  systemctl stop "$svc" >/dev/null 2>&1 || true
done
pkill -x wangcontrol-agent >/dev/null 2>&1 || true
pkill -x timcontrol-agent >/dev/null 2>&1 || true
sleep 1
if [ "$HAS_RELAY" = "0" ]; then
  rm -rf /etc/wangcontrol /etc/timcontrol
fi
systemctl daemon-reload >/dev/null 2>&1 || true
systemctl reset-failed >/dev/null 2>&1 || true
`
	cmd := exec.Command("/bin/sh", "-c", fallbackScript)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("failed to schedule Linux agent uninstall: %w", err)
	}
	return nil
}
