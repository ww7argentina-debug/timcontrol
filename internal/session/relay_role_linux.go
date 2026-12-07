//go:build linux

package session

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/wangcontrol/wangcontrol/pkg/config"
	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

const ctlScriptPath = "/usr/local/bin/wangcontrol-ctl"

var ssProcRe = regexp.MustCompile(`users:\(\("([^"]+)"`)

// InspectRelayEnv probes port 443 occupancy and scans standard Linux SSL certificate stores
// (acme.sh, Let's Encrypt, BT Panel, 1Panel, Nginx) using real X.509 certificate parsing.
func InspectRelayEnv() *protocol.RelayEnvInfo {
	info := &protocol.RelayEnvInfo{
		RecommendedTLS: 443,
	}

	// 1. Detect Port 443 occupancy & process name
	if conn, err := net.DialTimeout("tcp", "127.0.0.1:443", 250*time.Millisecond); err == nil {
		_ = conn.Close()
		info.Port443Busy = true
	} else if conn6, err := net.DialTimeout("tcp", "[::1]:443", 250*time.Millisecond); err == nil {
		_ = conn6.Close()
		info.Port443Busy = true
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if out, err := exec.CommandContext(ctx, "ss", "-tlnp", "sport", "=", ":443").Output(); err == nil {
		lines := strings.Split(string(out), "\n")
		for _, ln := range lines {
			if !strings.Contains(ln, ":443") {
				continue
			}
			info.Port443Busy = true
			if m := ssProcRe.FindStringSubmatch(ln); len(m) > 1 {
				proc := m[1]
				lc := strings.ToLower(proc)
				if strings.Contains(lc, "wangcontrol-rel") || strings.Contains(lc, "timcontrol-rela") {
					info.Port443Busy = false
				} else {
					info.Port443Process = proc
				}
				break
			}
		}
	}
	if info.Port443Busy {
		info.RecommendedTLS = 17881
	}

	// 2. Scan standard SSL cert directories for valid cert/key pairs
	type candidate struct {
		cert   string
		key    string
		source string
	}
	var cands []candidate
	seenPair := make(map[string]struct{})
	addCand := func(cert, key, source string) {
		k := cert + "|" + key
		if _, ok := seenPair[k]; ok {
			return
		}
		seenPair[k] = struct{}{}
		cands = append(cands, candidate{cert: cert, key: key, source: source})
	}

	// acme.sh (/root/.acme.sh & /home/*/.acme.sh)
	acmeRoots := []string{"/root/.acme.sh"}
	if homes, err := filepath.Glob("/home/*/.acme.sh"); err == nil {
		acmeRoots = append(acmeRoots, homes...)
	}
	skipAcme := map[string]bool{
		"ca": true, "deploy": true, "dnsapi": true, "notify": true,
	}
	for _, root := range acmeRoots {
		entries, err := os.ReadDir(root)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if !e.IsDir() || skipAcme[e.Name()] {
				continue
			}
			dir := filepath.Join(root, e.Name())
			dom := strings.TrimSuffix(e.Name(), "_ecc")
			keyPath := filepath.Join(dir, dom+".key")
			if _, err := os.Stat(keyPath); err != nil {
				continue
			}
			for _, certName := range []string{"fullchain.cer", dom + ".cer"} {
				cp := filepath.Join(dir, certName)
				if _, err := os.Stat(cp); err == nil {
					addCand(cp, keyPath, "acme.sh")
					break
				}
			}
		}
	}

	// Let's Encrypt (/etc/letsencrypt/live/*)
	if dirs, err := os.ReadDir("/etc/letsencrypt/live"); err == nil {
		for _, e := range dirs {
			if !e.IsDir() {
				continue
			}
			dir := filepath.Join("/etc/letsencrypt/live", e.Name())
			addCand(filepath.Join(dir, "fullchain.pem"), filepath.Join(dir, "privkey.pem"), "Let's Encrypt")
		}
	}

	// BT Panel (/www/server/panel/vhost/cert/*)
	if dirs, err := os.ReadDir("/www/server/panel/vhost/cert"); err == nil {
		for _, e := range dirs {
			if !e.IsDir() {
				continue
			}
			dir := filepath.Join("/www/server/panel/vhost/cert", e.Name())
			addCand(filepath.Join(dir, "fullchain.pem"), filepath.Join(dir, "privkey.pem"), "宝塔面板")
		}
	}

	// 1Panel OpenResty (/opt/1panel/apps/openresty/**/ssl)
	if matches, err := filepath.Glob("/opt/1panel/apps/openresty/*/www/sites/*/ssl/fullchain.pem"); err == nil {
		for _, cp := range matches {
			addCand(cp, filepath.Join(filepath.Dir(cp), "privkey.pem"), "1Panel")
		}
	}
	if matches, err := filepath.Glob("/opt/1panel/apps/openresty/openresty/www/sites/*/ssl/fullchain.pem"); err == nil {
		for _, cp := range matches {
			addCand(cp, filepath.Join(filepath.Dir(cp), "privkey.pem"), "1Panel")
		}
	}

	// Nginx (/etc/nginx/ssl & /etc/nginx/certs)
	for _, nDir := range []string{"/etc/nginx/ssl", "/etc/nginx/certs"} {
		entries, err := os.ReadDir(nDir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".key") {
				continue
			}
			base := strings.TrimSuffix(e.Name(), ".key")
			kp := filepath.Join(nDir, e.Name())
			for _, ext := range []string{".pem", ".crt", ".cer", "_fullchain.pem"} {
				cp := filepath.Join(nDir, base+ext)
				if _, err := os.Stat(cp); err == nil {
					addCand(cp, kp, "Nginx")
					break
				}
			}
		}
	}

	now := time.Now()
	bestByDomain := make(map[string]protocol.DetectedCert)
	for _, c := range cands {
		parsed := inspectCertPairFile(c.cert, c.key, c.source, now)
		for _, dc := range parsed {
			if dc.Expired {
				continue
			}
			if prev, ok := bestByDomain[dc.Domain]; !ok || dc.DaysLeft > prev.DaysLeft {
				bestByDomain[dc.Domain] = dc
			}
		}
	}

	certs := make([]protocol.DetectedCert, 0, len(bestByDomain))
	for _, dc := range bestByDomain {
		certs = append(certs, dc)
	}
	// Prefer exact non-wildcard domains first, then longest validity, then alphabetical
	sort.Slice(certs, func(i, j int) bool {
		if certs[i].IsWildcard != certs[j].IsWildcard {
			return !certs[i].IsWildcard
		}
		if certs[i].DaysLeft != certs[j].DaysLeft {
			return certs[i].DaysLeft > certs[j].DaysLeft
		}
		return certs[i].Domain < certs[j].Domain
	})
	if len(certs) > 12 {
		certs = certs[:12]
	}
	info.Certs = certs
	return info
}

func ensureCtlSupportsRelayRole(ctx context.Context, repo, token string) error {
	if raw, err := os.ReadFile(ctlScriptPath); err == nil {
		if bytes.Contains(raw, []byte("enable-relay)")) &&
			bytes.Contains(raw, []byte("WANGCONTROL_RELAY_RESULT|")) &&
			bytes.Contains(raw, []byte("explicit_cert_pair")) {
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

// PromoteToRelay installs & starts wangcontrol-relay on this Linux VPS (optionally with Auto-TLS domain
// and/or explicit detected cert/key pair) without touching agent.json (caller hot-reloads in-process).
func PromoteToRelay(cfg *config.AgentConfig, domain string, relayPort int, tlsPort int, relaySecret string, certPath string, keyPath string, repo string, token string) (*RelayRoleResult, error) {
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
	if cp, kp := strings.TrimSpace(certPath), strings.TrimSpace(keyPath); cp != "" && kp != "" {
		args = append(args, "--cert", cp, "--key", kp)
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
