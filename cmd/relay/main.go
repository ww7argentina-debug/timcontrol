package main

import (
	"crypto/tls"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/crypto/acme/autocert"

	"github.com/wangcontrol/wangcontrol/internal/relay"
	"github.com/wangcontrol/wangcontrol/pkg/config"
	"github.com/wangcontrol/wangcontrol/pkg/updater"
)

func addrPort(addr string) string {
	idx := strings.LastIndex(addr, ":")
	if idx < 0 {
		return ""
	}
	return addr[idx+1:]
}

func startOptionalLocalLoopback(localAddr, mainListenAddr string, handler http.Handler) {
	if localAddr == "" || localAddr == mainListenAddr {
		return
	}
	// Avoid EADDRINUSE when mainListenAddr binds wildcard ":PORT" and localAddr binds "127.0.0.1:PORT"
	if p := addrPort(localAddr); p != "" && p == addrPort(mainListenAddr) {
		log.Printf("Skipping local loopback listener %s (same port as main listener %s)", localAddr, mainListenAddr)
		return
	}
	go func() {
		log.Printf("Local loopback WS/HTTP listener active on %s", localAddr)
		localSrv := &http.Server{
			Addr:              localAddr,
			Handler:           handler,
			ReadHeaderTimeout: 15 * time.Second,
		}
		if err := localSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Printf("local loopback listener error (%s): %v", localAddr, err)
		}
	}()
}

func main() {
	cfgPath := flag.String("config", config.DefaultRelayConfigPath(), "path to relay config JSON")
	listen := flag.String("listen", "", "override listen address (e.g. :17880 or :443)")
	localListen := flag.String("local-listen", "", "optional loopback HTTP/WS listener (e.g. 127.0.0.1:17880) when TLS is enabled")
	secret := flag.String("secret", "", "override relay secret")
	tlsCert := flag.String("tls-cert", "", "TLS certificate file path (supports automatic hot-reload)")
	tlsKey := flag.String("tls-key", "", "TLS private key file path")
	autoTLSDomain := flag.String("auto-tls-domain", "", "domain for automatic Let's Encrypt TLS-ALPN-01 cert on :443 (no Nginx/Caddy/port 80 needed)")
	autoTLSCache := flag.String("auto-tls-cache", "", "cache directory for automatic Let's Encrypt certificates")
	githubRepo := flag.String("github-repo", "", "GitHub repository owner/name for upgrades")
	githubToken := flag.String("github-token", "", "GitHub token for private repo upgrades")
	forceUpgrade := flag.Bool("force", false, "force reinstall even if already on latest version")
	saveCfg := flag.Bool("save", false, "save overridden flags into config file")
	printCfg := flag.Bool("print-config", false, "print active config and exit")
	showVersion := flag.Bool("version", false, "print relay version and exit")
	flag.Parse()

	if *showVersion || (flag.NArg() > 0 && flag.Arg(0) == "version") {
		fmt.Printf("wangcontrol-relay v%s\n", config.Version)
		return
	}

	cfg, err := config.LoadOrCreateRelayConfig(*cfgPath)
	if err != nil {
		log.Fatalf("load relay config failed: %v", err)
	}
	getEnv := func(primary, legacy string) string {
		if v := os.Getenv(primary); v != "" {
			return v
		}
		return os.Getenv(legacy)
	}
	if v := getEnv("WANGCONTROL_LISTEN", "TIMCONTROL_LISTEN"); v != "" {
		cfg.ListenAddr = v
	}
	if v := getEnv("WANGCONTROL_LOCAL_LISTEN", "TIMCONTROL_LOCAL_LISTEN"); v != "" {
		cfg.LocalAddr = v
	}
	if v := getEnv("WANGCONTROL_RELAY_SECRET", "TIMCONTROL_RELAY_SECRET"); v != "" {
		cfg.RelaySecret = v
	}
	if v := getEnv("WANGCONTROL_TLS_CERT", "TIMCONTROL_TLS_CERT"); v != "" {
		cfg.TLSCert = v
	}
	if v := getEnv("WANGCONTROL_TLS_KEY", "TIMCONTROL_TLS_KEY"); v != "" {
		cfg.TLSKey = v
	}
	if v := getEnv("WANGCONTROL_AUTO_TLS_DOMAIN", "TIMCONTROL_AUTO_TLS_DOMAIN"); v != "" {
		cfg.AutoTLSDomain = v
	}
	if *listen != "" {
		cfg.ListenAddr = *listen
	}
	if *localListen != "" {
		if strings.EqualFold(*localListen, "none") || strings.EqualFold(*localListen, "off") {
			cfg.LocalAddr = ""
		} else {
			cfg.LocalAddr = *localListen
		}
	}
	if *secret != "" {
		cfg.RelaySecret = *secret
	}
	if *tlsCert != "" {
		cfg.TLSCert = *tlsCert
		cfg.AutoTLSDomain = ""
	}
	if *tlsKey != "" {
		cfg.TLSKey = *tlsKey
		cfg.AutoTLSDomain = ""
	}
	if *autoTLSDomain != "" {
		if strings.EqualFold(*autoTLSDomain, "none") || strings.EqualFold(*autoTLSDomain, "off") {
			cfg.AutoTLSDomain = ""
		} else {
			cfg.AutoTLSDomain = strings.TrimSpace(*autoTLSDomain)
			cfg.TLSCert = ""
			cfg.TLSKey = ""
		}
	}
	if *autoTLSCache != "" {
		cfg.AutoTLSCacheDir = *autoTLSCache
	}
	if *githubRepo != "" {
		cfg.GitHubRepo = *githubRepo
	}
	if *githubToken != "" {
		cfg.GitHubToken = *githubToken
	}

	if *saveCfg {
		if err := config.SaveJSON(*cfgPath, cfg); err != nil {
			log.Fatalf("save relay config failed: %v", err)
		}
		log.Printf("Saved relay configuration to %s", *cfgPath)
	}

	if *printCfg {
		out, _ := json.MarshalIndent(cfg, "", "  ")
		fmt.Println(string(out))
		return
	}

	if flag.NArg() > 0 && flag.Arg(0) == "upgrade" {
		res, err := updater.SelfUpgrade("relay", cfg.GitHubRepo, cfg.GitHubToken, *forceUpgrade)
		if err != nil {
			log.Fatalf("relay upgrade failed: %v", err)
		}
		fmt.Println(res.Message)
		if res.Updated {
			fmt.Println("正在自动重启 WANG Control Relay 服务...")
			_ = updater.RestartServiceNow("relay")
		}
		return
	}

	srv := relay.NewServer(cfg.RelaySecret)
	srv.SetVaultPath(filepath.Join(filepath.Dir(*cfgPath), "vault.json"))
	handler := srv.Handler()
	log.Printf("WANG Control Relay v%s starting on %s", config.Version, cfg.ListenAddr)
	log.Printf("Config file: %s", *cfgPath)
	if cfg.RelaySecret != "" {
		log.Printf("Relay secret configured (length=%d). Set the same secret on Agents and Mac Client.", len(cfg.RelaySecret))
	} else {
		log.Printf("WARNING: Relay secret is empty (open relay)!")
	}

	if cfg.TLSCert != "" && cfg.TLSKey != "" {
		reloader, err := newCertReloader(cfg.TLSCert, cfg.TLSKey)
		if err != nil {
			log.Fatalf("failed to load TLS certificate (%s, %s): %v", cfg.TLSCert, cfg.TLSKey, err)
		}
		startOptionalLocalLoopback(cfg.LocalAddr, cfg.ListenAddr, handler)

		httpSrv := &http.Server{
			Addr:              cfg.ListenAddr,
			Handler:           handler,
			ReadHeaderTimeout: 15 * time.Second,
			TLSConfig: &tls.Config{
				MinVersion:     tls.VersionTLS12,
				GetCertificate: reloader.GetCertificate,
			},
		}
		log.Printf("Native TLS enabled on %s (cert=%s, hot-reload active)", cfg.ListenAddr, cfg.TLSCert)
		if err := httpSrv.ListenAndServeTLS("", ""); err != nil {
			log.Fatalf("relay TLS server error: %v", err)
		}
	} else if cfg.AutoTLSDomain != "" {
		cacheDir := cfg.AutoTLSCacheDir
		if cacheDir == "" {
			cacheDir = filepath.Join(filepath.Dir(*cfgPath), "certs")
		}
		if err := os.MkdirAll(cacheDir, 0700); err != nil {
			log.Fatalf("create autocert cache dir (%s): %v", cacheDir, err)
		}
		startOptionalLocalLoopback(cfg.LocalAddr, cfg.ListenAddr, handler)

		mgr := &autocert.Manager{
			Prompt:     autocert.AcceptTOS,
			HostPolicy: autocert.HostWhitelist(cfg.AutoTLSDomain),
			Cache:      autocert.DirCache(cacheDir),
		}
		tlsCfg := mgr.TLSConfig()
		tlsCfg.MinVersion = tls.VersionTLS12

		httpSrv := &http.Server{
			Addr:              cfg.ListenAddr,
			Handler:           handler,
			ReadHeaderTimeout: 15 * time.Second,
			TLSConfig:         tlsCfg,
		}
		log.Printf("Built-in Let's Encrypt Auto-TLS (TLS-ALPN-01) enabled on %s for %s (cache=%s)", cfg.ListenAddr, cfg.AutoTLSDomain, cacheDir)
		if err := httpSrv.ListenAndServeTLS("", ""); err != nil {
			log.Fatalf("relay auto-TLS server error: %v", err)
		}
	} else {
		httpSrv := &http.Server{
			Addr:              cfg.ListenAddr,
			Handler:           handler,
			ReadHeaderTimeout: 15 * time.Second,
		}
		if err := httpSrv.ListenAndServe(); err != nil {
			log.Fatalf("relay server error: %v", err)
		}
	}
}
