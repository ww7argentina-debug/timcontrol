//go:build darwin

package session

import (
	"fmt"
	"os/exec"
	"syscall"
)

// ScheduleSelfUninstall spawns a detached shell that removes the LaunchAgent plist,
// WangControlAgent.app & agent config BEFORE calling launchctl bootout (so launchd
// cannot kill the cleanup shell mid-script and cannot respawn KeepAlive).
// Never touches WangControl.app controller.
func ScheduleSelfUninstall() error {
	const script = `sleep 1
UID_NUM="$(id -u)"
rm -f "${HOME}/Library/LaunchAgents/com.wangcontrol.agent.plist"
rm -rf "/Applications/WangControlAgent.app" "${HOME}/Applications/WangControlAgent.app"
rm -f "${HOME}/Library/Application Support/WangControl/agent.json" "${HOME}/Library/Application Support/WangControl/agent-cli.env" "${HOME}/Library/Application Support/WangControl/traffic.json"
rm -f "${HOME}/Library/Logs/WangControl/agent.log"
rmdir "${HOME}/Library/Logs/WangControl" 2>/dev/null || true
rm -f "/usr/local/bin/wangcontrol-agent-ctl" "${HOME}/.local/bin/wangcontrol-agent-ctl" 2>/dev/null || true
launchctl bootout "gui/${UID_NUM}/com.wangcontrol.agent" >/dev/null 2>&1 || true
`
	cmd := exec.Command("/bin/sh", "-c", script)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("failed to schedule macOS agent uninstall: %w", err)
	}
	return nil
}
