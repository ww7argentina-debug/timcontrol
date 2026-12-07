package session

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/wangcontrol/wangcontrol/pkg/config"
)

func TestParseRelayRoleOutput(t *testing.T) {
	sample := `
[Relay 1/4] downloading...
[Auto-TLS] enabled
WANGCONTROL_RELAY_RESULT|url=wss://sun.example.com|secret=abcd1234efgh5678|local_url=ws://127.0.0.1:17880|tls=1
`
	res, err := parseRelayRoleOutput(sample)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if res.PublicURL != "wss://sun.example.com" {
		t.Fatalf("PublicURL = %q", res.PublicURL)
	}
	if res.LocalURL != "ws://127.0.0.1:17880" {
		t.Fatalf("LocalURL = %q", res.LocalURL)
	}
	if res.RelaySecret != "abcd1234efgh5678" {
		t.Fatalf("RelaySecret = %q", res.RelaySecret)
	}
	if !res.TLSEnabled {
		t.Fatalf("expected TLSEnabled=true")
	}
}

func TestIsLoopbackRelayURL(t *testing.T) {
	if !config.IsLoopbackRelayURL("ws://127.0.0.1:17880") {
		t.Fatal("127.0.0.1 should be loopback")
	}
	if !config.IsLoopbackRelayURL("ws://localhost:17880") {
		t.Fatal("localhost should be loopback")
	}
	if config.IsLoopbackRelayURL("wss://sg1.coldshrink.cc") {
		t.Fatal("public domain should not be loopback")
	}
}

func TestInspectCertPairFile(t *testing.T) {
	dir := t.TempDir()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "ssrchina.net"},
		DNSNames:     []string{"ssrchina.net", "*.ssrchina.net"},
		NotBefore:    now.Add(-time.Hour),
		NotAfter:     now.Add(60 * 24 * time.Hour),
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		t.Fatal(err)
	}
	certPath := filepath.Join(dir, "fullchain.cer")
	keyPath := filepath.Join(dir, "ssrchina.net.key")
	if err := os.WriteFile(certPath, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyPath, []byte("dummy-key-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}

	got := inspectCertPairFile(certPath, keyPath, "acme.sh", now)
	if len(got) != 2 {
		t.Fatalf("expected 2 domains, got %d: %+v", len(got), got)
	}
	if got[0].Domain != "ssrchina.net" || got[0].IsWildcard || got[0].Expired || got[0].DaysLeft < 59 {
		t.Fatalf("unexpected exact cert: %+v", got[0])
	}
	if got[1].Domain != "*.ssrchina.net" || !got[1].IsWildcard {
		t.Fatalf("unexpected wildcard cert: %+v", got[1])
	}
}
