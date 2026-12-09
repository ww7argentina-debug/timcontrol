//go:build windows

package session

import (
	"fmt"
	"os/exec"
	"syscall"
)

// ScheduleSelfUninstall spawns a detached Windows cleanup command that waits ~1s
// for the encrypted ControlResp to flush, then stops/deletes the WangControlAgent service,
// removes firewall rules, and cleans up binaries and config.
func ScheduleSelfUninstall() error {
	const batch = `ping -n 2 127.0.0.1 >nul & ` +
		`sc stop WangControlAgent >nul 2>&1 & ` +
		`sc delete WangControlAgent >nul 2>&1 & ` +
		`sc stop TimControlAgent >nul 2>&1 & ` +
		`sc delete TimControlAgent >nul 2>&1 & ` +
		`schtasks /Delete /TN "TimControlTray" /F >nul 2>&1 & ` +
		`ping -n 2 127.0.0.1 >nul & ` +
		`taskkill /F /IM wangcontrol-agent.exe >nul 2>&1 & ` +
		`netsh advfirewall firewall delete rule name="WangControl Agent LAN" >nul 2>&1 & ` +
		`netsh advfirewall firewall delete rule name="WangControl Agent Discovery" >nul 2>&1 & ` +
		`netsh advfirewall firewall delete rule name="TimControl Agent LAN" >nul 2>&1 & ` +
		`netsh advfirewall firewall delete rule name="TimControl Agent Discovery" >nul 2>&1 & ` +
		`powershell -NoProfile -NonInteractive -WindowStyle Hidden -Command "$p=[Environment]::GetEnvironmentVariable('Path','Machine'); if($p){ $n=($p -split ';' | Where-Object { $_ -and ($_ -ne 'C:\Program Files\WangControl') -and ($_ -ne 'C:\Program Files\TimControl') }) -join ';'; if($n -ne $p){ [Environment]::SetEnvironmentVariable('Path',$n,'Machine') } }" >nul 2>&1 & ` +
		`rmdir /S /Q "C:\Program Files\WangControl" >nul 2>&1 & ` +
		`rmdir /S /Q "C:\ProgramData\WangControl" >nul 2>&1`

	cmd := exec.Command("cmd.exe", "/C", batch)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: 0x08000000 | 0x00000008, // CREATE_NO_WINDOW | DETACHED_PROCESS
	}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("failed to schedule Windows agent uninstall: %w", err)
	}
	return nil
}
