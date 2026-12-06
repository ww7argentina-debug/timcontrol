package config

import "testing"

func TestAgentConfigMultiRelays(t *testing.T) {
	cfg := &AgentConfig{
		RelayURL:    "wss://r1.example.com/, wss://r2.example.com",
		RelaySecret: "sec-default",
		Relays: []RelayEndpoint{
			{URL: "wss://r2.example.com/", Secret: "sec-dup-ignored"},
			{URL: "wss://r3.example.com", Secret: "sec-3"},
		},
	}

	got := cfg.AllRelays()
	if len(got) != 3 {
		t.Fatalf("expected 3 unique relays, got %d: %+v", len(got), got)
	}
	if got[0].URL != "wss://r1.example.com" || got[0].Secret != "sec-default" {
		t.Fatalf("unexpected relay[0]: %+v", got[0])
	}
	if got[1].URL != "wss://r2.example.com" || got[1].Secret != "sec-default" {
		t.Fatalf("unexpected relay[1]: %+v", got[1])
	}
	if got[2].URL != "wss://r3.example.com" || got[2].Secret != "sec-3" {
		t.Fatalf("unexpected relay[2]: %+v", got[2])
	}

	cfg.UpsertRelay("wss://r4.example.com/", "sec-4")
	cfg.UpsertRelay("wss://r3.example.com", "sec-3-updated")
	got = cfg.AllRelays()
	if len(got) != 4 {
		t.Fatalf("expected 4 relays after upsert, got %d: %+v", len(got), got)
	}
	if got[2].Secret != "sec-3-updated" || got[3].URL != "wss://r4.example.com" {
		t.Fatalf("unexpected updated relays: %+v", got)
	}
}

func TestAgentConfigReplaceRelaysPreservesLoopback(t *testing.T) {
	cfg := &AgentConfig{
		RelayURL:    "ws://127.0.0.1:17880",
		RelaySecret: "local-sec",
		Relays: []RelayEndpoint{
			{URL: "wss://old-dead.example.com", Secret: "old"},
		},
	}

	oldURL, oldSec, oldList := cfg.ReplaceRelays([]RelayEndpoint{
		{URL: "wss://sg1.example.com/", Secret: "sec-sg1"},
		{URL: "wss://jp1.example.com", Secret: "sec-jp1"},
	}, true)

	got := cfg.AllRelays()
	if len(got) != 3 {
		t.Fatalf("expected 3 relays (loopback + 2 synced), got %d: %+v", len(got), got)
	}
	if got[0].URL != "ws://127.0.0.1:17880" || got[0].Secret != "local-sec" {
		t.Fatalf("expected loopback preserved first, got %+v", got[0])
	}
	if got[1].URL != "wss://sg1.example.com" || got[1].Secret != "sec-sg1" {
		t.Fatalf("unexpected relay[1]: %+v", got[1])
	}
	if got[2].URL != "wss://jp1.example.com" || got[2].Secret != "sec-jp1" {
		t.Fatalf("unexpected relay[2]: %+v", got[2])
	}

	// Verify rollback restores original relays cleanly
	cfg.RestoreRelays(oldURL, oldSec, oldList)
	restored := cfg.AllRelays()
	if len(restored) != 2 || restored[1].URL != "wss://old-dead.example.com" {
		t.Fatalf("expected rollback to restore old relays, got %+v", restored)
	}
}

func TestAgentConfigRenameAndPersist(t *testing.T) {
	path := t.TempDir() + "/agent.json"
	cfg := &AgentConfig{
		ConfigPath:   path,
		DeviceID:     "tc-rename-1",
		DeviceName:   "chg-24-026-88.8M",
		AccessSecret: "secret-123456",
	}

	notified := 0
	cfg.SetIdentityChangedCallback(func() { notified++ })

	cfg.SetDeviceName("TW-2")
	if got := cfg.GetDeviceName(); got != "TW-2" {
		t.Fatalf("expected TW-2, got %q", got)
	}
	if err := cfg.Save(); err != nil {
		t.Fatalf("Save failed: %v", err)
	}
	cfg.NotifyIdentityChanged()
	if notified != 1 {
		t.Fatalf("expected 1 identity notification, got %d", notified)
	}

	reloaded, err := LoadOrCreateAgentConfig(path)
	if err != nil {
		t.Fatalf("reload failed: %v", err)
	}
	if reloaded.DeviceName != "TW-2" || reloaded.DeviceID != "tc-rename-1" {
		t.Fatalf("unexpected reloaded config: %+v", reloaded)
	}
}
