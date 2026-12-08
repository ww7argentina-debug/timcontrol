package relay

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

func TestRelayVaultCRUDConflictPersistenceAndBroadcast(t *testing.T) {
	tmpDir := t.TempDir()
	vaultFile := filepath.Join(tmpDir, "vault.json")

	srv := NewServer("topsecret")
	srv.SetVaultPath(vaultFile)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Unauthorized rejected
	resp, err := http.Get(ts.URL + "/api/vault")
	if err != nil {
		t.Fatalf("GET /api/vault: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without secret, got %d", resp.StatusCode)
	}

	// 2. Empty GET returns exists=false
	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/vault", nil)
	req.Header.Set("X-Relay-Secret", "topsecret")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("authorized GET /api/vault: %v", err)
	}
	var getRes struct {
		OK     bool            `json:"ok"`
		Exists bool            `json:"exists"`
		Vault  *EncryptedVault `json:"vault"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&getRes)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !getRes.OK || getRes.Exists {
		t.Fatalf("expected empty vault, got status=%d res=%+v", resp.StatusCode, getRes)
	}

	// Connect a WebSocket client subscriber to verify live vault_updated broadcast
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws/client?secret=topsecret"
	ws, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial /ws/client: %v", err)
	}
	defer ws.Close()
	// Drain initial device_list
	var initEnv protocol.RelayEnvelope
	_ = ws.SetReadDeadline(time.Now().Add(2 * time.Second))
	if err := ws.ReadJSON(&initEnv); err != nil {
		t.Fatalf("read initial device_list: %v", err)
	}

	// 3. PUT rev=1 succeeds and broadcasts vault_updated
	exp0 := int64(0)
	putBody, _ := json.Marshal(vaultPutRequest{
		ExpectedRev: &exp0,
		Vault: &EncryptedVault{
			Format:        "wangcontrol-vault-v1",
			Rev:           1,
			UpdatedAt:     1700000000000,
			UpdatedBy:     "MacBook-Pro",
			DeviceID:      "client-mac-1",
			KDF:           "PBKDF2-SHA256",
			Iterations:    310000,
			SaltB64:       "c2FsdA==",
			IVB64:         "aXY=",
			CiphertextB64: "Y2lwaGVy",
			Summary:       &VaultSummary{RelayCount: 4, SecretCount: 8},
		},
	})
	putReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/vault", bytes.NewReader(putBody))
	putReq.Header.Set("X-Relay-Secret", "topsecret")
	putResp, err := http.DefaultClient.Do(putReq)
	if err != nil {
		t.Fatalf("PUT /api/vault: %v", err)
	}
	_ = putResp.Body.Close()
	if putResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on PUT rev=1, got %d", putResp.StatusCode)
	}

	var notice protocol.RelayEnvelope
	_ = ws.SetReadDeadline(time.Now().Add(2 * time.Second))
	if err := ws.ReadJSON(&notice); err != nil {
		t.Fatalf("expected vault_updated WS broadcast: %v", err)
	}
	if notice.Type != "vault_updated" || notice.VaultMeta == nil || notice.VaultMeta.Rev != 1 || notice.VaultMeta.DeviceID != "client-mac-1" {
		t.Fatalf("unexpected broadcast: %+v", notice)
	}

	// 4. Stale PUT (expected_rev=0, rev=1) returns 409 Conflict
	staleReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/vault", bytes.NewReader(putBody))
	staleReq.Header.Set("X-Relay-Secret", "topsecret")
	staleResp, err := http.DefaultClient.Do(staleReq)
	if err != nil {
		t.Fatalf("stale PUT: %v", err)
	}
	_ = staleResp.Body.Close()
	if staleResp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 Conflict on stale PUT, got %d", staleResp.StatusCode)
	}

	// 5. Force PUT (rev=2) succeeds and persists across server restart
	forceBody, _ := json.Marshal(vaultPutRequest{
		Force: true,
		Vault: &EncryptedVault{
			Format:        "wangcontrol-vault-v1",
			Rev:           2,
			UpdatedAt:     1700000005000,
			UpdatedBy:     "giga-Win11",
			DeviceID:      "client-win-2",
			KDF:           "PBKDF2-SHA256",
			Iterations:    310000,
			SaltB64:       "c2FsdDI=",
			IVB64:         "aXYy",
			CiphertextB64: "Y2lwaGVyMg==",
		},
	})
	forceReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/vault", bytes.NewReader(forceBody))
	forceReq.Header.Set("X-Relay-Secret", "topsecret")
	forceResp, err := http.DefaultClient.Do(forceReq)
	if err != nil {
		t.Fatalf("force PUT: %v", err)
	}
	_ = forceResp.Body.Close()
	if forceResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on force PUT, got %d", forceResp.StatusCode)
	}

	// Restart new relay Server against same vault.json file
	srv2 := NewServer("topsecret")
	srv2.SetVaultPath(vaultFile)
	ts2 := httptest.NewServer(srv2.Handler())
	defer ts2.Close()

	req2, _ := http.NewRequest(http.MethodGet, ts2.URL+"/api/vault", nil)
	req2.Header.Set("X-Relay-Secret", "topsecret")
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatalf("GET after restart: %v", err)
	}
	var getRes2 struct {
		OK     bool            `json:"ok"`
		Exists bool            `json:"exists"`
		Vault  *EncryptedVault `json:"vault"`
	}
	_ = json.NewDecoder(resp2.Body).Decode(&getRes2)
	_ = resp2.Body.Close()
	if !getRes2.Exists || getRes2.Vault == nil || getRes2.Vault.Rev != 2 || getRes2.Vault.UpdatedBy != "giga-Win11" {
		t.Fatalf("reloaded vault mismatch: %+v", getRes2)
	}
}
