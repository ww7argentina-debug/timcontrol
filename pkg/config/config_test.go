package config

import "testing"

func TestAgentConfigMultiRelays(t *testing.T) {
	cfg := &AgentConfig{
		RelayURL:    "wss://jp.example.com:17880/, ws://us.example.com:17880",
		RelaySecret: "default-sec",
		Relays: []RelayEndpoint{
			{URL: "wss://jp.example.com:17880", Secret: "ignored-dup"},
			{URL: "wss://sg.example.com", Secret: "sg-sec"},
		},
	}

	got := cfg.AllRelays()
	if len(got) != 3 {
		t.Fatalf("expected 3 unique relays, got %d: %+v", len(got), got)
	}
	if got[0].URL != "wss://jp.example.com:17880" || got[0].Secret != "default-sec" {
		t.Fatalf("unexpected relay[0]: %+v", got[0])
	}
	if got[1].URL != "ws://us.example.com:17880" || got[1].Secret != "default-sec" {
		t.Fatalf("unexpected relay[1]: %+v", got[1])
	}
	if got[2].URL != "wss://sg.example.com" || got[2].Secret != "sg-sec" {
		t.Fatalf("unexpected relay[2]: %+v", got[2])
	}

	cfg.UpsertRelay("wss://sg.example.com/", "sg-sec-v2")
	cfg.UpsertRelay("wss://hk.example.com", "hk-sec")
	got2 := cfg.AllRelays()
	if len(got2) != 4 {
		t.Fatalf("expected 4 unique relays after upsert, got %d", len(got2))
	}
	if got2[2].Secret != "sg-sec-v2" {
		t.Fatalf("expected updated secret sg-sec-v2, got %q", got2[2].Secret)
	}
	if got2[3].URL != "wss://hk.example.com" || got2[3].Secret != "hk-sec" {
		t.Fatalf("unexpected relay[3]: %+v", got2[3])
	}
}
