package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"github.com/wangcontrol/wangcontrol/internal/session"
	hoststats "github.com/wangcontrol/wangcontrol/internal/sysinfo"
	"github.com/wangcontrol/wangcontrol/pkg/config"
	"github.com/wangcontrol/wangcontrol/pkg/protocol"
	"github.com/wangcontrol/wangcontrol/pkg/sysinfo"
	"github.com/wangcontrol/wangcontrol/pkg/updater"
)

var directUpgrader = websocket.Upgrader{
	ReadBufferSize:  256 * 1024,
	WriteBufferSize: 256 * 1024,
	CheckOrigin:     func(r *http.Request) bool { return true },
}

// Agent coordinates:
//  1. Direct LAN WebSocket server (ultra-low latency when Mac is at home)
//  2. LAN UDP discovery beacon (instant auto-discovery on home network)
//  3. Persistent reverse connection to overseas VPS Relay (reliable access when traveling)
type activeRelayLoop struct {
	ep     config.RelayEndpoint
	cancel context.CancelFunc
}

type Agent struct {
	cfg     *config.AgentConfig
	backend session.DesktopBackend

	relayMu         sync.Mutex
	relayCtx        context.Context
	activeRelays    map[string]activeRelayLoop
	connectedRelays map[string]bool

	activeSessions atomic.Int32

	announceMu  sync.Mutex
	announceChs map[chan struct{}]struct{}
}

func NewAgent(cfg *config.AgentConfig, backend session.DesktopBackend) *Agent {
	return &Agent{
		cfg:             cfg,
		backend:         backend,
		activeRelays:    make(map[string]activeRelayLoop),
		connectedRelays: make(map[string]bool),
		announceChs:     make(map[chan struct{}]struct{}),
	}
}

func (a *Agent) runSessionHandler(h *session.Handler) {
	a.activeSessions.Add(1)
	defer a.activeSessions.Add(-1)
	h.Run()
}

// ActiveSessionCount returns the number of currently active remote sessions (LAN, Direct, P2P, or Relay).
func (a *Agent) ActiveSessionCount() int {
	n := int(a.activeSessions.Load())
	if n < 0 {
		return 0
	}
	return n
}

// ConnectedRelaySummary returns (connectedRelays, configuredRelays) for status indicators.
func (a *Agent) ConnectedRelaySummary() (int, int) {
	a.relayMu.Lock()
	defer a.relayMu.Unlock()
	total := len(a.activeRelays)
	connected := 0
	for k := range a.activeRelays {
		if a.connectedRelays[k] {
			connected++
		}
	}
	return connected, total
}

func (a *Agent) setRelayConnected(epURL string, ok bool) {
	key := strings.ToLower(strings.TrimRight(strings.TrimSpace(epURL), "/"))
	if key == "" {
		return
	}
	a.relayMu.Lock()
	if a.connectedRelays == nil {
		a.connectedRelays = make(map[string]bool)
	}
	if ok {
		a.connectedRelays[key] = true
	} else {
		delete(a.connectedRelays, key)
	}
	a.relayMu.Unlock()
}

func (a *Agent) registerAnnounceCh() chan struct{} {
	ch := make(chan struct{}, 1)
	a.announceMu.Lock()
	if a.announceChs == nil {
		a.announceChs = make(map[chan struct{}]struct{})
	}
	a.announceChs[ch] = struct{}{}
	a.announceMu.Unlock()
	return ch
}

func (a *Agent) unregisterAnnounceCh(ch chan struct{}) {
	a.announceMu.Lock()
	delete(a.announceChs, ch)
	a.announceMu.Unlock()
}

func (a *Agent) broadcastIdentityNow() {
	a.announceMu.Lock()
	for ch := range a.announceChs {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
	a.announceMu.Unlock()
}

func (a *Agent) deviceInfo() *protocol.DeviceInfo {
	priv, label := sysinfo.PrivilegeStatus()
	var lanIPs []string
	var ipv6s []string
	lanPort := 0
	if a.cfg.EnableLAN {
		// On Home LAN / desktop / Unraid hosts (EnableBeacon=true), report private LAN IPv4s.
		// On Public VPS hosts (EnableBeacon=false), omit unreachable VPC private IPs (e.g. 10.0.0.x)
		// so clients connect directly via PublicIP:LANPort / IPv6:LANPort without wasting LAN dial timeouts!
		if a.cfg.EnableBeacon {
			lanIPs = sysinfo.LocalIPv4s()
		}
		ipv6s = sysinfo.LocalIPv6s()
		lanPort = a.cfg.LANPort
		if lanPort <= 0 {
			lanPort = config.DefaultAgentPort
		}
	}
	tel := hoststats.LatestTelemetry()
	var cpuPct, memPct float64
	if tel != nil {
		cpuPct = tel.CPUPct
		memPct = tel.MemPct
	}
	return &protocol.DeviceInfo{
		ID:             a.cfg.DeviceID,
		Name:           a.cfg.GetDeviceName(),
		Group:          a.cfg.Group,
		OS:             runtime.GOOS,
		Arch:           runtime.GOARCH,
		Version:        config.Version,
		LANIPs:         lanIPs,
		IPv6s:          ipv6s,
		LANPort:        lanPort,
		Privileged:     priv,
		PrivilegeLabel: label,
		Displays:       a.backend.Displays(),
		CPUPercent:     cpuPct,
		MemPercent:     memPct,
		Online:         true,
		LastSeen:       time.Now().Unix(),
		IsRelayHost:    a.cfg.HasLoopbackRelay(),
		Telemetry:      tel,
	}
}

func (a *Agent) Run(ctx context.Context) error {
	priv, label := sysinfo.PrivilegeStatus()
	log.Printf("WANG Control Agent v%s starting", config.Version)
	log.Printf("  Device:     %s (ID: %s, Group: %s)", a.cfg.DeviceName, a.cfg.DeviceID, a.cfg.Group)
	log.Printf("  Privilege:  %s (privileged=%v)", label, priv)
	log.Printf("  LAN IPs:    %v (port %d)", sysinfo.LocalIPv4s(), a.cfg.LANPort)
	if v6 := sysinfo.LocalIPv6s(); len(v6) > 0 {
		log.Printf("  Public IPv6:%v (direct WAN enabled!)", v6)
	}
	relays := a.cfg.AllRelays()
	if len(relays) > 0 {
		for i, ep := range relays {
			log.Printf("  VPS Relay #%d: %s", i+1, ep.URL)
		}
	} else {
		log.Printf("  VPS Relay:  (not configured - LAN direct only)")
	}

	cfgPath := a.cfg.ConfigPath
	if cfgPath == "" {
		cfgPath = config.DefaultAgentConfigPath()
	}
	_, unraidErr := os.Stat("/etc/unraid-version")
	isUnraid := runtime.GOOS == "linux" && (strings.HasPrefix(cfgPath, "/boot/") || unraidErr == nil)
	trafficLedgerPath := filepath.Join(filepath.Dir(cfgPath), "traffic.json")
	if isUnraid {
		// Unraid boots from a USB flash drive (/boot): keep periodic traffic writes in RAM tmpfs
		// so we NEVER wear out the user's Unraid USB boot stick!
		_ = os.MkdirAll("/var/run/wangcontrol", 0755)
		trafficLedgerPath = "/var/run/wangcontrol/traffic.json"
	}
	hoststats.InitTrafficTracker(ctx, trafficLedgerPath)

	// Start lightweight background live telemetry (CPU, Mem, Disk, Net, Traffic, GeoIP & CT/CU/CM TCPing)
	groupLower := strings.ToLower(strings.TrimSpace(a.cfg.Group))
	isVPSGroup := strings.Contains(groupLower, "vps")
	isWANVPS := runtime.GOOS == "linux" && !isUnraid && (!a.cfg.EnableLAN || !a.cfg.EnableBeacon || a.cfg.HasLoopbackRelay() || isVPSGroup)

	// Seamless v1.2.2 upgrade for existing Public VPS agents (non-relay) previously installed with legacy --no-lan:
	// enable direct E2EE TCP 17890 listener (keeping UDP beacon disabled) unless user explicitly set DirectPolicy="disabled".
	if isWANVPS && !a.cfg.HasLoopbackRelay() && !a.cfg.EnableLAN && a.cfg.DirectPolicy == "" {
		a.cfg.EnableLAN = true
		a.cfg.EnableBeacon = false
		a.cfg.DirectPolicy = "enabled"
		if a.cfg.LANPort <= 0 {
			a.cfg.LANPort = config.DefaultAgentPort
		}
		if err := a.cfg.Save(); err != nil {
			log.Printf("[agent] failed to persist public VPS direct-first upgrade: %v", err)
		} else {
			log.Printf("[agent] enabled public VPS direct-first TCP :%d (E2EE, no LAN beacon)", a.cfg.LANPort)
		}
		go openLinuxDirectFirewallPort(a.cfg.LANPort)
	}

	rawProbes := a.cfg.GetProbeTargets()
	probeSpecs := make([]protocol.ProbeTargetSpec, 0, len(rawProbes))
	for _, pt := range rawProbes {
		probeSpecs = append(probeSpecs, protocol.ProbeTargetSpec{
			Key:    pt.Key,
			Label:  pt.Label,
			Target: pt.Target,
		})
	}
	hoststats.StartTelemetryLoop(ctx, hoststats.TelemetryOptions{
		EnableWANProbe: isWANVPS,
		EnableGeoIP:    isWANVPS,
		ProbeTargets:   probeSpecs,
	})

	if runtime.GOOS == "linux" && a.cfg.HasLoopbackRelay() {
		go a.syncColocatedRelayOnce(ctx)
	}

	if a.cfg.EnableLAN {
		go a.serveDirectLAN(ctx)
	}
	if a.cfg.EnableBeacon {
		go a.serveLANBeacon(ctx)
	}

	a.relayMu.Lock()
	a.relayCtx = ctx
	a.relayMu.Unlock()
	a.cfg.SetRelaysChangedCallback(a.reconcileRelays)
	a.cfg.SetIdentityChangedCallback(a.broadcastIdentityNow)
	a.reconcileRelays()

	<-ctx.Done()
	return nil
}

// openLinuxDirectFirewallPort best-effort allows the direct E2EE TCP port in local UFW / firewalld
// when a public VPS upgrades to direct-first mode. Fails silently if neither firewall manager is active.
func openLinuxDirectFirewallPort(port int) {
	if runtime.GOOS != "linux" || port <= 0 || port > 65535 {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	portStr := strconv.Itoa(port)
	if ufwPath, err := exec.LookPath("ufw"); err == nil {
		if out, err := exec.CommandContext(ctx, ufwPath, "status").Output(); err == nil &&
			strings.Contains(string(out), "Status: active") {
			_ = exec.CommandContext(ctx, ufwPath, "allow", portStr+"/tcp").Run()
		}
	}
	if fwPath, err := exec.LookPath("firewall-cmd"); err == nil {
		if exec.CommandContext(ctx, fwPath, "--state").Run() == nil {
			_ = exec.CommandContext(ctx, fwPath, "--permanent", "--add-port="+portStr+"/tcp").Run()
			_ = exec.CommandContext(ctx, fwPath, "--reload").Run()
		}
	}
}

func (a *Agent) reconcileRelays() {
	a.relayMu.Lock()
	defer a.relayMu.Unlock()
	if a.relayCtx == nil || a.relayCtx.Err() != nil {
		return
	}

	desiredList := a.cfg.AllRelays()
	desired := make(map[string]config.RelayEndpoint, len(desiredList))
	for _, ep := range desiredList {
		key := strings.ToLower(strings.TrimRight(strings.TrimSpace(ep.URL), "/"))
		if key != "" {
			desired[key] = ep
		}
	}

	// Stop removed or secret-changed relay loops
	for key, running := range a.activeRelays {
		nextEp, keep := desired[key]
		if !keep || running.ep.Secret != nextEp.Secret {
			log.Printf("[agent] stopping relay loop for %s", running.ep.URL)
			running.cancel()
			delete(a.activeRelays, key)
		}
	}

	// Start newly added or updated relay loops
	for key, ep := range desired {
		if _, exists := a.activeRelays[key]; exists {
			continue
		}
		subCtx, cancel := context.WithCancel(a.relayCtx)
		a.activeRelays[key] = activeRelayLoop{ep: ep, cancel: cancel}
		log.Printf("[agent] starting relay loop for %s", ep.URL)
		go a.relayLoop(subCtx, ep)
	}
}

func (a *Agent) serveDirectLAN(ctx context.Context) {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(a.deviceInfo())
	})
	mux.HandleFunc("/ws/direct", func(w http.ResponseWriter, r *http.Request) {
		ws, err := directUpgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		tag := "LAN"
		if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
			if ip := net.ParseIP(host); ip != nil {
				if ip.To4() == nil && !ip.IsLoopback() {
					tag = "IPv6"
				} else if !ip.IsLoopback() && !ip.IsPrivate() && !ip.IsLinkLocalUnicast() {
					tag = "Direct"
				}
			}
		}
		log.Printf("[agent] direct %s connection from %s", tag, r.RemoteAddr)
		h := session.NewHandler(session.NewWSTransport(ws), a.cfg, a.backend, tag)
		go a.runSessionHandler(h)
	})

	addr := fmt.Sprintf(":%d", a.cfg.LANPort)
	srv := &http.Server{Addr: addr, Handler: mux}
	go func() {
		<-ctx.Done()
		shutCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutCtx)
	}()

	log.Printf("[agent] direct LAN listener active on %s", addr)
	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Printf("[agent] direct LAN server error: %v", err)
	}
}

func (a *Agent) serveLANBeacon(ctx context.Context) {
	pc, err := net.ListenPacket("udp4", fmt.Sprintf(":%d", config.DefaultBeaconPort))
	if err != nil {
		log.Printf("[agent] LAN UDP beacon disabled (%v)", err)
		return
	}
	defer pc.Close()
	go func() {
		<-ctx.Done()
		_ = pc.Close()
	}()

	buf := make([]byte, 512)
	for {
		n, addr, err := pc.ReadFrom(buf)
		if err != nil {
			return
		}
		msg := strings.TrimSpace(string(buf[:n]))
		if msg == "WANGCONTROL_DISCOVER" || msg == "TIMCONTROL_DISCOVER" {
			data, err := json.Marshal(a.deviceInfo())
			if err == nil {
				_, _ = pc.WriteTo(data, addr)
			}
		}
	}
}

func buildWSURL(base, path, query string) (string, error) {
	u, err := url.Parse(strings.TrimRight(base, "/"))
	if err != nil {
		return "", err
	}
	switch u.Scheme {
	case "http":
		u.Scheme = "ws"
	case "https":
		u.Scheme = "wss"
	case "ws", "wss":
	default:
		u.Scheme = "ws"
	}
	u.Path = strings.TrimRight(u.Path, "/") + path
	u.RawQuery = query
	return u.String(), nil
}

func (a *Agent) relayLoop(ctx context.Context, ep config.RelayEndpoint) {
	backoff := 1 * time.Second
	for {
		select {
		case <-ctx.Done():
			return
		default:
		}

		registered, err := a.connectRelayOnce(ctx, ep)
		if ctx.Err() != nil {
			return
		}
		if registered {
			backoff = 1 * time.Second
		}
		if err != nil {
			if strings.Contains(err.Error(), "duplicate_self_relay") {
				log.Printf("[agent] relay %s already connected via local loopback; idling duplicate route", ep.URL)
				select {
				case <-ctx.Done():
					return
				case <-time.After(5 * time.Minute):
				}
				continue
			}
			log.Printf("[agent] relay %s disconnected (%v); reconnecting in %s", ep.URL, err, backoff)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		backoff *= 2
		if backoff > 15*time.Second {
			backoff = 15 * time.Second
		}
	}
}

var (
	agentRelayPingInterval      = 10 * time.Second
	agentRelayHeartbeatInterval = 5 * time.Second
	agentRelayReadTimeout       = 30 * time.Second
	agentRelayWriteTimeout      = 10 * time.Second
)

func compareSemverLoose(a, b string) int {
	pa := strings.Split(strings.TrimPrefix(strings.TrimSpace(a), "v"), ".")
	pb := strings.Split(strings.TrimPrefix(strings.TrimSpace(b), "v"), ".")
	n := len(pa)
	if len(pb) > n {
		n = len(pb)
	}
	for i := 0; i < n; i++ {
		var va, vb int
		if i < len(pa) {
			va, _ = strconv.Atoi(strings.SplitN(pa[i], "-", 2)[0])
		}
		if i < len(pb) {
			vb, _ = strconv.Atoi(strings.SplitN(pb[i], "-", 2)[0])
		}
		if va != vb {
			if va < vb {
				return -1
			}
			return 1
		}
	}
	return 0
}

// syncColocatedRelayOnce automatically keeps a co-located timcontrol-relay binary on the same VPS
// aligned with the newly upgraded timcontrol-agent version so relay protocol enhancements (such as
// live telemetry forwarding) work seamlessly after a 1-click batch upgrade without manual SSH.
func (a *Agent) syncColocatedRelayOnce(ctx context.Context) {
	select {
	case <-ctx.Done():
		return
	case <-time.After(4 * time.Second):
	}

	const relayBin = "/usr/local/bin/wangcontrol-relay"
	if _, err := os.Stat(relayBin); err != nil {
		return
	}

	var loopbackHealthURL string
	for _, ep := range a.cfg.AllRelays() {
		u, err := url.Parse(ep.URL)
		if err != nil {
			continue
		}
		h := strings.ToLower(u.Hostname())
		if h == "127.0.0.1" || h == "localhost" || h == "::1" {
			scheme := "http"
			if u.Scheme == "wss" || u.Scheme == "https" {
				scheme = "https"
			}
			loopbackHealthURL = scheme + "://" + u.Host + "/health"
			break
		}
	}
	if loopbackHealthURL == "" {
		return
	}

	client := &http.Client{Timeout: 3 * time.Second}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, loopbackHealthURL, nil)
	if err != nil {
		return
	}
	resp, err := client.Do(req)
	if err != nil {
		return
	}
	var health struct {
		Service string `json:"service"`
		Version string `json:"version"`
	}
	decErr := json.NewDecoder(resp.Body).Decode(&health)
	_ = resp.Body.Close()
	if decErr != nil || (health.Service != "wangcontrol-relay" && health.Service != "timcontrol-relay") || health.Version == "" {
		return
	}
	if compareSemverLoose(health.Version, config.Version) >= 0 {
		return
	}

	log.Printf("[agent] co-located wangcontrol-relay is v%s (< v%s); auto-upgrading relay binary...", health.Version, config.Version)
	res, err := updater.UpgradeExecutableAt("relay", relayBin, health.Version, a.cfg.GitHubRepo, a.cfg.GitHubToken, false)
	if err != nil {
		log.Printf("[agent] co-located relay auto-upgrade skipped: %v", err)
		return
	}
	if res != nil && res.Updated {
		log.Printf("[agent] co-located wangcontrol-relay upgraded to v%s; restarting wangcontrol-relay service...", res.LatestVersion)
		if err := updater.RestartServiceNow("relay"); err != nil {
			log.Printf("[agent] failed to restart wangcontrol-relay: %v", err)
		}
	}
}

func (a *Agent) connectRelayOnce(ctx context.Context, ep config.RelayEndpoint) (bool, error) {
	wsURL, err := buildWSURL(ep.URL, "/ws/agent", "")
	if err != nil {
		return false, err
	}
	dialer := websocket.Dialer{HandshakeTimeout: 10 * time.Second}
	ws, _, err := dialer.DialContext(ctx, wsURL, nil)
	if err != nil {
		return false, err
	}
	defer ws.Close()

	reg := protocol.RelayEnvelope{
		Type:        "register",
		RelaySecret: ep.Secret,
		Device:      a.deviceInfo(),
	}
	if err := ws.WriteJSON(reg); err != nil {
		return false, err
	}

	var resp protocol.RelayEnvelope
	_ = ws.SetReadDeadline(time.Now().Add(15 * time.Second))
	if err := ws.ReadJSON(&resp); err != nil {
		return false, err
	}
	if resp.Type != "registered" {
		return false, fmt.Errorf("relay rejected registration: %s", resp.Error)
	}
	_ = ws.SetReadDeadline(time.Now().Add(agentRelayReadTimeout))
	ws.SetPongHandler(func(string) error {
		_ = ws.SetReadDeadline(time.Now().Add(agentRelayReadTimeout))
		return nil
	})
	ws.SetPingHandler(func(appData string) error {
		_ = ws.SetReadDeadline(time.Now().Add(agentRelayReadTimeout))
		return ws.WriteControl(websocket.PongMessage, []byte(appData), time.Now().Add(5*time.Second))
	})
	log.Printf("[agent] registered with VPS Relay (%s)", ep.URL)
	a.setRelayConnected(ep.URL, true)
	defer a.setRelayConnected(ep.URL, false)

	var wsWriteMu sync.Mutex
	writeRelayJSON := func(v any) error {
		wsWriteMu.Lock()
		defer wsWriteMu.Unlock()
		_ = ws.SetWriteDeadline(time.Now().Add(agentRelayWriteTimeout))
		return ws.WriteJSON(v)
	}
	writeRelayPing := func() error {
		wsWriteMu.Lock()
		defer wsWriteMu.Unlock()
		_ = ws.SetWriteDeadline(time.Now().Add(agentRelayWriteTimeout))
		return ws.WriteMessage(websocket.PingMessage, nil)
	}

	hbDone := make(chan struct{})
	defer close(hbDone)
	announceCh := a.registerAnnounceCh()
	defer a.unregisterAnnounceCh(announceCh)
	go func() {
		pingTicker := time.NewTicker(agentRelayPingInterval)
		hbTicker := time.NewTicker(agentRelayHeartbeatInterval)
		defer pingTicker.Stop()
		defer hbTicker.Stop()
		for {
			select {
			case <-ctx.Done():
				_ = ws.Close()
				return
			case <-hbDone:
				return
			case <-pingTicker.C:
				if err := writeRelayPing(); err != nil {
					_ = ws.Close()
					return
				}
			case <-announceCh:
				if err := writeRelayJSON(protocol.RelayEnvelope{
					Type:   "heartbeat",
					Device: a.deviceInfo(),
				}); err != nil {
					_ = ws.Close()
					return
				}
			case <-hbTicker.C:
				if err := writeRelayJSON(protocol.RelayEnvelope{
					Type:   "heartbeat",
					Device: a.deviceInfo(),
				}); err != nil {
					_ = ws.Close()
					return
				}
			}
		}
	}()

	for {
		_ = ws.SetReadDeadline(time.Now().Add(agentRelayReadTimeout))
		var cmd protocol.RelayEnvelope
		if err := ws.ReadJSON(&cmd); err != nil {
			return true, err
		}
		switch cmd.Type {
		case "open_tunnel":
			if cmd.SessionID != "" {
				go a.openRelayedTunnel(ctx, ep, cmd.SessionID)
			}
		case "p2p_offer":
			if cmd.SessionID != "" && cmd.SDP != "" {
				go func(sid, offer string) {
					ansSDP, err := a.acceptWebRTCOffer(offer)
					env := protocol.RelayEnvelope{
						Type:      "p2p_answer",
						SessionID: sid,
						SDP:       ansSDP,
					}
					if err != nil {
						env.Error = err.Error()
					}
					_ = writeRelayJSON(env)
				}(cmd.SessionID, cmd.SDP)
			}
		}
	}
}

func (a *Agent) openRelayedTunnel(ctx context.Context, ep config.RelayEndpoint, sid string) {
	tunnelURL, err := buildWSURL(ep.URL, "/ws/tunnel", "sid="+url.QueryEscape(sid)+"&role=agent")
	if err != nil {
		log.Printf("[agent] invalid tunnel URL: %v", err)
		return
	}
	dialer := websocket.Dialer{HandshakeTimeout: 12 * time.Second}
	ws, _, err := dialer.DialContext(ctx, tunnelURL, nil)
	if err != nil {
		log.Printf("[agent] failed to dial tunnel %s via %s: %v", sid[:8], ep.URL, err)
		return
	}
	log.Printf("[agent] joined VPS Relay tunnel sid=%s via %s", sid[:8], ep.URL)
	h := session.NewHandler(session.NewWSTransport(ws), a.cfg, a.backend, "Relay")
	a.runSessionHandler(h)
}
