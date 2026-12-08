//go:build !windows && !(darwin && cgo)

package main

import (
	"context"
	"fmt"

	"github.com/wangcontrol/wangcontrol/internal/session"
	"github.com/wangcontrol/wangcontrol/pkg/config"
	"github.com/wangcontrol/wangcontrol/pkg/updater"
)

func runPlatformAgent(ctx context.Context, cfg *config.AgentConfig) error {
	updater.RepairLinuxSystemdUnit()
	backend, err := session.NewLocalBackend()
	if err != nil {
		return err
	}
	defer backend.Close()
	return NewAgent(cfg, backend).Run(ctx)
}

func runDesktopWorker(addr, token string) error {
	return fmt.Errorf("--worker is Windows-only")
}

func handleServiceCommand(cmd string, cfgPath string) (bool, error) {
	if cmd == "install" || cmd == "uninstall" {
		return true, fmt.Errorf("on Ubuntu/Linux, use deploy/ubuntu/install-agent.sh to install the systemd root service")
	}
	return false, nil
}
