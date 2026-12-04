package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"runtime"
	"strings"
	"time"

	"github.com/gorilla/websocket"
	"github.com/timcontrol/timcontrol/internal/session"
	"github.com/timcontrol/timcontrol/pkg/config"
	"github.com/timcontrol/timcontrol/pkg/protocol"
	"github.com/timcontrol/timcontrol/pkg/sysinfo"
)

var directUpgrader = websocket.Upgrader{
	ReadBufferSize:  64 * 1024,
	WriteBufferSize: 64 * 1024,
	CheckOrigin:     func(r *http.Request) bool { return true },
}

// Agent coordinates:
//  1. Direct LAN WebSocket server (ultra-low latency when Mac is at home)
//  2. LAN UDP discovery beacon (instant auto-discovery on home network)
//  3. Persistent reverse connection to overseas VPS Relay (reliable access when traveling)
type Agent struct {
	cfg     *config.AgentConfig
	backend session.DesktopBackend
}

func NewAgent(cfg *config.AgentConfig, backend session.DesktopBackend) *Agent {
	return &Agent{cfg: cfg, backend: backend}
}

func (a *Agent) deviceInfo() *protocol.DeviceInfo {
	priv, label := sysinfo.PrivilegeStatus()
	return &protocol.DeviceInfo{
		ID:             a.cfg.DeviceID,
		Name:           a.cfg.DeviceName,
		Group:          a.cfg.Group,
		OS:             runtime.GOOS,
		Arch:           runtime.GOARCH,
		Version:        config.Version,
		LANIPs:         sysinfo.LocalIPv4s(),
		LANPort:        a.cfg.LANPort,
		Privileged:     priv,
		PrivilegeLabel: label,
		Displays:       a.backend.Displays(),
		Online:         true,
		LastSeen:       time.Now().Unix(),
	}
}

func (a *Agent) Run(ctx context.Context) error {
	priv, label := sysinfo.PrivilegeStatus()
	log.Printf("TimControl Agent v%s starting", config.Version)
	log.Printf("  Device:     %s (ID: %s, Group: %s)", a.cfg.DeviceName, a.cfg.DeviceID, a.cfg.Group)
	log.Printf("  Privilege:  %s (privileged=%v)", label, priv)
	log.Printf("  LAN IPs:    %v (port %d)", sysinfo.LocalIPv4s(), a.cfg.LANPort)
	if a.cfg.RelayURL != "" {
		log.Printf("  VPS Relay:  %s", a.cfg.RelayURL)
	} else {
		log.Printf("  VPS Relay:  (not configured - LAN direct only)")
	}

	if a.cfg.EnableLAN {
		go a.serveDirectLAN(ctx)
	}
	if a.cfg.EnableBeacon {
		go a.serveLANBeacon(ctx)
	}
	if a.cfg.RelayURL != "" {
		go a.relayLoop(ctx)
	}

	<-ctx.Done()
	return nil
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
		log.Printf("[agent] direct LAN connection from %s", r.RemoteAddr)
		h := session.NewHandler(ws, a.cfg.AccessSecret, a.cfg.DeviceID, a.backend, "LAN")
		go h.Run()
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
		if strings.TrimSpace(string(buf[:n])) == "TIMCONTROL_DISCOVER" {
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

func (a *Agent) relayLoop(ctx context.Context) {
	backoff := 1 * time.Second
	for {
		select {
		case <-ctx.Done():
			return
		default:
		}

		err := a.connectRelayOnce(ctx)
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			log.Printf("[agent] relay disconnected (%v); reconnecting in %s", err, backoff)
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

func (a *Agent) connectRelayOnce(ctx context.Context) error {
	wsURL, err := buildWSURL(a.cfg.RelayURL, "/ws/agent", "")
	if err != nil {
		return err
	}
	dialer := websocket.Dialer{HandshakeTimeout: 10 * time.Second}
	ws, _, err := dialer.DialContext(ctx, wsURL, nil)
	if err != nil {
		return err
	}
	defer ws.Close()

	reg := protocol.RelayEnvelope{
		Type:        "register",
		RelaySecret: a.cfg.RelaySecret,
		Device:      a.deviceInfo(),
	}
	if err := ws.WriteJSON(reg); err != nil {
		return err
	}

	var resp protocol.RelayEnvelope
	_ = ws.SetReadDeadline(time.Now().Add(15 * time.Second))
	if err := ws.ReadJSON(&resp); err != nil {
		return err
	}
	if resp.Type != "registered" {
		return fmt.Errorf("relay rejected registration: %s", resp.Error)
	}
	_ = ws.SetReadDeadline(time.Time{})
	log.Printf("[agent] registered with VPS Relay (%s)", a.cfg.RelayURL)

	hbDone := make(chan struct{})
	defer close(hbDone)
	go func() {
		ticker := time.NewTicker(20 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				_ = ws.Close()
				return
			case <-hbDone:
				return
			case <-ticker.C:
				_ = ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
				if err := ws.WriteJSON(protocol.RelayEnvelope{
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
		var cmd protocol.RelayEnvelope
		if err := ws.ReadJSON(&cmd); err != nil {
			return err
		}
		if cmd.Type == "open_tunnel" && cmd.SessionID != "" {
			go a.openRelayedTunnel(ctx, cmd.SessionID)
		}
	}
}

func (a *Agent) openRelayedTunnel(ctx context.Context, sid string) {
	tunnelURL, err := buildWSURL(a.cfg.RelayURL, "/ws/tunnel", "sid="+url.QueryEscape(sid)+"&role=agent")
	if err != nil {
		log.Printf("[agent] invalid tunnel URL: %v", err)
		return
	}
	dialer := websocket.Dialer{HandshakeTimeout: 12 * time.Second}
	ws, _, err := dialer.DialContext(ctx, tunnelURL, nil)
	if err != nil {
		log.Printf("[agent] failed to dial tunnel %s: %v", sid[:8], err)
		return
	}
	log.Printf("[agent] joined VPS Relay tunnel sid=%s", sid[:8])
	h := session.NewHandler(ws, a.cfg.AccessSecret, a.cfg.DeviceID, a.backend, "Relay")
	h.Run()
}
