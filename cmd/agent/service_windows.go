//go:build windows

package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"time"

	"github.com/wangcontrol/wangcontrol/internal/session"
	"github.com/wangcontrol/wangcontrol/pkg/config"
	"golang.org/x/sys/windows/registry"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

const (
	winServiceName       = "WangControlAgent"
	legacyWinServiceName = "TimControlAgent"
)

type winService struct {
	cfg *config.AgentConfig
}

func (s *winService) Execute(args []string, r <-chan svc.ChangeRequest, changes chan<- svc.Status) (bool, uint32) {
	const accepted = svc.AcceptStop | svc.AcceptShutdown
	changes <- svc.Status{State: svc.StartPending}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	backend, err := NewSessionWorkerBackend()
	if err != nil {
		log.Printf("[service] worker backend init failed: %v", err)
		return false, 1
	}
	defer backend.Close()

	ag := NewAgent(s.cfg, backend)
	go func() {
		_ = ag.Run(ctx)
	}()

	changes <- svc.Status{State: svc.Running, Accepts: accepted}

	for c := range r {
		switch c.Cmd {
		case svc.Interrogate:
			changes <- c.CurrentStatus
		case svc.Stop, svc.Shutdown:
			changes <- svc.Status{State: svc.StopPending}
			cancel()
			return false, 0
		}
	}
	return false, 0
}

func runPlatformAgent(ctx context.Context, cfg *config.AgentConfig) error {
	isSvc, err := svc.IsWindowsService()
	if err == nil && isSvc {
		return svc.Run(winServiceName, &winService{cfg: cfg})
	}
	backend, err := session.NewLocalBackend()
	if err != nil {
		return err
	}
	defer backend.Close()
	return NewAgent(cfg, backend).Run(ctx)
}

func handleServiceCommand(cmd string, cfgPath string) (bool, error) {
	switch cmd {
	case "install":
		return true, installWindowsService(cfgPath)
	case "uninstall":
		return true, uninstallWindowsService()
	default:
		return false, nil
	}
}

func installWindowsService(cfgPath string) error {
	exePath, err := os.Executable()
	if err != nil {
		return err
	}

	// Enable SoftwareSASGeneration=3 so LocalSystem service can inject genuine Ctrl+Alt+Del (SendSAS).
	k, _, err := registry.CreateKey(registry.LOCAL_MACHINE, `SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System`, registry.SET_VALUE)
	if err == nil {
		_ = k.SetDWordValue("SoftwareSASGeneration", 3)
		_ = k.Close()
	}

	m, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("connect SCM (run as Administrator!): %w", err)
	}
	defer m.Disconnect()

	// Stop & clean up both current and legacy service names cleanly before creating WangControlAgent
	for _, oldName := range []string{winServiceName, legacyWinServiceName} {
		if existing, err := m.OpenService(oldName); err == nil {
			_, _ = existing.Control(svc.Stop)
			time.Sleep(1 * time.Second)
			_ = existing.Delete()
			_ = existing.Close()
			time.Sleep(1 * time.Second)
		}
	}

	s, err := m.CreateService(
		winServiceName,
		exePath,
		mgr.Config{
			DisplayName:      "WANG Control Remote Desktop Agent",
			Description:      "Full-privilege remote control service (LAN direct + VPS encrypted relay, UAC/Winlogon support)",
			StartType:        mgr.StartAutomatic,
			ServiceStartName: "LocalSystem",
		},
		"--config", cfgPath,
	)
	if err != nil {
		return fmt.Errorf("CreateService: %w", err)
	}
	defer s.Close()

	// Configure automatic recovery on crash (restart after 3s).
	_ = s.SetRecoveryActions([]mgr.RecoveryAction{
		{Type: mgr.ServiceRestart, Delay: 3 * time.Second},
		{Type: mgr.ServiceRestart, Delay: 5 * time.Second},
		{Type: mgr.ServiceRestart, Delay: 10 * time.Second},
	}, 86400)

	if err := s.Start(); err != nil {
		return fmt.Errorf("service created but start failed: %w", err)
	}
	log.Printf("WANG Control Windows Service (%s) installed as LocalSystem and started!", winServiceName)
	return nil
}

func uninstallWindowsService() error {
	m, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("connect SCM (run as Administrator!): %w", err)
	}
	defer m.Disconnect()

	s, err := m.OpenService(winServiceName)
	if err != nil {
		return fmt.Errorf("service not found: %w", err)
	}
	defer s.Close()

	_, _ = s.Control(svc.Stop)
	time.Sleep(1 * time.Second)
	if err := s.Delete(); err != nil {
		return err
	}
	log.Printf("WANG Control Windows Service (%s) uninstalled.", winServiceName)
	return nil
}
