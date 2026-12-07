//go:build linux

package session

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"github.com/wangcontrol/wangcontrol/pkg/config"
)

const ctlScriptPath = "/usr/local/bin/wangcontrol-ctl"

func ensureCtlSupportsRelayRole(ctx context.Context, repo, token string) error {
	if raw, err := os.ReadFile(ctlScriptPath); err == nil {
		if bytes.Contains(raw, []byte("enable-relay)")) && bytes.Contains(raw, []byte("WANGCONTROL_RELAY_RESULT|")) {
			return nil
		}
	}
	if repo == "" {
		repo = config.DefaultGitHubRepo
	}
	dlURL := fmt.Sprintf("https://github.com/%s/releases/latest/download/wangcontrol-linux.sh", strings.Trim(repo, "/"))
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, dlURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "WangControl/"+config.Version)
	if strings.TrimSpace(token) != "" {
		req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(token))
	}
	client := &http.Client{Timeout: 30 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("下载管理脚本失败: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("下载管理脚本失败 (HTTP %d)", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 2*1024*1024))
	if err != nil {
		return err
	}
	if !bytes.Contains(body, []byte("enable-relay)")) {
		return fmt.Errorf("远端管理脚本版本过旧，未包含 enable-relay 命令")
	}
	tmp := ctlScriptPath + ".tmp"
	if err := os.WriteFile(tmp, body, 0o755); err != nil {
		return fmt.Errorf("写入管理脚本失败: %w", err)
	}
	if err := os.Rename(tmp, ctlScriptPath); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("替换管理脚本失败: %w", err)
	}
	return nil
}

// PromoteToRelay installs & starts wangcontrol-relay on this Linux VPS (optionally with Auto-TLS domain)
// without touching agent.json (the caller hot-reloads agent.json cleanly in-process).
func PromoteToRelay(cfg *config.AgentConfig, domain string, relayPort int, tlsPort int, relaySecret string, repo string, token string) (*RelayRoleResult, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 95*time.Second)
	defer cancel()

	if repo == "" && cfg != nil {
		repo = cfg.GitHubRepo
	}
	if repo == "" {
		repo = config.DefaultGitHubRepo
	}
	if token == "" && cfg != nil {
		token = cfg.GitHubToken
	}

	if err := ensureCtlSupportsRelayRole(ctx, repo, token); err != nil {
		return nil, err
	}

	args := []string{"enable-relay", "--no-agent-touch", "--repo", repo}
	if d := strings.TrimSpace(domain); d != "" {
		args = append(args, "--domain", d)
	}
	if relayPort > 0 && relayPort <= 65535 {
		args = append(args, "--port", strconv.Itoa(relayPort))
	}
	if tlsPort > 0 && tlsPort <= 65535 {
		args = append(args, "--tls-port", strconv.Itoa(tlsPort))
	}
	if sec := strings.TrimSpace(relaySecret); sec != "" {
		args = append(args, "--relay-secret", sec)
	}
	if tok := strings.TrimSpace(token); tok != "" {
		args = append(args, "--token", tok)
	}

	cmd := exec.CommandContext(ctx, ctlScriptPath, args...)
	outBytes, err := cmd.CombinedOutput()
	out := string(outBytes)
	if err != nil {
		tail := strings.TrimSpace(out)
		if len(tail) > 400 {
			tail = tail[len(tail)-400:]
		}
		return nil, fmt.Errorf("部署中转服务失败: %v (%s)", err, tail)
	}
	res, err := parseRelayRoleOutput(out)
	if err != nil {
		return nil, err
	}
	log.Printf("[relay-role] promoted Linux VPS to Relay host: url=%s local=%s tls=%v", res.PublicURL, res.LocalURL, res.TLSEnabled)
	return res, nil
}

// StopAndRemoveLocalRelay stops & removes the co-located wangcontrol-relay systemd service
// and binary while preserving agent.json, traffic.json, and TLS cert cache.
func StopAndRemoveLocalRelay() {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	_ = exec.CommandContext(ctx, "systemctl", "disable", "--now", "wangcontrol-relay").Run()
	_ = os.Remove("/etc/systemd/system/wangcontrol-relay.service")
	_ = os.Remove("/usr/local/bin/wangcontrol-relay")
	_ = os.Remove("/etc/wangcontrol/relay.json")
	_ = exec.CommandContext(ctx, "systemctl", "daemon-reload").Run()
	log.Printf("[relay-role] stopped and removed local wangcontrol-relay service (demoted to Public VPS)")
}
