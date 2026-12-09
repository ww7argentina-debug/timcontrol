package relay

import (
	"crypto/subtle"
	"encoding/json"
	"log"
	"net"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/wangcontrol/wangcontrol/pkg/config"
	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

var upgrader = websocket.Upgrader{
	ReadBufferSize:  64 * 1024,
	WriteBufferSize: 64 * 1024,
	CheckOrigin:     func(r *http.Request) bool { return true },
}

type agentConn struct {
	deviceID   string
	ws         *websocket.Conn
	isLoopback bool
	writeMu    sync.Mutex
}

func (a *agentConn) sendJSON(v any) error {
	a.writeMu.Lock()
	defer a.writeMu.Unlock()
	_ = a.ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return a.ws.WriteJSON(v)
}

type clientSub struct {
	ws      *websocket.Conn
	writeMu sync.Mutex
}

func (c *clientSub) sendJSON(v any) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	_ = c.ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return c.ws.WriteJSON(v)
}

type pendingTunnel struct {
	id         string
	deviceID   string
	createdAt  time.Time
	clientConn *websocket.Conn
	agentConn  *websocket.Conn
	ready      chan struct{}
	done       chan struct{}
	mu         sync.Mutex
}

// Server is the lightweight WANG Control VPS Rendezvous & Encrypted Tunnel Relay.
type Server struct {
	secret string

	mu        sync.RWMutex
	devices   map[string]*protocol.DeviceInfo
	agents    map[string]*agentConn
	clients   map[*clientSub]struct{}
	tunnels   map[string]*pendingTunnel
	p2pWait   map[string]chan protocol.RelayEnvelope
	vaultPath string
	vault     *EncryptedVault
}

func NewServer(relaySecret string) *Server {
	s := &Server{
		secret:  relaySecret,
		devices: make(map[string]*protocol.DeviceInfo),
		agents:  make(map[string]*agentConn),
		clients: make(map[*clientSub]struct{}),
		tunnels: make(map[string]*pendingTunnel),
		p2pWait: make(map[string]chan protocol.RelayEnvelope),
	}
	go s.cleanupExpiredTunnels()
	return s
}

func (s *Server) checkSecret(provided string) bool {
	if s.secret == "" {
		return true
	}
	return subtle.ConstantTimeCompare([]byte(provided), []byte(s.secret)) == 1
}

func (s *Server) extractSecret(r *http.Request) string {
	if auth := r.Header.Get("Authorization"); strings.HasPrefix(auth, "Bearer ") {
		return strings.TrimPrefix(auth, "Bearer ")
	}
	if sec := r.Header.Get("X-Relay-Secret"); sec != "" {
		return sec
	}
	return r.URL.Query().Get("secret")
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", s.handleHealth)
	mux.HandleFunc("/api/devices", s.withCORS(s.handleListDevices))
	mux.HandleFunc("/api/tunnels", s.withCORS(s.handleCreateTunnel))
	mux.HandleFunc("/api/p2p/offer", s.withCORS(s.handleP2POffer))
	mux.HandleFunc("/api/vault", s.withCORS(s.handleVault))
	mux.HandleFunc("/ws/agent", s.handleAgentWS)
	mux.HandleFunc("/ws/client", s.handleClientWS)
	mux.HandleFunc("/ws/tunnel", s.handleTunnelWS)
	return mux
}

func (s *Server) withCORS(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Relay-Secret")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next(w, r)
	}
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	s.mu.RLock()
	online := len(s.agents)
	total := len(s.devices)
	s.mu.RUnlock()

	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":             true,
		"service":        "wangcontrol-relay",
		"version":        config.Version,
		"online_devices": online,
		"total_devices":  total,
		"vault_support":  true,
	})
}

func (s *Server) snapshotDevices() []protocol.DeviceInfo {
	s.mu.RLock()
	defer s.mu.RUnlock()
	list := make([]protocol.DeviceInfo, 0, len(s.devices))
	for _, d := range s.devices {
		cp := *d
		list = append(list, cp)
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].Online != list[j].Online {
			return list[i].Online
		}
		if list[i].Group != list[j].Group {
			return list[i].Group < list[j].Group
		}
		return list[i].Name < list[j].Name
	})
	return list
}

func (s *Server) broadcastDevices() {
	list := s.snapshotDevices()
	env := protocol.RelayEnvelope{
		Type:    "device_list",
		Devices: list,
	}
	s.mu.RLock()
	subs := make([]*clientSub, 0, len(s.clients))
	for c := range s.clients {
		subs = append(subs, c)
	}
	s.mu.RUnlock()

	for _, c := range subs {
		_ = c.sendJSON(env)
	}
}

func (s *Server) handleListDevices(w http.ResponseWriter, r *http.Request) {
	if !s.checkSecret(s.extractSecret(r)) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if r.Method == http.MethodDelete {
		id := strings.TrimSpace(r.URL.Query().Get("id"))
		if id == "" {
			http.Error(w, "missing device id", http.StatusBadRequest)
			return
		}
		var removed bool
		var oldConn *agentConn
		s.mu.Lock()
		if _, ok := s.devices[id]; ok {
			delete(s.devices, id)
			removed = true
		}
		if ag, ok := s.agents[id]; ok {
			delete(s.agents, id)
			oldConn = ag
			removed = true
		}
		s.mu.Unlock()
		if oldConn != nil {
			_ = oldConn.ws.Close()
		}
		if removed {
			log.Printf("[relay] device purged by client request: %s", id)
			s.broadcastDevices()
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":      true,
			"deleted": id,
			"removed": removed,
		})
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"devices": s.snapshotDevices(),
	})
}

func (s *Server) openTunnelForDevice(deviceID string) (string, error) {
	s.mu.RLock()
	ag := s.agents[deviceID]
	s.mu.RUnlock()
	if ag == nil {
		return "", errDeviceOffline
	}

	sid := config.RandomHex(16)
	pt := &pendingTunnel{
		id:        sid,
		deviceID:  deviceID,
		createdAt: time.Now(),
		ready:     make(chan struct{}),
		done:      make(chan struct{}),
	}
	s.mu.Lock()
	s.tunnels[sid] = pt
	s.mu.Unlock()

	err := ag.sendJSON(protocol.RelayEnvelope{
		Type:      "open_tunnel",
		SessionID: sid,
	})
	if err != nil {
		s.mu.Lock()
		delete(s.tunnels, sid)
		s.mu.Unlock()
		return "", err
	}
	return sid, nil
}

type statusErr string

func (e statusErr) Error() string { return string(e) }

const errDeviceOffline = statusErr("target device is offline")

func (s *Server) handleCreateTunnel(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.checkSecret(s.extractSecret(r)) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	var req struct {
		DeviceID string `json:"device_id"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.DeviceID == "" {
		http.Error(w, "invalid device_id", http.StatusBadRequest)
		return
	}
	sid, err := s.openTunnelForDevice(req.DeviceID)
	if err != nil {
		http.Error(w, err.Error(), http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]string{
		"session_id": sid,
	})
}

// handleP2POffer exchanges a single-roundtrip WebRTC SDP Offer/Answer (with gathered STUN ICE candidates)
// between Mac Client and Agent so direct UDP P2P traversal works without using Relay media bandwidth.
func (s *Server) handleP2POffer(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.checkSecret(s.extractSecret(r)) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	var req struct {
		DeviceID string `json:"device_id"`
		SDP      string `json:"sdp"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.DeviceID == "" || req.SDP == "" {
		http.Error(w, "invalid p2p offer request", http.StatusBadRequest)
		return
	}
	s.mu.RLock()
	ag := s.agents[req.DeviceID]
	s.mu.RUnlock()
	if ag == nil {
		http.Error(w, "target device is offline", http.StatusServiceUnavailable)
		return
	}

	sid := config.RandomHex(12)
	ch := make(chan protocol.RelayEnvelope, 1)
	s.mu.Lock()
	s.p2pWait[sid] = ch
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.p2pWait, sid)
		s.mu.Unlock()
	}()

	if err := ag.sendJSON(protocol.RelayEnvelope{
		Type:      "p2p_offer",
		SessionID: sid,
		SDP:       req.SDP,
	}); err != nil {
		http.Error(w, err.Error(), http.StatusServiceUnavailable)
		return
	}

	select {
	case ans := <-ch:
		if ans.Error != "" {
			http.Error(w, ans.Error, http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{
			"session_id": sid,
			"sdp":        ans.SDP,
		})
	case <-time.After(10 * time.Second):
		http.Error(w, "agent p2p answer timeout", http.StatusGatewayTimeout)
	}
}

func remoteIP(r *http.Request) string {
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		parts := strings.Split(xff, ",")
		return strings.TrimSpace(parts[0])
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func isLoopbackIP(raw string) bool {
	ip := net.ParseIP(strings.TrimSpace(raw))
	return ip != nil && ip.IsLoopback()
}

func (s *Server) handleAgentWS(w http.ResponseWriter, r *http.Request) {
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()

	_ = ws.SetReadDeadline(time.Now().Add(15 * time.Second))
	var reg protocol.RelayEnvelope
	if err := ws.ReadJSON(&reg); err != nil || reg.Type != "register" || reg.Device == nil || reg.Device.ID == "" {
		_ = ws.WriteJSON(protocol.RelayEnvelope{Type: "error", Error: "invalid register message"})
		return
	}
	secret := reg.RelaySecret
	if secret == "" {
		secret = s.extractSecret(r)
	}
	if !s.checkSecret(secret) {
		_ = ws.WriteJSON(protocol.RelayEnvelope{Type: "error", Error: "invalid relay secret"})
		return
	}

	dev := *reg.Device
	dev.Online = true
	dev.LastSeen = time.Now().Unix()
	dev.PublicIP = remoteIP(r)

	ag := &agentConn{deviceID: dev.ID, ws: ws, isLoopback: isLoopbackIP(dev.PublicIP)}

	s.mu.Lock()
	if old := s.agents[dev.ID]; old != nil && old.ws != ws {
		// Prevent self-kick ping-pong when a co-located Relay VPS agent dials both
		// ws://127.0.0.1:17880 and its own public wss:// URL: always keep loopback.
		if old.isLoopback && !ag.isLoopback {
			s.mu.Unlock()
			_ = ag.sendJSON(protocol.RelayEnvelope{
				Type:  "error",
				Error: "duplicate_self_relay",
			})
			return
		}
		_ = old.ws.Close()
	}
	s.agents[dev.ID] = ag
	s.devices[dev.ID] = &dev
	s.mu.Unlock()

	log.Printf("[relay] agent online: %s (%s, %s/%s, lan=%v, pub=%s)", dev.Name, dev.ID, dev.OS, dev.Arch, dev.LANIPs, dev.PublicIP)
	_ = ag.sendJSON(protocol.RelayEnvelope{Type: "registered", DeviceID: dev.ID})
	s.broadcastDevices()

	defer func() {
		s.mu.Lock()
		if cur := s.agents[dev.ID]; cur == ag {
			delete(s.agents, dev.ID)
			if stored := s.devices[dev.ID]; stored != nil {
				stored.Online = false
				stored.LastSeen = time.Now().Unix()
			}
		}
		s.mu.Unlock()
		log.Printf("[relay] agent offline: %s (%s)", dev.Name, dev.ID)
		s.broadcastDevices()
	}()

	ws.SetPongHandler(func(string) error {
		_ = ws.SetReadDeadline(time.Now().Add(45 * time.Second))
		return nil
	})
	ws.SetPingHandler(func(appData string) error {
		_ = ws.SetReadDeadline(time.Now().Add(45 * time.Second))
		return ws.WriteControl(websocket.PongMessage, []byte(appData), time.Now().Add(5*time.Second))
	})

	stopPing := make(chan struct{})
	defer close(stopPing)
	go func() {
		ticker := time.NewTicker(15 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				ag.writeMu.Lock()
				_ = ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
				err := ws.WriteMessage(websocket.PingMessage, nil)
				ag.writeMu.Unlock()
				if err != nil {
					_ = ws.Close()
					return
				}
			case <-stopPing:
				return
			}
		}
	}()

	for {
		_ = ws.SetReadDeadline(time.Now().Add(45 * time.Second))
		var msg protocol.RelayEnvelope
		if err := ws.ReadJSON(&msg); err != nil {
			return
		}
		switch msg.Type {
		case "heartbeat":
			if msg.Device != nil {
				s.mu.Lock()
				if cur := s.devices[dev.ID]; cur != nil {
					updated := *msg.Device
					updated.ID = dev.ID
					updated.Online = true
					updated.LastSeen = time.Now().Unix()
					updated.PublicIP = dev.PublicIP
					s.devices[dev.ID] = &updated
				}
				s.mu.Unlock()
				s.broadcastDevices()
			}
		case "p2p_answer":
			if msg.SessionID != "" {
				s.mu.RLock()
				ch := s.p2pWait[msg.SessionID]
				s.mu.RUnlock()
				if ch != nil {
					select {
					case ch <- msg:
					default:
					}
				}
			}
		}
	}
}

func (s *Server) handleClientWS(w http.ResponseWriter, r *http.Request) {
	if !s.checkSecret(s.extractSecret(r)) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()

	sub := &clientSub{ws: ws}
	s.mu.Lock()
	s.clients[sub] = struct{}{}
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.clients, sub)
		s.mu.Unlock()
	}()

	// Push current devices immediately.
	_ = sub.sendJSON(protocol.RelayEnvelope{
		Type:    "device_list",
		Devices: s.snapshotDevices(),
	})

	ws.SetPongHandler(func(string) error {
		_ = ws.SetReadDeadline(time.Now().Add(45 * time.Second))
		return nil
	})
	ws.SetPingHandler(func(appData string) error {
		_ = ws.SetReadDeadline(time.Now().Add(45 * time.Second))
		return ws.WriteControl(websocket.PongMessage, []byte(appData), time.Now().Add(5*time.Second))
	})
	stopPing := make(chan struct{})
	defer close(stopPing)
	go func() {
		ticker := time.NewTicker(15 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				sub.writeMu.Lock()
				_ = ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
				err := ws.WriteMessage(websocket.PingMessage, nil)
				sub.writeMu.Unlock()
				if err != nil {
					_ = ws.Close()
					return
				}
			case <-stopPing:
				return
			}
		}
	}()

	for {
		_ = ws.SetReadDeadline(time.Now().Add(45 * time.Second))
		var req protocol.RelayEnvelope
		if err := ws.ReadJSON(&req); err != nil {
			return
		}
		switch req.Type {
		case "list_devices":
			_ = sub.sendJSON(protocol.RelayEnvelope{
				Type:    "device_list",
				Devices: s.snapshotDevices(),
			})
		case "open_tunnel":
			sid, err := s.openTunnelForDevice(req.DeviceID)
			if err != nil {
				_ = sub.sendJSON(protocol.RelayEnvelope{
					Type:     "tunnel_error",
					DeviceID: req.DeviceID,
					Error:    err.Error(),
				})
			} else {
				_ = sub.sendJSON(protocol.RelayEnvelope{
					Type:      "tunnel_ready",
					DeviceID:  req.DeviceID,
					SessionID: sid,
				})
			}
		case "ping":
			_ = sub.sendJSON(protocol.RelayEnvelope{Type: "pong", Timestamp: req.Timestamp})
		}
	}
}

func (s *Server) handleTunnelWS(w http.ResponseWriter, r *http.Request) {
	sid := r.URL.Query().Get("sid")
	role := r.URL.Query().Get("role")
	if sid == "" || (role != "client" && role != "agent") {
		http.Error(w, "missing sid or role", http.StatusBadRequest)
		return
	}

	s.mu.RLock()
	pt := s.tunnels[sid]
	s.mu.RUnlock()
	if pt == nil {
		http.Error(w, "unknown or expired session", http.StatusNotFound)
		return
	}

	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	ws.SetReadLimit(32 * 1024 * 1024) // 32MB max message size for large keyframes/chunks

	pt.mu.Lock()
	var isSecond bool
	if role == "client" {
		if pt.clientConn != nil {
			pt.mu.Unlock()
			_ = ws.Close()
			return
		}
		pt.clientConn = ws
		isSecond = pt.agentConn != nil
	} else {
		if pt.agentConn != nil {
			pt.mu.Unlock()
			_ = ws.Close()
			return
		}
		pt.agentConn = ws
		isSecond = pt.clientConn != nil
	}
	if isSecond {
		close(pt.ready)
	}
	pt.mu.Unlock()

	if !isSecond {
		select {
		case <-pt.ready:
		case <-time.After(15 * time.Second):
			s.mu.Lock()
			delete(s.tunnels, sid)
			s.mu.Unlock()
			_ = ws.Close()
			return
		}
	}

	// Remove from pending map once paired; only the second side bridges both directions.
	if isSecond {
		s.mu.Lock()
		delete(s.tunnels, sid)
		s.mu.Unlock()
		log.Printf("[relay] tunnel bridged: sid=%s device=%s", sid[:8], pt.deviceID)
		bridgeWebSockets(pt.clientConn, pt.agentConn)
		close(pt.done)
		log.Printf("[relay] tunnel closed: sid=%s device=%s", sid[:8], pt.deviceID)
	} else {
		// Wait cleanly until bridge completes and closes both sockets.
		<-pt.done
	}
}

func bridgeWebSockets(a, b *websocket.Conn) {
	var wg sync.WaitGroup
	wg.Add(2)
	pipe := func(dst, src *websocket.Conn) {
		defer wg.Done()
		defer dst.Close()
		defer src.Close()
		for {
			mt, data, err := src.ReadMessage()
			if err != nil {
				return
			}
			if err := dst.WriteMessage(mt, data); err != nil {
				return
			}
		}
	}
	go pipe(a, b)
	go pipe(b, a)
	wg.Wait()
}

func (s *Server) cleanupExpiredTunnels() {
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	for range ticker.C {
		now := time.Now()
		s.mu.Lock()
		for id, pt := range s.tunnels {
			if now.Sub(pt.createdAt) > 25*time.Second {
				delete(s.tunnels, id)
				pt.mu.Lock()
				if pt.clientConn != nil {
					_ = pt.clientConn.Close()
				}
				if pt.agentConn != nil {
					_ = pt.agentConn.Close()
				}
				pt.mu.Unlock()
			}
		}
		s.mu.Unlock()
	}
}
