package session

import (
	"fmt"
	"strings"
)

type RelayRoleResult struct {
	PublicURL   string
	LocalURL    string
	RelaySecret string
	TLSEnabled  bool
}

// parseRelayRoleOutput extracts the structured WANGCONTROL_RELAY_RESULT line emitted by
// `wangcontrol-ctl enable-relay`.
func parseRelayRoleOutput(out string) (*RelayRoleResult, error) {
	lines := strings.Split(out, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if !strings.HasPrefix(line, "WANGCONTROL_RELAY_RESULT|") {
			continue
		}
		res := &RelayRoleResult{}
		for _, part := range strings.Split(line[len("WANGCONTROL_RELAY_RESULT|"):], "|") {
			k, v, ok := strings.Cut(part, "=")
			if !ok {
				continue
			}
			switch strings.TrimSpace(k) {
			case "url":
				res.PublicURL = strings.TrimSpace(v)
			case "local_url":
				res.LocalURL = strings.TrimSpace(v)
			case "secret":
				res.RelaySecret = strings.TrimSpace(v)
			case "tls":
				res.TLSEnabled = strings.TrimSpace(v) == "1"
			}
		}
		if res.PublicURL == "" || res.LocalURL == "" || res.RelaySecret == "" {
			return nil, fmt.Errorf("中转启动结果不完整: %s", line)
		}
		return res, nil
	}
	return nil, fmt.Errorf("未读取到中转服务启动结果")
}
