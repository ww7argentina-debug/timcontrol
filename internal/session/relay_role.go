package session

import (
	"crypto/x509"
	"encoding/pem"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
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

// inspectCertPairFile reads a PEM certificate + private key pair and extracts all valid DNS domains
// (both exact domains and wildcards) along with remaining validity days.
func inspectCertPairFile(certPath, keyPath, source string, now time.Time) []protocol.DetectedCert {
	kfi, err := os.Stat(keyPath)
	if err != nil || kfi.IsDir() || kfi.Size() == 0 {
		return nil
	}
	raw, err := os.ReadFile(certPath)
	if err != nil || len(raw) == 0 {
		return nil
	}
	var leaf *x509.Certificate
	rest := raw
	for len(rest) > 0 {
		var blk *pem.Block
		blk, rest = pem.Decode(rest)
		if blk == nil {
			break
		}
		if blk.Type != "CERTIFICATE" {
			continue
		}
		cert, err := x509.ParseCertificate(blk.Bytes)
		if err != nil {
			continue
		}
		leaf = cert
		break
	}
	if leaf == nil {
		return nil
	}

	daysLeft := int(leaf.NotAfter.Sub(now).Hours() / 24)
	expired := now.After(leaf.NotAfter)

	seen := make(map[string]struct{})
	var domains []string
	addDom := func(d string) {
		d = strings.ToLower(strings.TrimSpace(d))
		if d == "" || !strings.Contains(d, ".") || strings.ContainsAny(d, " /\\") {
			return
		}
		if _, ok := seen[d]; ok {
			return
		}
		seen[d] = struct{}{}
		domains = append(domains, d)
	}
	for _, san := range leaf.DNSNames {
		addDom(san)
	}
	if len(domains) == 0 {
		addDom(leaf.Subject.CommonName)
	}
	if len(domains) == 0 {
		return nil
	}

	out := make([]protocol.DetectedCert, 0, len(domains))
	for _, d := range domains {
		out = append(out, protocol.DetectedCert{
			Domain:     d,
			CertPath:   certPath,
			KeyPath:    keyPath,
			Source:     source,
			IsWildcard: strings.HasPrefix(d, "*."),
			DaysLeft:   daysLeft,
			Expired:    expired,
		})
	}
	return out
}
