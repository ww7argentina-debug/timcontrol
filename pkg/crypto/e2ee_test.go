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

func TestE2EEDeriveSubCipherDomainSeparation(t *testing.T) {
	secret := "wangcontrol-ctrl-lane-secret"
	initMsg, clientState, err := ClientHandshakeInit(secret)
	if err != nil {
		t.Fatalf("init failed: %v", err)
	}
	respMsg, agentMain, err := AgentHandshake(secret, initMsg)
	if err != nil {
		t.Fatalf("agent handshake failed: %v", err)
	}
	clientMain, err := ClientHandshakeFinish(clientState, respMsg)
	if err != nil {
		t.Fatalf("client finish failed: %v", err)
	}

	agentCtrl, err := agentMain.DeriveSubCipher("ctrl")
	if err != nil {
		t.Fatalf("agent DeriveSubCipher failed: %v", err)
	}
	clientCtrl, err := clientMain.DeriveSubCipher("ctrl")
	if err != nil {
		t.Fatalf("client DeriveSubCipher failed: %v", err)
	}

	// Control lane encrypts & decrypts independently of main bulk lane
	msg := []byte(`{"kind":"mouse_move","x":0.5,"y":0.5}`)
	ct := clientCtrl.Encrypt(msg)
	// Cross-lane decryption MUST fail
	if _, err := agentMain.Decrypt(ct); err == nil {
		t.Fatalf("main lane unexpectedly decrypted ctrl lane ciphertext")
	}
	pt, err := agentCtrl.Decrypt(ct)
	if err != nil {
		t.Fatalf("ctrl lane decrypt failed: %v", err)
	}
	if !bytes.Equal(pt, msg) {
		t.Fatalf("ctrl plaintext mismatch: got %q want %q", pt, msg)
	}

	// Reverse direction (Agent -> Client on ctrl lane)
	pong := []byte(`{"ts":12345}`)
	ct2 := agentCtrl.Encrypt(pong)
	pt2, err := clientCtrl.Decrypt(ct2)
	if err != nil {
		t.Fatalf("client ctrl decrypt failed: %v", err)
	}
	if !bytes.Equal(pt2, pong) {
		t.Fatalf("pong mismatch: got %q want %q", pt2, pong)
	}
}
