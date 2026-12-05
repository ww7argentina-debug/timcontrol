package main

import (
	"crypto/tls"
	"fmt"
	"log"
	"os"
	"sync"
	"time"
)

// certReloader loads a TLS certificate/key pair from disk and transparently
// hot-reloads it whenever acme.sh / certbot renews the files on disk.
type certReloader struct {
	certPath string
	keyPath  string

	mu          sync.RWMutex
	cert        *tls.Certificate
	certModTime time.Time
	keyModTime  time.Time
	lastChecked time.Time
}

func newCertReloader(certPath, keyPath string) (*certReloader, error) {
	r := &certReloader{
		certPath: certPath,
		keyPath:  keyPath,
	}
	if err := r.reload(true); err != nil {
		return nil, err
	}
	return r, nil
}

func (r *certReloader) reload(force bool) error {
	certStat, err := os.Stat(r.certPath)
	if err != nil {
		return fmt.Errorf("stat tls cert %q: %w", r.certPath, err)
	}
	keyStat, err := os.Stat(r.keyPath)
	if err != nil {
		return fmt.Errorf("stat tls key %q: %w", r.keyPath, err)
	}

	r.mu.RLock()
	unchanged := !force && r.cert != nil &&
		certStat.ModTime().Equal(r.certModTime) &&
		keyStat.ModTime().Equal(r.keyModTime)
	r.mu.RUnlock()
	if unchanged {
		r.mu.Lock()
		r.lastChecked = time.Now()
		r.mu.Unlock()
		return nil
	}

	pair, err := tls.LoadX509KeyPair(r.certPath, r.keyPath)
	if err != nil {
		return fmt.Errorf("load x509 keypair: %w", err)
	}

	r.mu.Lock()
	wasLoaded := r.cert != nil
	r.cert = &pair
	r.certModTime = certStat.ModTime()
	r.keyModTime = keyStat.ModTime()
	r.lastChecked = time.Now()
	r.mu.Unlock()

	if wasLoaded {
		log.Printf("[tls] hot-reloaded updated certificate from %s", r.certPath)
	}
	return nil
}

func (r *certReloader) GetCertificate(_ *tls.ClientHelloInfo) (*tls.Certificate, error) {
	r.mu.RLock()
	needCheck := time.Since(r.lastChecked) >= 30*time.Second
	cur := r.cert
	r.mu.RUnlock()

	if needCheck {
		if err := r.reload(false); err != nil {
			log.Printf("[tls] cert hot-reload failed (keeping previous valid cert): %v", err)
		}
		r.mu.RLock()
		cur = r.cert
		r.mu.RUnlock()
	}
	return cur, nil
}
