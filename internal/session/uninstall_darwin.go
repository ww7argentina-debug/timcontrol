//go:build darwin

package session

import (
	"fmt"
	"os/exec"
	"syscall"
)

// ScheduleSelfUninstall spawns a detached shell that cleanly unloads the macOS LaunchAgent
// and removes WangControlAgent.app & agent config (never touching WangControl.app controller).
func ScheduleSelfUninstall() error {
	const script = `sleep 1
UID_NUM="$(id -u)"
launchctl bootout "gui/${UID_NUM}/com.wangcontrol.agent" >/dev/null 2>&1 || true
rm -f "${HOME}/Library/LaunchAgents/com.wangcontrol.agent.plist"
rm -rf "/Applications/WangControlAgent.app" "${HOME}/Applications/WangControlAgent.app"
rm -f "${HOME}/Library/Application Support/WangControl/agent.json" "${HOME}/Library/Application Support/WangControl/agent-cli.env"
rm -f "${HOME}/Library/Logs/WangControl/agent.log"
rm -f "/usr/local/bin/wangcontrol-agent-ctl" "${HOME}/.local/bin/wangcontrol-agent-ctl" 2>/dev/null || true
`
	cmd := exec.Command("/bin/sh", "-c", script)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("failed to schedule macOS agent uninstall: %w", err)
	}
	return nil
}
