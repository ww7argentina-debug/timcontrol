//go:build windows

package updater

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
)

const (
	winCreateNewProcessGroup = 0x00000200
	winCreateNoWindow        = 0x08000000
)

func syncUnraidFlashBinary(_ string) {}

func winSysPowerShellPath() string {
	sysRoot := os.Getenv("SystemRoot")
	if sysRoot == "" {
		sysRoot = `C:\Windows`
	}
	return filepath.Join(sysRoot, `System32\WindowsPowerShell\v1.0\powershell.exe`)
}

// RestartServiceNow launches a detached hidden PowerShell helper that waits briefly,
// stops the Windows service cleanly, and starts the newly upgraded binary.
// Note: NEVER combine DETACHED_PROCESS with CREATE_NO_WINDOW — Windows CreateProcessW
// rejects that combination with ERROR_INVALID_PARAMETER (87)!
func RestartServiceNow(component string) error {
	svcName := "WangControlAgent"
	if component == "relay" {
		svcName = "WangControlRelay"
	}
	psScript := fmt.Sprintf(
		"Start-Sleep -Seconds 1; Stop-Service -Name '%s' -Force -ErrorAction SilentlyContinue; Start-Sleep -Seconds 2; Start-Service -Name '%s'",
		svcName, svcName,
	)
	cmd := exec.Command(winSysPowerShellPath(), "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: winCreateNewProcessGroup | winCreateNoWindow,
	}
	return cmd.Start()
}
