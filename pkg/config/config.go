package config

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
)

const (
	Version           = "1.6.11"
	DefaultGitHubRepo = "wwintj/wangcontrol"
	DefaultRelayPort  = 17880
	DefaultAgentPort  = 17890
	DefaultBeaconPort = 17891
)

// RelayConfig holds configuration for wangcontrol-relay (deployed on VPS).
type RelayConfig struct {
	ListenAddr      string `json:"listen_addr"`
	LocalAddr       string `json:"local_addr,omitempty"`        // optional loopback plain WS/HTTP listener (e.g. 127.0.0.1:17880) when ListenAddr uses TLS
	RelaySecret     string `json:"relay_secret"`
	TLSCert         string `json:"tls_cert,omitempty"`
	TLSKey          string `json:"tls_key,omitempty"`
	AutoTLSDomain   string `json:"auto_tls_domain,omitempty"`   // automatic Let's Encrypt cert via TLS-ALPN-01 on :443 (no Nginx/Caddy/port 80 needed)
	AutoTLSCacheDir string `json:"auto_tls_cache_dir,omitempty"`
	GitHubRepo      string `json:"github_repo,omitempty"`
	GitHubToken     string `json:"github_token,omitempty"`
}

// RelayEndpoint represents one configured VPS relay server (for multi-relay active-active failover).
type RelayEndpoint struct {
	URL    string `json:"url"`
	Secret string `json:"secret,omitempty"`
}

// ProbeTarget defines a persisted TCPing target (e.g. CT / CU / CM carrier probes).
type ProbeTarget struct {
	Key    string `json:"key"`
	Label  string `json:"label"`
	Target string `json:"target"`
}

// AgentConfig holds configuration for timcontrol-agent (installed on Windows / Ubuntu targets).
type AgentConfig struct {
	mu                sync.RWMutex
	onRelaysChanged   func()          `json:"-"`
	onIdentityChanged func()          `json:"-"`
	ConfigPath        string          `json:"-"`
	DeviceID     string          `json:"device_id"`
	DeviceName   string          `json:"device_name"`
	Group        string          `json:"group"`
	RelayURL     string          `json:"relay_url"`        // primary relay URL (also supports comma-separated URLs)
	RelaySecret  string          `json:"relay_secret"`     // primary/default relay secret
	Relays       []RelayEndpoint `json:"relays,omitempty"` // optional additional relays for active-active multi-relay
	AccessSecret string          `json:"access_secret"`    // E2EE secret shared only between your Mac and this Agent
	LANPort      int             `json:"lan_port"`                // direct-connect WebSocket port (default 17890)
	EnableLAN    bool            `json:"enable_lan"`              // allow ultra-low-latency direct TCP connection
	EnableBeacon bool            `json:"enable_beacon"`           // broadcast presence on local LAN UDP 17891
	DirectPolicy   string          `json:"direct_policy,omitempty"`   // ""=auto, "enabled"=direct TCP on, "disabled"=relay-only (--no-lan)
	VirtualDisplay string          `json:"virtual_display,omitempty"` // macOS headless Mac mini virtual display: ""/"auto", "off", "1920x1080", "2560x1440", "3840x2160"
	GitHubRepo     string          `json:"github_repo,omitempty"`
	GitHubToken    string          `json:"github_token,omitempty"`
	ProbeTargets   []ProbeTarget   `json:"probe_targets,omitempty"`
}

// AllRelays returns the deduplicated ordered list of all configured relay endpoints.
func (c *AgentConfig) AllRelays() []RelayEndpoint {
	c.mu.RLock()
	defer c.mu.RUnlock()

	var out []RelayEndpoint
	seen := make(map[string]struct{})
	add := func(rawURL, sec string) {
		u := strings.TrimRight(strings.TrimSpace(rawURL), "/")
		if u == "" {
			return
		}
		if sec == "" {
			sec = c.RelaySecret
		}
		key := strings.ToLower(u)
		if _, ok := seen[key]; ok {
			return
		}
		seen[key] = struct{}{}
		out = append(out, RelayEndpoint{URL: u, Secret: sec})
	}

	// Primary relay_url (supports optional comma-separated URLs)
	for _, part := range strings.Split(c.RelayURL, ",") {
		add(part, c.RelaySecret)
	}
	// Additional structured relays[]
	for _, ep := range c.Relays {
		add(ep.URL, ep.Secret)
	}
	return out
}

// UpsertRelay adds or updates an additional relay endpoint cleanly (deduplicated by URL).
func (c *AgentConfig) UpsertRelay(rawURL, secret string) {
	u := strings.TrimRight(strings.TrimSpace(rawURL), "/")
	if u == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if strings.EqualFold(strings.TrimRight(strings.TrimSpace(c.RelayURL), "/"), u) {
		if secret != "" {
			c.RelaySecret = secret
		}
		return
	}
	if strings.TrimSpace(c.RelayURL) == "" {
		c.RelayURL = u
		if secret != "" {
			c.RelaySecret = secret
		}
		return
	}
	for i := range c.Relays {
		if strings.EqualFold(strings.TrimRight(strings.TrimSpace(c.Relays[i].URL), "/"), u) {
			c.Relays[i].URL = u
			if secret != "" {
				c.Relays[i].Secret = secret
			}
			return
		}
	}
	c.Relays = append(c.Relays, RelayEndpoint{URL: u, Secret: secret})
}

// IsLoopbackRelayURL reports whether a relay URL points to local loopback (127.0.0.1/localhost/::1).
func IsLoopbackRelayURL(raw string) bool {
	return isLoopbackRelayURL(raw)
}

func isLoopbackRelayURL(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" {
		return false
	}
	if !strings.Contains(s, "://") {
		s = "ws://" + s
	}
	u, err := url.Parse(s)
	if err != nil {
		return false
	}
	h := strings.ToLower(u.Hostname())
	return h == "127.0.0.1" || h == "localhost" || h == "::1"
}

// ReplaceRelays replaces the agent's relay list safely, optionally preserving any co-located
// loopback relay (127.0.0.1/localhost) so a VPS running its own relay keeps zero-hop local registration.
// Returns the previous values so the caller can roll back if saving to disk fails.
func (c *AgentConfig) ReplaceRelays(incoming []RelayEndpoint, keepLoopback bool) (oldURL, oldSec string, oldList []RelayEndpoint) {
	c.mu.Lock()
	defer c.mu.Unlock()

	oldURL = c.RelayURL
	oldSec = c.RelaySecret
	oldList = append([]RelayEndpoint(nil), c.Relays...)

	var existing []RelayEndpoint
	for _, part := range strings.Split(c.RelayURL, ",") {
		u := strings.TrimRight(strings.TrimSpace(part), "/")
		if u != "" {
			existing = append(existing, RelayEndpoint{URL: u, Secret: c.RelaySecret})
		}
	}
	for _, ep := range c.Relays {
		u := strings.TrimRight(strings.TrimSpace(ep.URL), "/")
		if u != "" {
			sec := ep.Secret
			if sec == "" {
				sec = c.RelaySecret
			}
			existing = append(existing, RelayEndpoint{URL: u, Secret: sec})
		}
	}

	var merged []RelayEndpoint
	seen := make(map[string]int)
	add := func(rawURL, sec string) {
		u := strings.TrimRight(strings.TrimSpace(rawURL), "/")
		if u == "" {
			return
		}
		key := strings.ToLower(u)
		if idx, ok := seen[key]; ok {
			if sec != "" {
				merged[idx].Secret = sec
			}
			return
		}
		seen[key] = len(merged)
		merged = append(merged, RelayEndpoint{URL: u, Secret: sec})
	}

	if keepLoopback {
		for _, ep := range existing {
			if isLoopbackRelayURL(ep.URL) {
				add(ep.URL, ep.Secret)
			}
		}
	}
	for _, ep := range incoming {
		add(ep.URL, ep.Secret)
	}

	if len(merged) == 0 {
		c.RelayURL = ""
		c.RelaySecret = ""
		c.Relays = nil
		return
	}
	c.RelayURL = merged[0].URL
	c.RelaySecret = merged[0].Secret
	if len(merged) > 1 {
		c.Relays = merged[1:]
	} else {
		c.Relays = nil
	}
	return
}

// RestoreRelays restores relay fields (e.g. rollback on disk save error).
func (c *AgentConfig) RestoreRelays(oldURL, oldSec string, oldList []RelayEndpoint) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.RelayURL = oldURL
	c.RelaySecret = oldSec
	c.Relays = oldList
}

// HasLoopbackRelay reports whether this agent connects to a co-located local relay (127.0.0.1/localhost).
func (c *AgentConfig) HasLoopbackRelay() bool {
	for _, ep := range c.AllRelays() {
		if isLoopbackRelayURL(ep.URL) {
			return true
		}
	}
	return false
}

// SetRelaysChangedCallback registers a hot-reload hook invoked whenever relays are updated remotely.
func (c *AgentConfig) SetRelaysChangedCallback(fn func()) {
	c.mu.Lock()
	c.onRelaysChanged = fn
	c.mu.Unlock()
}

// NotifyRelaysChanged invokes the registered hot-reload hook (if any).
func (c *AgentConfig) NotifyRelaysChanged() {
	c.mu.RLock()
	fn := c.onRelaysChanged
	c.mu.RUnlock()
	if fn != nil {
		fn()
	}
}

// GetDeviceName safely reads the live device display name.
func (c *AgentConfig) GetDeviceName() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.DeviceName
}

// SetDeviceName safely updates the live device display name in memory.
func (c *AgentConfig) SetDeviceName(name string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.DeviceName = name
}

// SetIdentityChangedCallback registers a hook invoked whenever device identity fields (e.g. DeviceName) change remotely.
func (c *AgentConfig) SetIdentityChangedCallback(fn func()) {
	c.mu.Lock()
	c.onIdentityChanged = fn
	c.mu.Unlock()
}

// NotifyIdentityChanged invokes the registered identity-change broadcast hook (if any).
func (c *AgentConfig) NotifyIdentityChanged() {
	c.mu.RLock()
	fn := c.onIdentityChanged
	c.mu.RUnlock()
	if fn != nil {
		fn()
	}
}

// GetProbeTargets returns a copy of any user-customized TCPing probe targets.
func (c *AgentConfig) GetProbeTargets() []ProbeTarget {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if len(c.ProbeTargets) == 0 {
		return nil
	}
	cp := make([]ProbeTarget, len(c.ProbeTargets))
	copy(cp, c.ProbeTargets)
	return cp
}

// SetProbeTargets updates custom TCPing probe targets safely in memory.
func (c *AgentConfig) SetProbeTargets(targets []ProbeTarget) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(targets) == 0 {
		c.ProbeTargets = nil
		return
	}
	cp := make([]ProbeTarget, len(targets))
	copy(cp, targets)
	c.ProbeTargets = cp
}

// GetAccessSecret safely reads the live E2EE access secret.
func (c *AgentConfig) GetAccessSecret() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.AccessSecret
}

// SetAccessSecret safely updates the live E2EE access secret in memory.
func (c *AgentConfig) SetAccessSecret(secret string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.AccessSecret = secret
}

// GetVirtualDisplay returns the configured macOS virtual display preset ("auto", "off", "1920x1080", etc.).
func (c *AgentConfig) GetVirtualDisplay() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return strings.TrimSpace(c.VirtualDisplay)
}

// SetVirtualDisplay updates the macOS virtual display preset in memory.
func (c *AgentConfig) SetVirtualDisplay(mode string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.VirtualDisplay = strings.TrimSpace(mode)
}

// Save persists the AgentConfig to its ConfigPath (or DefaultAgentConfigPath).
func (c *AgentConfig) Save() error {
	c.mu.RLock()
	path := c.ConfigPath
	if path == "" {
		path = DefaultAgentConfigPath()
	}
	data, err := json.MarshalIndent(c, "", "  ")
	c.mu.RUnlock()
	if err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0700); err != nil {
			return err
		}
	}
	return os.WriteFile(path, data, 0600)
}

// RandomHex returns n random bytes encoded as lowercase hex.
func RandomHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func DefaultAgentConfigPath() string {
	if runtime.GOOS == "windows" {
		if pd := os.Getenv("ProgramData"); pd != "" {
			return filepath.Join(pd, "WangControl", "agent.json")
		}
		return "wangcontrol-agent.json"
	}
	if runtime.GOOS == "darwin" {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			return filepath.Join(home, "Library", "Application Support", "WangControl", "agent.json")
		}
		return "/etc/wangcontrol/agent.json"
	}
	return "/etc/wangcontrol/agent.json"
}

func DefaultRelayConfigPath() string {
	if runtime.GOOS == "windows" {
		return "wangcontrol-relay.json"
	}
	return "/etc/wangcontrol/relay.json"
}

func legacyConfigDir() string {
	if runtime.GOOS == "windows" {
		if pd := os.Getenv("ProgramData"); pd != "" {
			return filepath.Join(pd, "TimControl")
		}
		return ""
	}
	return "/etc/timcontrol"
}

func copyFileIfMissing(src, dst string, perm os.FileMode) {
	if _, err := os.Stat(dst); err == nil {
		return
	}
	data, err := os.ReadFile(src)
	if err != nil {
		return
	}
	if dir := filepath.Dir(dst); dir != "" && dir != "." {
		_ = os.MkdirAll(dir, 0700)
	}
	_ = os.WriteFile(dst, data, perm)
}

func copyDirIfMissing(srcDir, dstDir string) {
	entries, err := os.ReadDir(srcDir)
	if err != nil {
		return
	}
	_ = os.MkdirAll(dstDir, 0700)
	for _, ent := range entries {
		srcPath := filepath.Join(srcDir, ent.Name())
		dstPath := filepath.Join(dstDir, ent.Name())
		if ent.IsDir() {
			copyDirIfMissing(srcPath, dstPath)
		} else {
			copyFileIfMissing(srcPath, dstPath, 0600)
		}
	}
}

// migrateLegacyConfigIfNeeded transparently copies legacy TimControl config, traffic ledger,
// and TLS certificates into the new WangControl config directory when upgrading to v1.0.0+.
func migrateLegacyConfigIfNeeded(targetCfgPath string) {
	if _, err := os.Stat(targetCfgPath); err == nil {
		return
	}
	oldDir := legacyConfigDir()
	if oldDir == "" {
		return
	}
	newDir := filepath.Dir(targetCfgPath)
	if strings.EqualFold(filepath.Clean(oldDir), filepath.Clean(newDir)) {
		return
	}
	base := filepath.Base(targetCfgPath)
	if _, err := os.Stat(filepath.Join(oldDir, base)); err != nil {
		return
	}
	_ = os.MkdirAll(newDir, 0700)
	for _, fname := range []string{"agent.json", "relay.json", "traffic.json"} {
		copyFileIfMissing(filepath.Join(oldDir, fname), filepath.Join(newDir, fname), 0600)
	}
	copyDirIfMissing(filepath.Join(oldDir, "certs"), filepath.Join(newDir, "certs"))
}

func LoadOrCreateAgentConfig(path string) (*AgentConfig, error) {
	migrateLegacyConfigIfNeeded(path)
	hostname, _ := os.Hostname()
	if hostname == "" {
		hostname = runtime.GOOS + "-host"
	}
	defaultGroup := "Home LAN"
	if runtime.GOOS == "linux" {
		defaultGroup = "Ubuntu / VPS"
	}
	cfg := &AgentConfig{
		ConfigPath:   path,
		DeviceID:     "wc-" + RandomHex(4),
		DeviceName:   hostname,
		Group:        defaultGroup,
		LANPort:      DefaultAgentPort,
		EnableLAN:    true,
		EnableBeacon: true,
	}

	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			cfg.AccessSecret = RandomHex(16)
			_ = SaveJSON(path, cfg)
			return cfg, nil
		}
		return nil, err
	}
	if err := json.Unmarshal(data, cfg); err != nil {
		return nil, err
	}
	if cfg.DeviceID == "" {
		cfg.DeviceID = "wc-" + RandomHex(4)
	}
	if cfg.DeviceName == "" {
		cfg.DeviceName = hostname
	}
	if cfg.LANPort <= 0 {
		cfg.LANPort = DefaultAgentPort
	}
	if cfg.AccessSecret == "" {
		cfg.AccessSecret = RandomHex(16)
	}
	if strings.EqualFold(strings.TrimSpace(cfg.GitHubRepo), "ww7argentina-debug/timcontrol") ||
		strings.EqualFold(strings.TrimSpace(cfg.GitHubRepo), "wwintj/timcontrol") {
		cfg.GitHubRepo = DefaultGitHubRepo
		_ = SaveJSON(path, cfg)
	}
	return cfg, nil
}

func LoadOrCreateRelayConfig(path string) (*RelayConfig, error) {
	migrateLegacyConfigIfNeeded(path)
	cfg := &RelayConfig{
		ListenAddr:  ":17880",
		RelaySecret: RandomHex(16),
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			_ = SaveJSON(path, cfg)
			return cfg, nil
		}
		return nil, err
	}
	if err := json.Unmarshal(data, cfg); err != nil {
		return nil, err
	}
	if cfg.ListenAddr == "" {
		cfg.ListenAddr = ":17880"
	}
	migrated := false
	if strings.EqualFold(strings.TrimSpace(cfg.GitHubRepo), "ww7argentina-debug/timcontrol") ||
		strings.EqualFold(strings.TrimSpace(cfg.GitHubRepo), "wwintj/timcontrol") {
		cfg.GitHubRepo = DefaultGitHubRepo
		migrated = true
	}
	if strings.TrimRight(cfg.AutoTLSCacheDir, "/") == "/etc/timcontrol/certs" {
		cfg.AutoTLSCacheDir = "/etc/wangcontrol/certs"
		migrated = true
	}
	if migrated {
		_ = SaveJSON(path, cfg)
	}
	return cfg, nil
}

func SaveJSON(path string, v any) error {
	dir := filepath.Dir(path)
	if dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0700); err != nil {
			return err
		}
	}
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0600)
}
