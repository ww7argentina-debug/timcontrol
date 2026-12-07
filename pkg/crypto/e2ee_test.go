package crypto

import (
	"bytes"
	"testing"
)

func TestE2EEHandshakeAndCipher(t *testing.T) {
	secret := "wangcontrol-super-secret-key-2026"

	initMsg, clientState, err := ClientHandshakeInit(secret)
	if err != nil {
		t.Fatalf("ClientHandshakeInit failed: %v", err)
	}

	respMsg, agentCipher, err := AgentHandshake(secret, initMsg)
	if err != nil {
		t.Fatalf("AgentHandshake failed: %v", err)
	}

	clientCipher, err := ClientHandshakeFinish(clientState, respMsg)
	if err != nil {
		t.Fatalf("ClientHandshakeFinish failed: %v", err)
	}

	// Client -> Agent
	msg1 := []byte("hello from mac client!")
	ct1 := clientCipher.Encrypt(msg1)
	pt1, err := agentCipher.Decrypt(ct1)
	if err != nil {
		t.Fatalf("agent decrypt failed: %v", err)
	}
	if !bytes.Equal(pt1, msg1) {
		t.Fatalf("mismatch: got %q want %q", pt1, msg1)
	}

	// Replay must fail
	if _, err := agentCipher.Decrypt(ct1); err == nil {
		t.Fatalf("expected replay attack to fail")
	}

	// Agent -> Client
	msg2 := []byte("desktop frame payload bytes...")
	ct2 := agentCipher.Encrypt(msg2)
	pt2, err := clientCipher.Decrypt(ct2)
	if err != nil {
		t.Fatalf("client decrypt failed: %v", err)
	}
	if !bytes.Equal(pt2, msg2) {
		t.Fatalf("mismatch: got %q want %q", pt2, msg2)
	}

	// Tampering must fail
	ct3 := clientCipher.Encrypt([]byte("sensitive command"))
	ct3[len(ct3)-1] ^= 0xFF
	if _, err := agentCipher.Decrypt(ct3); err == nil {
		t.Fatalf("expected tampered ciphertext to fail")
	}
}

func TestE2EEWrongSecretRejected(t *testing.T) {
	initMsg, _, err := ClientHandshakeInit("wrong-secret")
	if err != nil {
		t.Fatalf("init failed: %v", err)
	}
	if _, _, err := AgentHandshake("correct-secret", initMsg); err == nil {
		t.Fatalf("expected handshake with wrong secret to fail")
	}
}
