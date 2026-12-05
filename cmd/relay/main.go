package main

import (
	"crypto/tls"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/timcontrol/timcontrol/internal/relay"
	"github.com/timcontrol/timcontrol/pkg/config"
	"github.com/timcontrol/timcontrol/pkg/updater"
)

func main() {
	cfgPath := flag.String("config", config.DefaultRelayConfigPath(), "path to relay config JSON")
	listen := flag.String("listen", "", "override listen address (e.g. :17880 or :443)")
	localListen := flag.String("local-listen", "", "optional loopback HTTP/WS listener (e.g. 127.0.0.1:17880) when TLS is enabled")
	secret := flag.String("secret", "", "override relay secret")
	tlsCert := flag.String("tls-cert", "", "TLS certificate file path (supports automatic hot-reload)")
	tlsKey := flag.String("tls-key", "", "TLS private key file path")
	githubRepo := flag.String("github-repo", "", "GitHub repository owner/name for upgrades")
	githubToken := flag.String("github-token", "", "GitHub token for private repo upgrades")
	forceUpgrade := flag.Bool("force", false, "force reinstall even if already on latest version")
	saveCfg := flag.Bool("save", false, "save overridden flags into config file")
	printCfg := flag.Bool("print-config", false, "print active config and exit")
	showVersion := flag.Bool("version", false, "print relay version and exit")
	flag.Parse()

	if *showVersion || (flag.NArg() > 0 && flag.Arg(0) == "version") {
		fmt.Printf("timcontrol-relay v%s\n", config.Version)
		return
	}

	cfg, err := config.LoadOrCreateRelayConfig(*cfgPath)
	if err != nil {
		log.Fatalf("load relay config failed: %v", err)
	}
	if v := os.Getenv("TIMCONTROL_LISTEN"); v != "" {
		cfg.ListenAddr = v
	}
	if v := os.Getenv("TIMCONTROL_LOCAL_LISTEN"); v != "" {
		cfg.LocalAddr = v
	}
	if v := os.Getenv("TIMCONTROL_RELAY_SECRET"); v != "" {
		cfg.RelaySecret = v
	}
	if v := os.Getenv("TIMCONTROL_TLS_CERT"); v != "" {
		cfg.TLSCert = v
	}
	if v := os.Getenv("TIMCONTROL_TLS_KEY"); v != "" {
		cfg.TLSKey = v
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
	}
	if *tlsKey != "" {
		cfg.TLSKey = *tlsKey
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
			fmt.Println("正在自动重启 TimControl Relay 服务...")
			_ = updater.RestartServiceNow("relay")
		}
		return
	}

	srv := relay.NewServer(cfg.RelaySecret)
	handler := srv.Handler()
	log.Printf("TimControl Relay v%s starting on %s", config.Version, cfg.ListenAddr)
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

		// Optional loopback plain listener so a co-located VPS agent can keep using ws://127.0.0.1:17880 with zero overhead.
		if cfg.LocalAddr != "" && cfg.LocalAddr != cfg.ListenAddr {
			go func() {
				log.Printf("Local loopback WS/HTTP listener active on %s", cfg.LocalAddr)
				localSrv := &http.Server{
					Addr:              cfg.LocalAddr,
					Handler:           handler,
					ReadHeaderTimeout: 15 * time.Second,
				}
				if err := localSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
					log.Printf("local loopback listener error (%s): %v", cfg.LocalAddr, err)
				}
			}()
		}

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
