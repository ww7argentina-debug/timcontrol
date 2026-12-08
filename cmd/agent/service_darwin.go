//go:build darwin && cgo

package main

/*
#cgo CFLAGS: -x objective-c -fobjc-arc -mmacosx-version-min=13.0
#cgo LDFLAGS: -framework AppKit -framework Foundation -mmacosx-version-min=13.0
#include "tray_darwin.h"
#include <stdlib.h>
*/
import "C"

import (
	"context"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"unsafe"

	"github.com/wangcontrol/wangcontrol/internal/capture"
	"github.com/wangcontrol/wangcontrol/internal/clipboard"
	"github.com/wangcontrol/wangcontrol/internal/session"
	"github.com/wangcontrol/wangcontrol/pkg/config"
	"github.com/wangcontrol/wangcontrol/pkg/sysinfo"
	"github.com/wangcontrol/wangcontrol/pkg/updater"
)

var (
	darwinTrayMu     sync.RWMutex
	darwinTrayAgent  *Agent
	darwinTrayCfg    *config.AgentConfig
	darwinTrayCancel context.CancelFunc
)

func copyCString(dst *C.char, dstLen int, s string) {
	if dst == nil || dstLen <= 0 {
		return
	}
	b := []byte(s)
	if len(b) >= dstLen {
		b = b[:dstLen-1]
	}
	slice := unsafe.Slice((*byte)(unsafe.Pointer(dst)), dstLen)
	copy(slice, b)
	slice[len(b)] = 0
}

func runPlatformAgent(ctx context.Context, cfg *config.AgentConfig) error {
	// Lock main goroutine to OS thread 0 so macOS AppKit NSApplication runs safely on the main thread.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	// Initialize headless Mac mini virtual display preset (auto / off / 1920x1080 / 2560x1440 / 3840x2160)
	if _, err := capture.ApplyDarwinVirtualDisplay(cfg.GetVirtualDisplay()); err != nil {
		log.Printf("[agent:darwin] virtual display init note: %v", err)
	}

	backend, err := session.NewLocalBackend()
	if err != nil {
		return err
	}
	defer backend.Close()

	agent := NewAgent(cfg, backend)

	// Pure CLI mode (--no-tray) skips AppKit menu bar for SSH / debugging sessions
	if flagNoTray {
		return agent.Run(ctx)
	}

	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	darwinTrayMu.Lock()
	darwinTrayAgent = agent
	darwinTrayCfg = cfg
	darwinTrayCancel = cancel
	darwinTrayMu.Unlock()

	agentErrCh := make(chan error, 1)
	go func() {
		err := agent.Run(runCtx)
		agentErrCh <- err
		C.wc_darwin_tray_stop()
	}()

	go func() {
		<-ctx.Done()
		C.wc_darwin_tray_stop()
	}()

	// Blocks on main thread until menu quit or signal cancellation
	C.wc_darwin_tray_run()
	cancel()

	select {
	case err := <-agentErrCh:
		return err
	default:
		return nil
	}
}

func runDesktopWorker(addr, token string) error {
	return fmt.Errorf("--worker is Windows-only")
}

func handleServiceCommand(cmd string, cfgPath string) (bool, error) {
	if cmd == "install" || cmd == "uninstall" {
		return true, fmt.Errorf("on macOS, use wangcontrol-mac-agent.sh to install or uninstall the LaunchAgent app")
	}
	return false, nil
}

func showDarwinAlert(title, msg string) {
	ct := C.CString(title)
	cm := C.CString(msg)
	defer C.free(unsafe.Pointer(ct))
	defer C.free(unsafe.Pointer(cm))
	C.wc_darwin_tray_show_alert(ct, cm)
}

//export wcDarwinTrayGetStatus
func wcDarwinTrayGetStatus(out *C.wc_darwin_tray_status_t) {
	if out == nil {
		return
	}
	darwinTrayMu.RLock()
	ag := darwinTrayAgent
	cfg := darwinTrayCfg
	darwinTrayMu.RUnlock()

	copyCString(&out.version[0], len(out.version), "v"+config.Version)
	if cfg != nil {
		copyCString(&out.device_name[0], len(out.device_name), cfg.GetDeviceName())
		vd := cfg.GetVirtualDisplay()
		if vd == "" {
			vd = "auto"
		}
		copyCString(&out.virtual_display[0], len(out.virtual_display), vd)

		ips := sysinfo.LocalIPv4s()
		port := cfg.LANPort
		if port <= 0 {
			port = config.DefaultAgentPort
		}
		if len(ips) > 0 {
			copyCString(&out.lan_summary[0], len(out.lan_summary), fmt.Sprintf("%s:%d", ips[0], port))
		} else {
			copyCString(&out.lan_summary[0], len(out.lan_summary), fmt.Sprintf("端口 :%d", port))
		}
	}

	if ag != nil {
		out.online = 1
		out.active_sessions = C.int(ag.ActiveSessionCount())
		conn, total := ag.ConnectedRelaySummary()
		if total > 0 {
			copyCString(&out.relay_summary[0], len(out.relay_summary), fmt.Sprintf("中转节点：已连 %d/%d 台", conn, total))
		} else {
			copyCString(&out.relay_summary[0], len(out.relay_summary), "中转节点：仅局域网直连")
		}
	}

	if capture.HasDarwinScreenPermission() {
		out.has_screen_perm = 1
	}
	if capture.HasDarwinAccessibilityPermission() {
		out.has_access_perm = 1
	}
}

//export wcDarwinTrayOpenScreenPerm
func wcDarwinTrayOpenScreenPerm() {
	go func() {
		capture.RequestDarwinScreenPermission()
		_ = exec.Command("open", "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture").Run()
	}()
}

//export wcDarwinTrayOpenAccessPerm
func wcDarwinTrayOpenAccessPerm() {
	go func() {
		capture.RequestDarwinAccessibilityPermission()
		_ = exec.Command("open", "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility").Run()
	}()
}

//export wcDarwinTraySetVirtualDisplay
func wcDarwinTraySetVirtualDisplay(preset *C.char) {
	mode := "auto"
	if preset != nil {
		mode = strings.TrimSpace(C.GoString(preset))
	}
	darwinTrayMu.RLock()
	cfg := darwinTrayCfg
	ag := darwinTrayAgent
	darwinTrayMu.RUnlock()

	if cfg != nil {
		cfg.SetVirtualDisplay(mode)
		if err := cfg.Save(); err != nil {
			log.Printf("[tray:darwin] save virtual_display=%q failed: %v", mode, err)
		}
	}
	if _, err := capture.ApplyDarwinVirtualDisplay(mode); err != nil {
		showDarwinAlert("虚拟显示器设置提示", fmt.Sprintf("切换虚拟显示器失败：%v", err))
		return
	}
	if ag != nil {
		ag.broadcastIdentityNow()
	}
}

//export wcDarwinTrayCopySecret
func wcDarwinTrayCopySecret() {
	darwinTrayMu.RLock()
	cfg := darwinTrayCfg
	darwinTrayMu.RUnlock()
	if cfg == nil {
		return
	}
	sec := cfg.GetAccessSecret()
	if sec == "" {
		showDarwinAlert("未设置访问密钥", "当前配置中没有访问密钥，请先通过「修改访问密码」设置。")
		return
	}
	if err := clipboard.Write(sec); err != nil {
		showDarwinAlert("复制失败", err.Error())
		return
	}
	showDarwinAlert("已复制访问密钥", "当前主机的端到端加密访问密钥已复制到剪贴板，可在另一台电脑的 WANG Control 中直接粘贴。")
}

//export wcDarwinTrayChangeSecret
func wcDarwinTrayChangeSecret(newSecret *C.char) C.int {
	if newSecret == nil {
		return -1
	}
	sec := strings.TrimSpace(C.GoString(newSecret))
	if len(sec) < 4 {
		return -1
	}
	darwinTrayMu.RLock()
	cfg := darwinTrayCfg
	darwinTrayMu.RUnlock()
	if cfg == nil {
		return -1
	}
	cfg.SetAccessSecret(sec)
	if err := cfg.Save(); err != nil {
		log.Printf("[tray:darwin] save new secret failed: %v", err)
		return -1
	}
	return 0
}

//export wcDarwinTrayWakeDisplay
func wcDarwinTrayWakeDisplay() {
	capture.WakeDarwinDisplay()
}

//export wcDarwinTrayCheckUpgrade
func wcDarwinTrayCheckUpgrade() {
	darwinTrayMu.RLock()
	cfg := darwinTrayCfg
	darwinTrayMu.RUnlock()
	go func() {
		repo, token := "", ""
		if cfg != nil {
			repo = cfg.GitHubRepo
			token = cfg.GitHubToken
		}
		res, err := updater.SelfUpgrade("agent", repo, token, false)
		if err != nil {
			showDarwinAlert("检查更新失败", err.Error())
			return
		}
		if res.Updated {
			showDarwinAlert("升级成功", res.Message+"\n正在自动重启后台服务...")
			_ = updater.RestartServiceNow("agent")
		} else {
			showDarwinAlert("已是最新版本", res.Message)
		}
	}()
}

//export wcDarwinTrayRestartService
func wcDarwinTrayRestartService() {
	go func() {
		if err := updater.RestartServiceNow("agent"); err != nil {
			showDarwinAlert("重启失败", err.Error())
		}
	}()
}

//export wcDarwinTrayOpenLogs
func wcDarwinTrayOpenLogs() {
	go func() {
		home, _ := os.UserHomeDir()
		logPath := filepath.Join(home, "Library", "Logs", "WangControl", "agent.log")
		if _, err := os.Stat(logPath); err != nil {
			_ = os.MkdirAll(filepath.Dir(logPath), 0755)
			_ = os.WriteFile(logPath, []byte("WANG Control Agent log initialized.\n"), 0644)
		}
		_ = exec.Command("open", "-a", "Console", logPath).Run()
	}()
}

//export wcDarwinTrayQuit
func wcDarwinTrayQuit() {
	darwinTrayMu.RLock()
	cancel := darwinTrayCancel
	darwinTrayMu.RUnlock()
	if cancel != nil {
		cancel()
	}
	// If running under LaunchAgent with KeepAlive=true, bootout cleanly so quitting actually stops it.
	go func() {
		uid := os.Getuid()
		_ = exec.Command("launchctl", "bootout", fmt.Sprintf("gui/%d/com.wangcontrol.agent", uid)).Run()
	}()
	C.wc_darwin_tray_stop()
}
