package main

import (
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"

	"github.com/timcontrol/timcontrol/internal/relay"
	"github.com/timcontrol/timcontrol/pkg/config"
	"github.com/timcontrol/timcontrol/pkg/updater"
)

func main() {
	cfgPath := flag.String("config", config.DefaultRelayConfigPath(), "path to relay config JSON")
	listen := flag.String("listen", "", "override listen address (e.g. :17880)")
	secret := flag.String("secret", "", "override relay secret")
	tlsCert := flag.String("tls-cert", "", "TLS certificate file path")
	tlsKey := flag.String("tls-key", "", "TLS key file path")
	githubRepo := flag.String("github-repo", "", "GitHub repository owner/name for upgrades")
	githubToken := flag.String("github-token", "", "GitHub token for private repo upgrades")
	forceUpgrade := flag.Bool("force", false, "force reinstall even if already on latest version")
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
	if v := os.Getenv("TIMCONTROL_RELAY_SECRET"); v != "" {
		cfg.RelaySecret = v
	}
	if *listen != "" {
		cfg.ListenAddr = *listen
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
	log.Printf("TimControl Relay v%s starting on %s", config.Version, cfg.ListenAddr)
	log.Printf("Config file: %s", *cfgPath)
	if cfg.RelaySecret != "" {
		log.Printf("Relay secret configured (length=%d). Set the same secret on Agents and Mac Client.", len(cfg.RelaySecret))
	} else {
		log.Printf("WARNING: Relay secret is empty (open relay)!")
	}

	if cfg.TLSCert != "" && cfg.TLSKey != "" {
		log.Printf("TLS enabled using %s", cfg.TLSCert)
		if err := http.ListenAndServeTLS(cfg.ListenAddr, cfg.TLSCert, cfg.TLSKey, srv.Handler()); err != nil {
			log.Fatalf("relay TLS server error: %v", err)
		}
	} else {
		if err := http.ListenAndServe(cfg.ListenAddr, srv.Handler()); err != nil {
			log.Fatalf("relay server error: %v", err)
		}
	}
}
