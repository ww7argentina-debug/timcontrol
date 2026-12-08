package relay

import (
	"encoding/json"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

const maxVaultBodyBytes = 512 * 1024 // 512 KB ceiling for encrypted config vaults

// VaultSummary holds non-sensitive item counts displayed before decrypting/importing a vault.
type VaultSummary struct {
	RelayCount  int `json:"relay_count"`
	SecretCount int `json:"secret_count"`
	ManualCount int `json:"manual_count"`
	TunnelCount int `json:"tunnel_count"`
}

// EncryptedVault is the zero-knowledge AES-256-GCM envelope stored opaquely on Relay VPSs.
// The relay server NEVER receives or decrypts the sync passphrase or plaintext secrets.
type EncryptedVault struct {
	Format        string        `json:"format"`
	Rev           int64         `json:"rev"`
	UpdatedAt     int64         `json:"updated_at"`
	UpdatedBy     string        `json:"updated_by,omitempty"`
	DeviceID      string        `json:"device_id,omitempty"`
	KDF           string        `json:"kdf"`
	Iterations    int           `json:"iterations"`
	SaltB64       string        `json:"salt_b64"`
	IVB64         string        `json:"iv_b64"`
	CiphertextB64 string        `json:"ciphertext_b64"`
	Summary       *VaultSummary `json:"summary,omitempty"`
}

type vaultPutRequest struct {
	ExpectedRev *int64          `json:"expected_rev,omitempty"`
	Force       bool            `json:"force,omitempty"`
	Vault       *EncryptedVault `json:"vault"`
}

// SetVaultPath configures the on-disk persistence path for the encrypted config vault and loads any existing vault.
func (s *Server) SetVaultPath(path string) {
	path = strings.TrimSpace(path)
	if path == "" {
		return
	}
	s.mu.Lock()
	s.vaultPath = path
	s.mu.Unlock()

	raw, err := os.ReadFile(path)
	if err != nil {
		return
	}
	var v EncryptedVault
	if err := json.Unmarshal(raw, &v); err != nil {
		log.Printf("[relay:vault] failed to parse persisted vault %s: %v", path, err)
		return
	}
	if v.Format != "wangcontrol-vault-v1" || v.Rev <= 0 || v.CiphertextB64 == "" {
		return
	}
	s.mu.Lock()
	s.vault = &v
	s.mu.Unlock()
	log.Printf("[relay:vault] loaded encrypted vault rev=%d from %s", v.Rev, path)
}

func (s *Server) persistVaultLocked(v *EncryptedVault) error {
	if s.vaultPath == "" || v == nil {
		return nil
	}
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	dir := filepath.Dir(s.vaultPath)
	if dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0700); err != nil {
			return err
		}
	}
	tmp := s.vaultPath + ".tmp"
	if err := os.WriteFile(tmp, data, 0600); err != nil {
		return err
	}
	return os.Rename(tmp, s.vaultPath)
}

func (s *Server) broadcastVaultUpdated(v *EncryptedVault) {
	if v == nil {
		return
	}
	env := protocol.RelayEnvelope{
		Type: "vault_updated",
		VaultMeta: &protocol.VaultNotice{
			Rev:       v.Rev,
			UpdatedAt: v.UpdatedAt,
			UpdatedBy: v.UpdatedBy,
			DeviceID:  v.DeviceID,
		},
	}
	s.mu.RLock()
	subs := make([]*clientSub, 0, len(s.clients))
	for c := range s.clients {
		subs = append(subs, c)
	}
	s.mu.RUnlock()

	for _, c := range subs {
		_ = c.sendJSON(env)
	}
}

func (s *Server) handleVault(w http.ResponseWriter, r *http.Request) {
	if !s.checkSecret(s.extractSecret(r)) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	switch r.Method {
	case http.MethodGet:
		s.mu.RLock()
		var cp *EncryptedVault
		if s.vault != nil {
			v := *s.vault
			cp = &v
		}
		s.mu.RUnlock()

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":     true,
			"exists": cp != nil,
			"vault":  cp,
		})

	case http.MethodPut:
		body, err := io.ReadAll(io.LimitReader(r.Body, maxVaultBodyBytes+1))
		if err != nil {
			http.Error(w, "read failed", http.StatusBadRequest)
			return
		}
		if len(body) > maxVaultBodyBytes {
			http.Error(w, "vault payload too large", http.StatusRequestEntityTooLarge)
			return
		}
		var req vaultPutRequest
		if err := json.Unmarshal(body, &req); err != nil || req.Vault == nil {
			http.Error(w, "invalid vault payload", http.StatusBadRequest)
			return
		}
		v := req.Vault
		if v.Format != "wangcontrol-vault-v1" || v.Rev <= 0 || v.SaltB64 == "" || v.IVB64 == "" || v.CiphertextB64 == "" {
			http.Error(w, "incomplete encrypted vault envelope", http.StatusBadRequest)
			return
		}
		if v.UpdatedAt <= 0 {
			v.UpdatedAt = time.Now().UnixMilli()
		}

		s.mu.Lock()
		if !req.Force && s.vault != nil {
			// Reject stale writes when optimistic expected_rev doesn't match AND incoming rev isn't strictly newer
			if req.ExpectedRev != nil && *req.ExpectedRev != s.vault.Rev && v.Rev <= s.vault.Rev {
				cur := *s.vault
				s.mu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok":       false,
					"conflict": true,
					"vault":    &cur,
				})
				return
			}
			// Even without expected_rev, refuse silent downgrade unless force=true
			if v.Rev < s.vault.Rev {
				cur := *s.vault
				s.mu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok":       false,
					"conflict": true,
					"vault":    &cur,
				})
				return
			}
		}

		stored := *v
		if err := s.persistVaultLocked(&stored); err != nil {
			s.mu.Unlock()
			log.Printf("[relay:vault] persist failed: %v", err)
			http.Error(w, "persist failed", http.StatusInternalServerError)
			return
		}
		s.vault = &stored
		s.mu.Unlock()

		s.broadcastVaultUpdated(&stored)

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":    true,
			"rev":   stored.Rev,
			"vault": &stored,
		})

	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}
