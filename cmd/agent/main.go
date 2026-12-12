package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"syscall"

	"github.com/wangcontrol/wangcontrol/internal/encoder"
	"github.com/wangcontrol/wangcontrol/pkg/config"
	"github.com/wangcontrol/wangcontrol/pkg/updater"
)

var flagNoTray bool

func main() {
	cfgPath := flag.String("config", config.DefaultAgentConfigPath(), "path to agent config JSON")
	relayURL := flag.String("relay", "", "primary VPS relay URL (e.g. wss://vps.example.com:17880; supports comma-separated URLs)")
	addRelayURL := flag.String("add-relay", "", "append/update an additional VPS relay URL for multi-relay failover")
	relaySecret := flag.String("relay-secret", "", "shared relay secret")
	accessSecret := flag.String("access-secret", "", "E2EE access secret for connecting from Mac")
	deviceName := flag.String("name", "", "friendly device name")
	group := flag.String("group", "", "device group (e.g. 'Unraid VM', 'Home LAN', 'Overseas VPS')")
	lanPort := flag.Int("lan-port", 0, "local LAN/direct TCP port (default 17890)")
	noLan := flag.Bool("no-lan", false, "disable direct TCP listener & UDP beacon (relay-only mode)")
	noBeacon := flag.Bool("no-beacon", false, "disable LAN UDP beacon while keeping direct TCP port active (recommended for public VPS)")
	virtualDisplay := flag.String("virtual-display", "", "macOS headless virtual display preset: auto, off, 1920x1080, 2560x1440, 3840x2160")
	noTray := flag.Bool("no-tray", false, "disable macOS menu bar status icon (headless CLI mode)")
	githubRepo := flag.String("github-repo", "", "GitHub repository owner/name for one-click upgrades")
	githubToken := flag.String("github-token", "", "GitHub token for private repo release upgrades")
	forceUpgrade := flag.Bool("force", false, "force reinstall even if already on latest version")
	saveCfg := flag.Bool("save", false, "save overridden flags into config file")
	printCfg := flag.Bool("print-config", false, "print active config and exit")
	showVersion := flag.Bool("version", false, "print agent version and exit")

	workerMode := flag.Bool("worker", false, "internal: Windows active-session desktop worker mode")
	workerAddr := flag.String("worker-addr", "", "internal: worker loopback bind addr")
	workerToken := flag.String("worker-token", "", "internal: worker auth token")
	flag.Parse()

	if *showVersion || (flag.NArg() > 0 && flag.Arg(0) == "version") {
		fmt.Printf("wangcontrol-agent v%s\n", config.Version)
		return
	}

	// Clean up any leftover .old* backups from previous Windows in-place self-upgrades
	if selfExe, err := os.Executable(); err == nil {
		updater.CleanOldBackups(selfExe)
	}

	// Keep remote control, Ping/Pong, and video forwarding responsive even under 100%-CPU games.
	boostAgentProcessPriority()

	if *workerMode {
		if err := runDesktopWorker(*workerAddr, *workerToken); err != nil {
			log.Fatalf("desktop worker error: %v", err)
		}
		return
	}

	cfg, err := config.LoadOrCreateAgentConfig(*cfgPath)
	if err != nil {
		log.Fatalf("load config (%s): %v", *cfgPath, err)
	}

	// Environment variable overrides (WANGCONTROL_* with TIMCONTROL_* legacy fallback)
	getEnv := func(primary, legacy string) string {
		if v := os.Getenv(primary); v != "" {
			return v
		}
		return os.Getenv(legacy)
	}
	if v := getEnv("WANGCONTROL_RELAY_URL", "TIMCONTROL_RELAY_URL"); v != "" {
		cfg.RelayURL = v
	}
	if v := getEnv("WANGCONTROL_RELAY_SECRET", "TIMCONTROL_RELAY_SECRET"); v != "" {
		cfg.RelaySecret = v
	}
	if v := getEnv("WANGCONTROL_ACCESS_SECRET", "TIMCONTROL_ACCESS_SECRET"); v != "" {
		cfg.AccessSecret = v
	}
	if v := getEnv("WANGCONTROL_NAME", "TIMCONTROL_NAME"); v != "" {
		cfg.DeviceName = v
	}
	if v := getEnv("WANGCONTROL_GROUP", "TIMCONTROL_GROUP"); v != "" {
		cfg.Group = v
	}
	if v := getEnv("WANGCONTROL_GITHUB_REPO", "TIMCONTROL_GITHUB_REPO"); v != "" {
		cfg.GitHubRepo = v
	}
	if v := getEnv("WANGCONTROL_GITHUB_TOKEN", "TIMCONTROL_GITHUB_TOKEN"); v != "" {
		cfg.GitHubToken = v
	}

	// CLI flag overrides
	if *relayURL != "" {
		cfg.RelayURL = *relayURL
	}
	if *relaySecret != "" && *addRelayURL == "" {
		cfg.RelaySecret = *relaySecret
	}
	if *addRelayURL != "" {
		cfg.UpsertRelay(*addRelayURL, *relaySecret)
	}
	if *accessSecret != "" {
		cfg.AccessSecret = *accessSecret
	}
	if *deviceName != "" {
		cfg.DeviceName = *deviceName
	}
	if *group != "" {
		cfg.Group = *group
	}
	if *lanPort > 0 {
		cfg.LANPort = *lanPort
	}
	if *noBeacon {
		cfg.EnableLAN = true
		cfg.EnableBeacon = false
		cfg.DirectPolicy = "enabled"
		if cfg.LANPort <= 0 {
			cfg.LANPort = config.DefaultAgentPort
		}
	}
	if *noLan {
		cfg.EnableLAN = false
		cfg.EnableBeacon = false
		cfg.DirectPolicy = "disabled"
	}
	if *virtualDisplay != "" {
		cfg.VirtualDisplay = *virtualDisplay
	}
	flagNoTray = *noTray
	if *githubRepo != "" {
		cfg.GitHubRepo = *githubRepo
	}
	if *githubToken != "" {
		cfg.GitHubToken = *githubToken
	}

	if *saveCfg {
		if err := config.SaveJSON(*cfgPath, cfg); err != nil {
			log.Fatalf("save config failed: %v", err)
		}
		log.Printf("Saved configuration to %s", *cfgPath)
	}

	if *printCfg {
		out, _ := json.MarshalIndent(cfg, "", "  ")
		fmt.Println(string(out))
		return
	}

	// Check lifecycle subcommands: upgrade / install / uninstall
	if flag.NArg() > 0 {
		if flag.Arg(0) == "upgrade" {
			res, err := updater.SelfUpgrade("agent", cfg.GitHubRepo, cfg.GitHubToken, *forceUpgrade)
			if err != nil {
				log.Fatalf("upgrade failed: %v", err)
			}
			fmt.Println(res.Message)
			if res.Updated {
				fmt.Println("正在自动重启 WANG Control Agent 服务...")
				_ = updater.RestartServiceNow("agent")
			}
			return
		}
		handled, err := handleServiceCommand(flag.Arg(0), *cfgPath)
		if handled {
			if err != nil {
				log.Fatalf("service command %q failed: %v", flag.Arg(0), err)
			}
			return
		}
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// On Windows hosts without FFmpeg, silently provision ffmpeg.exe into C:\ProgramData\WangControl\bin
	// in the background so NVIDIA/AMD/Intel H.264 hardware encoding works out-of-the-box with zero manual setup.
	go encoder.EnsureFFmpegBackground(ctx)

	if err := runPlatformAgent(ctx, cfg); err != nil {
		log.Fatalf("agent error: %v", err)
	}
}
