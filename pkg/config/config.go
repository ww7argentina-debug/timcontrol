package config

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
)

const (
	Version           = "0.3.6"
	DefaultGitHubRepo = "ww7argentina-debug/timcontrol"
	DefaultRelayPort  = 17880
	DefaultAgentPort  = 17890
	DefaultBeaconPort = 17891
)

// RelayConfig holds configuration for timcontrol-relay (deployed on VPS).
type RelayConfig struct {
	ListenAddr  string `json:"listen_addr"`
	RelaySecret string `json:"relay_secret"`
	TLSCert     string `json:"tls_cert,omitempty"`
	TLSKey      string `json:"tls_key,omitempty"`
	GitHubRepo  string `json:"github_repo,omitempty"`
	GitHubToken string `json:"github_token,omitempty"`
}

// AgentConfig holds configuration for timcontrol-agent (installed on Windows / Ubuntu targets).
type AgentConfig struct {
	DeviceID     string `json:"device_id"`
	DeviceName   string `json:"device_name"`
	Group        string `json:"group"`
	RelayURL     string `json:"relay_url"`      // e.g. wss://vps.example.com:17880 or ws://1.2.3.4:17880
	RelaySecret  string `json:"relay_secret"`   // authenticates agent to VPS relay
	AccessSecret string `json:"access_secret"`  // E2EE secret shared only between your Mac and this Agent
	LANPort      int    `json:"lan_port"`       // local direct-connect WebSocket port (default 17890)
	EnableLAN    bool   `json:"enable_lan"`     // allow ultra-low-latency direct LAN connection
	EnableBeacon bool   `json:"enable_beacon"`  // broadcast presence on local LAN UDP 17891
	GitHubRepo   string `json:"github_repo,omitempty"`
	GitHubToken  string `json:"github_token,omitempty"`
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
