package crypto

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"sync"
	"time"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

var (
	prefixC2A = [4]byte{'C', '2', 'A', 0x00}
	prefixA2C = [4]byte{'A', '2', 'C', 0x00}
)

const MaxClockSkewSeconds = 300 // 5 minutes

// SessionCipher provides thread-safe authenticated E2EE encryption/decryption
// with strict monotonic sequence numbers to prevent replay or tampering.
type SessionCipher struct {
	sharedSecret []byte
	salt         []byte
	isAgent      bool

	sendMu     sync.Mutex
	sendAEAD   cipher.AEAD
	sendPrefix [4]byte
	sendSeq    uint64

	recvMu     sync.Mutex
	recvAEAD   cipher.AEAD
	recvPrefix [4]byte
	recvSeq    uint64
}

// hkdfSHA256Key32 derives a single 32-byte key per RFC 5869 (HKDF-Extract + 1 block Expand).
func hkdfSHA256Key32(ikm, salt, info []byte) []byte {
	extract := hmac.New(sha256.New, salt)
	extract.Write(ikm)
	prk := extract.Sum(nil)

	expand := hmac.New(sha256.New, prk)
	expand.Write(info)
	expand.Write([]byte{0x01})
	return expand.Sum(nil)
}

func computeClientMAC(secret string, clientPub, clientNonce []byte, ts int64) []byte {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte("timcontrol-c2a|"))
	m.Write(clientPub)
	m.Write(clientNonce)
	var tsBuf [8]byte
	binary.BigEndian.PutUint64(tsBuf[:], uint64(ts))
	m.Write(tsBuf[:])
	return m.Sum(nil)
}

func computeAgentMAC(secret string, agentPub, agentNonce, clientNonce, clientPub []byte) []byte {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte("timcontrol-a2c|"))
	m.Write(agentPub)
	m.Write(agentNonce)
	m.Write(clientNonce)
	m.Write(clientPub)
	return m.Sum(nil)
}

func newSessionCipherWithInfo(sharedSecret, salt []byte, c2aInfo, a2cInfo string, isAgent bool) (*SessionCipher, error) {
	c2aKey := hkdfSHA256Key32(sharedSecret, salt, []byte(c2aInfo))
	a2cKey := hkdfSHA256Key32(sharedSecret, salt, []byte(a2cInfo))

	c2aBlock, err := aes.NewCipher(c2aKey)
	if err != nil {
		return nil, err
	}
	c2aAEAD, err := cipher.NewGCM(c2aBlock)
	if err != nil {
		return nil, err
	}

	a2cBlock, err := aes.NewCipher(a2cKey)
	if err != nil {
		return nil, err
	}
	a2cAEAD, err := cipher.NewGCM(a2cBlock)
	if err != nil {
		return nil, err
	}

	sharedCopy := make([]byte, len(sharedSecret))
	copy(sharedCopy, sharedSecret)
	saltCopy := make([]byte, len(salt))
	copy(saltCopy, salt)

	sc := &SessionCipher{
		sharedSecret: sharedCopy,
		salt:         saltCopy,
		isAgent:      isAgent,
	}
	if isAgent {
		sc.sendAEAD = a2cAEAD
		sc.sendPrefix = prefixA2C
		sc.recvAEAD = c2aAEAD
		sc.recvPrefix = prefixC2A
	} else {
		sc.sendAEAD = c2aAEAD
		sc.sendPrefix = prefixC2A
		sc.recvAEAD = a2cAEAD
		sc.recvPrefix = prefixA2C
	}
	return sc, nil
}

func newSessionCipher(sharedSecret, clientNonce, agentNonce []byte, isAgent bool) (*SessionCipher, error) {
	salt := make([]byte, 0, len(clientNonce)+len(agentNonce))
	salt = append(salt, clientNonce...)
	salt = append(salt, agentNonce...)
	return newSessionCipherWithInfo(sharedSecret, salt, "timcontrol-aes256-c2a", "timcontrol-aes256-a2c", isAgent)
}

// DeriveSubCipher derives an independent domain-separated AES-256-GCM cipher with its own
// monotonic sequence space (e.g. "ctrl" for a dedicated dual-TCP priority control/input lane).
func (s *SessionCipher) DeriveSubCipher(label string) (*SessionCipher, error) {
	if s == nil || len(s.sharedSecret) == 0 || len(s.salt) == 0 || label == "" {
		return nil, errors.New("cannot derive sub-cipher from uninitialized session cipher")
	}
	return newSessionCipherWithInfo(
		s.sharedSecret,
		s.salt,
		"timcontrol-aes256-"+label+"-c2a",
		"timcontrol-aes256-"+label+"-a2c",
		s.isAgent,
	)
}

// AgentHandshake verifies Client's AuthInit and returns AuthResp + established SessionCipher.
func AgentHandshake(accessSecret string, initMsg *protocol.AuthInit) (*protocol.AuthResp, *SessionCipher, error) {
	if initMsg == nil || initMsg.Type != "auth_init" {
		return nil, nil, errors.New("invalid auth_init message")
	}
	now := time.Now().Unix()
	if math.Abs(float64(now-initMsg.Timestamp)) > MaxClockSkewSeconds {
		return nil, nil, errors.New("auth timestamp outside allowed clock skew")
	}

	clientPubBytes, err := base64.StdEncoding.DecodeString(initMsg.ClientPub)
	if err != nil || len(clientPubBytes) != 65 {
		return nil, nil, errors.New("invalid client public key")
	}
	clientNonce, err := base64.StdEncoding.DecodeString(initMsg.Nonce)
	if err != nil || len(clientNonce) != 16 {
		return nil, nil, errors.New("invalid client nonce")
	}
	clientMAC, err := base64.StdEncoding.DecodeString(initMsg.MAC)
	if err != nil {
		return nil, nil, errors.New("invalid client mac encoding")
	}

	expectedMAC := computeClientMAC(accessSecret, clientPubBytes, clientNonce, initMsg.Timestamp)
	if !hmac.Equal(clientMAC, expectedMAC) {
		return nil, nil, errors.New("authentication failed: invalid access secret")
	}

	curve := ecdh.P256()
	clientPub, err := curve.NewPublicKey(clientPubBytes)
	if err != nil {
		return nil, nil, fmt.Errorf("parse client pubkey: %w", err)
	}

	agentPriv, err := curve.GenerateKey(rand.Reader)
	if err != nil {
		return nil, nil, fmt.Errorf("generate agent keypair: %w", err)
	}
	agentPubBytes := agentPriv.PublicKey().Bytes()

	agentNonce := make([]byte, 16)
	if _, err := rand.Read(agentNonce); err != nil {
		return nil, nil, err
	}

	sharedSecret, err := agentPriv.ECDH(clientPub)
	if err != nil {
		return nil, nil, fmt.Errorf("ecdh derive: %w", err)
	}

	sc, err := newSessionCipher(sharedSecret, clientNonce, agentNonce, true)
	if err != nil {
		return nil, nil, err
	}

	agentMAC := computeAgentMAC(accessSecret, agentPubBytes, agentNonce, clientNonce, clientPubBytes)
	resp := &protocol.AuthResp{
		Type:     "auth_resp",
		AgentPub: base64.StdEncoding.EncodeToString(agentPubBytes),
		Nonce:    base64.StdEncoding.EncodeToString(agentNonce),
		MAC:      base64.StdEncoding.EncodeToString(agentMAC),
	}
	return resp, sc, nil
}

// ClientHandshakeState holds ephemeral client handshake material.
type ClientHandshakeState struct {
	priv        *ecdh.PrivateKey
	pubBytes    []byte
	clientNonce []byte
	secret      string
}

// ClientHandshakeInit builds AuthInit for Go clients/tests.
func ClientHandshakeInit(accessSecret string) (*protocol.AuthInit, *ClientHandshakeState, error) {
	curve := ecdh.P256()
	priv, err := curve.GenerateKey(rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	pubBytes := priv.PublicKey().Bytes()
	nonce := make([]byte, 16)
	if _, err := rand.Read(nonce); err != nil {
		return nil, nil, err
	}
	ts := time.Now().Unix()
	mac := computeClientMAC(accessSecret, pubBytes, nonce, ts)

	msg := &protocol.AuthInit{
		Type:      "auth_init",
		ClientPub: base64.StdEncoding.EncodeToString(pubBytes),
		Nonce:     base64.StdEncoding.EncodeToString(nonce),
		Timestamp: ts,
		MAC:       base64.StdEncoding.EncodeToString(mac),
	}
	return msg, &ClientHandshakeState{
		priv:        priv,
		pubBytes:    pubBytes,
		clientNonce: nonce,
		secret:      accessSecret,
	}, nil
}

// ClientHandshakeFinish verifies Agent's AuthResp and establishes SessionCipher.
func ClientHandshakeFinish(st *ClientHandshakeState, resp *protocol.AuthResp) (*SessionCipher, error) {
	if resp == nil || resp.Type != "auth_resp" {
		if resp != nil && resp.Error != "" {
			return nil, errors.New(resp.Error)
		}
		return nil, errors.New("invalid auth_resp")
	}
	agentPubBytes, err := base64.StdEncoding.DecodeString(resp.AgentPub)
	if err != nil || len(agentPubBytes) != 65 {
		return nil, errors.New("invalid agent public key")
	}
	agentNonce, err := base64.StdEncoding.DecodeString(resp.Nonce)
	if err != nil || len(agentNonce) != 16 {
		return nil, errors.New("invalid agent nonce")
	}
	agentMAC, err := base64.StdEncoding.DecodeString(resp.MAC)
	if err != nil {
		return nil, errors.New("invalid agent mac")
	}
	expected := computeAgentMAC(st.secret, agentPubBytes, agentNonce, st.clientNonce, st.pubBytes)
	if !hmac.Equal(agentMAC, expected) {
		return nil, errors.New("agent authentication failed (possible MITM or secret mismatch)")
	}
	agentPub, err := ecdh.P256().NewPublicKey(agentPubBytes)
	if err != nil {
		return nil, err
	}
	shared, err := st.priv.ECDH(agentPub)
	if err != nil {
		return nil, err
	}
	return newSessionCipher(shared, st.clientNonce, agentNonce, false)
}

// Encrypt encrypts plaintext into `[8B seq][ciphertext+tag]`.
func (s *SessionCipher) Encrypt(plaintext []byte) []byte {
	s.sendMu.Lock()
	s.sendSeq++
	seq := s.sendSeq
	s.sendMu.Unlock()

	var nonce [12]byte
	copy(nonce[0:4], s.sendPrefix[:])
	binary.BigEndian.PutUint64(nonce[4:12], seq)

	aad := nonce[4:12]
	out := make([]byte, 8, 8+len(plaintext)+s.sendAEAD.Overhead())
	binary.BigEndian.PutUint64(out[0:8], seq)
	return s.sendAEAD.Seal(out, nonce[:], plaintext, aad)
}

// Decrypt verifies strict sequence order and decrypts `[8B seq][ciphertext+tag]`.
func (s *SessionCipher) Decrypt(packet []byte) ([]byte, error) {
	if len(packet) < 8+s.recvAEAD.Overhead() {
		return nil, errors.New("ciphertext packet too short")
	}
	seq := binary.BigEndian.Uint64(packet[0:8])

	s.recvMu.Lock()
	expected := s.recvSeq + 1
	if seq != expected {
		s.recvMu.Unlock()
		return nil, fmt.Errorf("invalid sequence number: got %d, want %d", seq, expected)
	}
	s.recvSeq = seq
	s.recvMu.Unlock()

	var nonce [12]byte
	copy(nonce[0:4], s.recvPrefix[:])
	copy(nonce[4:12], packet[0:8])

	plaintext, err := s.recvAEAD.Open(nil, nonce[:], packet[8:], packet[0:8])
	if err != nil {
		return nil, fmt.Errorf("aead decrypt failed: %w", err)
	}
	return plaintext, nil
}
