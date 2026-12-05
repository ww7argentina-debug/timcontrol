package main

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
)

func writeTestCert(t *testing.T, certPath, keyPath string, serial int64) {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(serial),
		Subject:      pkix.Name{CommonName: "test.local"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		t.Fatalf("create cert: %v", err)
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyDER, err := x509.MarshalECPrivateKey(priv)
	if err != nil {
		t.Fatalf("marshal key: %v", err)
	}
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})
	if err := os.WriteFile(certPath, certPEM, 0600); err != nil {
		t.Fatalf("write cert: %v", err)
	}
	if err := os.WriteFile(keyPath, keyPEM, 0600); err != nil {
		t.Fatalf("write key: %v", err)
	}
}

func TestCertReloaderHotReload(t *testing.T) {
	dir := t.TempDir()
	certPath := filepath.Join(dir, "fullchain.cer")
	keyPath := filepath.Join(dir, "server.key")

	writeTestCert(t, certPath, keyPath, 1001)

	reloader, err := newCertReloader(certPath, keyPath)
	if err != nil {
		t.Fatalf("newCertReloader: %v", err)
	}
	c1, err := reloader.GetCertificate(nil)
	if err != nil || c1 == nil {
		t.Fatalf("initial GetCertificate failed: %v", err)
	}
	x1, err := x509.ParseCertificate(c1.Certificate[0])
	if err != nil {
		t.Fatalf("parse cert 1: %v", err)
	}
	if x1.SerialNumber.Int64() != 1001 {
		t.Fatalf("expected serial 1001, got %d", x1.SerialNumber.Int64())
	}

	// Simulate acme.sh certificate renewal with newer modtime
	writeTestCert(t, certPath, keyPath, 2002)
	future := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(certPath, future, future)
	_ = os.Chtimes(keyPath, future, future)

	// Expire throttle window and verify hot-reload picks up serial 2002
	reloader.mu.Lock()
	reloader.lastChecked = time.Now().Add(-time.Minute)
	reloader.mu.Unlock()

	c2, err := reloader.GetCertificate(nil)
	if err != nil || c2 == nil {
		t.Fatalf("reloaded GetCertificate failed: %v", err)
	}
	x2, err := x509.ParseCertificate(c2.Certificate[0])
	if err != nil {
		t.Fatalf("parse cert 2: %v", err)
	}
	if x2.SerialNumber.Int64() != 2002 {
		t.Fatalf("expected hot-reloaded serial 2002, got %d", x2.SerialNumber.Int64())
	}
}
