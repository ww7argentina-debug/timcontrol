package config

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
)

const (
	Version           = "0.6.12"
	DefaultGitHubRepo = "ww7argentina-debug/timcontrol"
	DefaultRelayPort  = 17880
	DefaultAgentPort  = 17890
	DefaultBeaconPort = 17891
)

// RelayConfig holds configuration for timcontrol-relay (deployed on VPS).
type RelayConfig struct {
	ListenAddr  string `json:"listen_addr"`
	LocalAddr   string `json:"local_addr,omitempty"` // optional loopback plain WS/HTTP listener (e.g. 127.0.0.1:17880) when ListenAddr uses TLS
	RelaySecret string `json:"relay_secret"`
	TLSCert     string `json:"tls_cert,omitempty"`
	TLSKey      string `json:"tls_key,omitempty"`
	GitHubRepo  string `json:"github_repo,omitempty"`
	GitHubToken string `json:"github_token,omitempty"`
}

// RelayEndpoint represents one configured VPS relay server (for multi-relay active-active failover).
type RelayEndpoint struct {
	URL    string `json:"url"`
	Secret string `json:"secret,omitempty"`
}

// AgentConfig holds configuration for timcontrol-agent (installed on Windows / Ubuntu targets).
type AgentConfig struct {
	mu           sync.RWMutex
	ConfigPath   string          `json:"-"`
	DeviceID     string          `json:"device_id"`
	DeviceName   string          `json:"device_name"`
	Group        string          `json:"group"`
	RelayURL     string          `json:"relay_url"`        // primary relay URL (also supports comma-separated URLs)
	RelaySecret  string          `json:"relay_secret"`     // primary/default relay secret
	Relays       []RelayEndpoint `json:"relays,omitempty"` // optional additional relays for active-active multi-relay
	AccessSecret string          `json:"access_secret"`    // E2EE secret shared only between your Mac and this Agent
	LANPort      int             `json:"lan_port"`         // local direct-connect WebSocket port (default 17890)
	EnableLAN    bool            `json:"enable_lan"`       // allow ultra-low-latency direct LAN connection
	EnableBeacon bool            `json:"enable_beacon"`    // broadcast presence on local LAN UDP 17891
	GitHubRepo   string          `json:"github_repo,omitempty"`
	GitHubToken  string          `json:"github_token,omitempty"`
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
			return filepath.Join(pd, "TimControl", "agent.json")
		}
		return "timcontrol-agent.json"
	}
	return "/etc/timcontrol/agent.json"
}

func DefaultRelayConfigPath() string {
	if runtime.GOOS == "windows" {
		return "timcontrol-relay.json"
	}
	return "/etc/timcontrol/relay.json"
}

func LoadOrCreateAgentConfig(path string) (*AgentConfig, error) {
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
		DeviceID:     "tc-" + RandomHex(4),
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
		cfg.DeviceID = "tc-" + RandomHex(4)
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
	return cfg, nil
}

func LoadOrCreateRelayConfig(path string) (*RelayConfig, error) {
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
