package session

import (
	"testing"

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
