package session

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"log"
	"runtime"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"github.com/timcontrol/timcontrol/internal/terminal"
	"github.com/timcontrol/timcontrol/pkg/config"
	"github.com/timcontrol/timcontrol/pkg/crypto"
	"github.com/timcontrol/timcontrol/pkg/protocol"
	"github.com/timcontrol/timcontrol/pkg/sysinfo"
	"github.com/timcontrol/timcontrol/pkg/updater"
)

// Handler manages a single authenticated, end-to-end encrypted control session
// over either a Direct LAN WebSocket or a VPS Relay Tunnel WebSocket.
type Handler struct {
	ws           *websocket.Conn
	accessSecret string
	deviceID     string
	githubRepo   string
	githubToken  string
	backend      DesktopBackend
	transportTag string // "LAN" or "Relay"

	cipher  *crypto.SessionCipher
	writeMu sync.Mutex
	closed  atomic.Bool
	done    chan struct{}

	cfgMu       sync.RWMutex
	streamCfg   protocol.SessionConfig
	forceKey    atomic.Bool
	lastAckSeq  atomic.Uint32
	lastSentSeq atomic.Uint32
	lastSentAt  atomic.Int64

	termMu    sync.Mutex
	terminals map[string]terminal.Session

	files *fileManager

	clipMu       sync.Mutex
	lastClipText string
}

func NewHandler(ws *websocket.Conn, cfg *config.AgentConfig, backend DesktopBackend, transportTag string) *Handler {
	return &Handler{
		ws:           ws,
		accessSecret: cfg.AccessSecret,
		deviceID:     cfg.DeviceID,
		githubRepo:   cfg.GitHubRepo,
		githubToken:  cfg.GitHubToken,
		backend:      backend,
		transportTag: transportTag,
		done:         make(chan struct{}),
		streamCfg: protocol.SessionConfig{
			DisplayIndex: 0,
			Quality:      65,
			MaxFPS:       30,
			Scale:        1.0,
		},
		terminals: make(map[string]terminal.Session),
		files:     newFileManager(),
	}
}

func (h *Handler) Run() {
	defer h.cleanup()
	h.ws.SetReadLimit(32 * 1024 * 1024)

	// Step 1: Mutual-Auth ECDH P-256 + AES-256-GCM E2EE Handshake
	_ = h.ws.SetReadDeadline(time.Now().Add(15 * time.Second))
	var initMsg protocol.AuthInit
	if err := h.ws.ReadJSON(&initMsg); err != nil {
		log.Printf("[session:%s] handshake read error: %v", h.transportTag, err)
		return
	}
	resp, sc, err := crypto.AgentHandshake(h.accessSecret, &initMsg)
	if err != nil {
		log.Printf("[session:%s] AUTH REJECTED: %v", h.transportTag, err)
		_ = h.ws.WriteJSON(protocol.AuthResp{Type: "auth_err", Error: err.Error()})
		return
	}
	if err := h.ws.WriteJSON(resp); err != nil {
		log.Printf("[session:%s] handshake write error: %v", h.transportTag, err)
		return
	}
	h.cipher = sc
	_ = h.ws.SetReadDeadline(time.Time{}) // clear deadline after handshake
	log.Printf("[session:%s] E2EE session established!", h.transportTag)

	// Step 2: Send host info & monitor metadata
	h.sendHostInfo()
	h.backend.ResetDiffer()
	h.forceKey.Store(true)

	// Step 3: Launch screen capture loop + clipboard sync watcher
	go h.screenLoop()
	go h.clipboardLoop()

	// Step 4: Main encrypted message read loop
	for {
		mt, raw, err := h.ws.ReadMessage()
		if err != nil {
			return
		}
		if mt != websocket.BinaryMessage {
			continue
		}
		pt, err := h.cipher.Decrypt(raw)
		if err != nil {
			log.Printf("[session:%s] decrypt error (closing): %v", h.transportTag, err)
			return
		}
		if len(pt) == 0 {
			continue
		}
		h.dispatch(pt[0], pt[1:])
	}
}

func (h *Handler) cleanup() {
	if h.closed.Swap(true) {
		return
	}
	close(h.done)
	_ = h.backend.InjectInput(protocol.InputEvent{Kind: "action", Action: "release_all"}, 0)

	h.termMu.Lock()
	for id, t := range h.terminals {
		_ = t.Close()
		delete(h.terminals, id)
	}
	h.termMu.Unlock()

	h.files.closeAll()
	_ = h.ws.Close()
	log.Printf("[session:%s] session closed", h.transportTag)
}

func (h *Handler) sendEncryptedRaw(payload []byte) error {
	if h.closed.Load() {
		return websocket.ErrCloseSent
	}
	ct := h.cipher.Encrypt(payload)
	h.writeMu.Lock()
	defer h.writeMu.Unlock()
	_ = h.ws.SetWriteDeadline(time.Now().Add(15 * time.Second))
	return h.ws.WriteMessage(websocket.BinaryMessage, ct)
}

func (h *Handler) sendJSON(msgType byte, v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	buf := make([]byte, 1+len(data))
	buf[0] = msgType
	copy(buf[1:], data)
	return h.sendEncryptedRaw(buf)
}

func (h *Handler) sendHostInfo() {
	priv, label := sysinfo.PrivilegeStatus()
	info := protocol.HostInfo{
		DeviceID:       h.deviceID,
		Hostname:       sysinfo.Hostname(),
		OS:             runtime.GOOS,
		Arch:           runtime.GOARCH,
		Privileged:     priv,
		PrivilegeLabel: label,
		Displays:       h.backend.Displays(),
		AgentVersion:   config.Version,
		DesktopStatus:  h.backend.DesktopStatus(),
	}
	_ = h.sendJSON(protocol.MsgHostInfo, info)
}

func (h *Handler) screenLoop() {
	lastDisplaysCount := -1
	lastDeskStatus := ""

	for {
		select {
		case <-h.done:
			return
		default:
		}

		h.cfgMu.RLock()
		cfg := h.streamCfg
		h.cfgMu.RUnlock()

		if cfg.PauseVideo {
			select {
			case <-h.done:
				return
			case <-time.After(150 * time.Millisecond):
				continue
			}
		}

		fps := cfg.MaxFPS
		if fps <= 0 {
			fps = 24
		}
		if fps > 60 {
			fps = 60
		}
		interval := time.Second / time.Duration(fps)

		// Backpressure: allow at most 2 unacknowledged frames in flight so slow links never lag behind.
		sent := h.lastSentSeq.Load()
		acked := h.lastAckSeq.Load()
		if sent > acked+2 {
			// Watchdog: if no ack for 1.5s, allow probing again so we never deadlock.
			if time.Since(time.UnixMilli(h.lastSentAt.Load())) < 1500*time.Millisecond {
				select {
				case <-h.done:
					return
				case <-time.After(15 * time.Millisecond):
					continue
				}
			}
		}

		t0 := time.Now()
		force := h.forceKey.Swap(false)
		pkt, err := h.backend.CaptureFrame(cfg.DisplayIndex, cfg.Quality, cfg.Scale, force)
		if err == nil && pkt != nil {
			encoded := protocol.EncodeFrame(pkt)
			if err := h.sendEncryptedRaw(encoded); err != nil {
				return
			}
			h.lastSentSeq.Store(pkt.Seq)
			h.lastSentAt.Store(time.Now().UnixMilli())
		}

		// Notify client if desktop switched (e.g., Default -> Winlogon UAC) or monitor count changed.
		curDisps := h.backend.Displays()
		curStatus := h.backend.DesktopStatus()
		if len(curDisps) != lastDisplaysCount || curStatus != lastDeskStatus {
			lastDisplaysCount = len(curDisps)
			lastDeskStatus = curStatus
			h.sendHostInfo()
		}

		elapsed := time.Since(t0)
		sleepDur := interval - elapsed
		if sleepDur < 5*time.Millisecond {
			sleepDur = 5 * time.Millisecond
		}
		select {
		case <-h.done:
			return
		case <-time.After(sleepDur):
		}
	}
}

func (h *Handler) clipboardLoop() {
	if initial, err := h.backend.ReadClipboard(); err == nil {
		h.clipMu.Lock()
		h.lastClipText = initial
		h.clipMu.Unlock()
	}
	ticker := time.NewTicker(900 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-h.done:
			return
		case <-ticker.C:
			text, err := h.backend.ReadClipboard()
			if err != nil || text == "" {
				continue
			}
			h.clipMu.Lock()
			changed := text != h.lastClipText
			if changed {
				h.lastClipText = text
			}
			h.clipMu.Unlock()
			if changed && len(text) <= 256*1024 {
				_ = h.sendJSON(protocol.MsgClipboard, protocol.ClipboardMsg{Text: text})
			}
		}
	}
}

func (h *Handler) dispatch(msgType byte, payload []byte) {
	switch msgType {
	case protocol.MsgFrameAck:
		if len(payload) >= 4 {
			seq := binary.BigEndian.Uint32(payload[:4])
			h.lastAckSeq.Store(seq)
		}

	case protocol.MsgInput:
		var ev protocol.InputEvent
		if json.Unmarshal(payload, &ev) == nil {
			h.cfgMu.RLock()
			dispIdx := h.streamCfg.DisplayIndex
			h.cfgMu.RUnlock()
			_ = h.backend.InjectInput(ev, dispIdx)
		}

	case protocol.MsgSessionConfig:
		var cfg protocol.SessionConfig
		if json.Unmarshal(payload, &cfg) == nil {
			h.cfgMu.Lock()
			if cfg.Quality > 0 {
				h.streamCfg.Quality = cfg.Quality
			}
			if cfg.MaxFPS > 0 {
				h.streamCfg.MaxFPS = cfg.MaxFPS
			}
			if cfg.Scale > 0 {
				h.streamCfg.Scale = cfg.Scale
			}
			if cfg.DisplayIndex != h.streamCfg.DisplayIndex {
				h.streamCfg.DisplayIndex = cfg.DisplayIndex
				h.backend.ResetDiffer()
				h.forceKey.Store(true)
			}
			h.streamCfg.PauseVideo = cfg.PauseVideo
			h.cfgMu.Unlock()
			if cfg.RequestKeyframe {
				h.forceKey.Store(true)
			}
		}

	case protocol.MsgClipboard:
		var msg protocol.ClipboardMsg
		if json.Unmarshal(payload, &msg) == nil && msg.Text != "" {
			h.clipMu.Lock()
			h.lastClipText = msg.Text
			h.clipMu.Unlock()
			_ = h.backend.WriteClipboard(msg.Text)
		}

	case protocol.MsgTermOpen:
		var req protocol.TermOpenMsg
		if json.Unmarshal(payload, &req) == nil && req.ID != "" {
			h.openTerminal(req)
		}

	case protocol.MsgTermData:
		var msg protocol.TermDataMsg
		if json.Unmarshal(payload, &msg) == nil && msg.ID != "" {
			raw, err := base64.StdEncoding.DecodeString(msg.Data)
			if err == nil {
				h.termMu.Lock()
				t := h.terminals[msg.ID]
				h.termMu.Unlock()
				if t != nil {
					_, _ = t.Write(raw)
				}
			}
		}

	case protocol.MsgTermResize:
		var msg protocol.TermResizeMsg
		if json.Unmarshal(payload, &msg) == nil && msg.ID != "" {
			h.termMu.Lock()
			t := h.terminals[msg.ID]
			h.termMu.Unlock()
			if t != nil {
				_ = t.Resize(msg.Cols, msg.Rows)
			}
		}

	case protocol.MsgTermClose:
		var msg protocol.TermCloseMsg
		if json.Unmarshal(payload, &msg) == nil && msg.ID != "" {
			h.termMu.Lock()
			if t := h.terminals[msg.ID]; t != nil {
				_ = t.Close()
				delete(h.terminals, msg.ID)
			}
			h.termMu.Unlock()
		}

	case protocol.MsgFileReq:
		var req protocol.FileReq
		if json.Unmarshal(payload, &req) == nil {
			h.files.handle(req, func(resp protocol.FileResp) {
				_ = h.sendJSON(protocol.MsgFileResp, resp)
			})
		}

	case protocol.MsgPing:
		var p protocol.PingPongMsg
		if json.Unmarshal(payload, &p) == nil {
			_ = h.sendJSON(protocol.MsgPong, p)
		}

	case protocol.MsgControlReq:
		var req protocol.ControlReq
		if json.Unmarshal(payload, &req) == nil {
			go h.handleControlReq(req)
		}
	}
}

func (h *Handler) handleControlReq(req protocol.ControlReq) {
	switch req.Op {
	case "upgrade":
		repo := req.GitHubRepo
		if repo == "" {
			repo = h.githubRepo
		}
		token := req.GitHubToken
		if token == "" {
			token = h.githubToken
		}
		res, err := updater.SelfUpgrade("agent", repo, token, req.Force)
		if err != nil {
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: err.Error(),
			})
			return
		}
		_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
			ReqID:      req.ReqID,
			Op:         req.Op,
			OK:         true,
			Updated:    res.Updated,
			Version:    res.LatestVersion,
			Message:    res.Message,
			Restarting: res.Updated,
		})
		if res.Updated {
			log.Printf("[session:%s] remote self-upgrade complete (%s), restarting service...", h.transportTag, res.Message)
			updater.ScheduleServiceRestart("agent")
		}
	default:
		_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
			ReqID: req.ReqID,
			Op:    req.Op,
			OK:    false,
			Error: "unsupported control op: " + req.Op,
		})
	}
}

func (h *Handler) openTerminal(req protocol.TermOpenMsg) {
	t, err := terminal.Start(req.Shell, req.Cols, req.Rows)
	if err != nil {
		_ = h.sendJSON(protocol.MsgTermClose, protocol.TermCloseMsg{ID: req.ID, Reason: err.Error()})
		return
	}
	h.termMu.Lock()
	if old := h.terminals[req.ID]; old != nil {
		_ = old.Close()
	}
	h.terminals[req.ID] = t
	h.termMu.Unlock()

	go func() {
		defer func() {
			h.termMu.Lock()
			if cur := h.terminals[req.ID]; cur == t {
				delete(h.terminals, req.ID)
			}
			h.termMu.Unlock()
			_ = t.Close()
			_ = h.sendJSON(protocol.MsgTermClose, protocol.TermCloseMsg{ID: req.ID, Reason: "shell exited"})
		}()

		buf := make([]byte, 8192)
		for {
			n, err := t.Read(buf)
			if n > 0 {
				_ = h.sendJSON(protocol.MsgTermData, protocol.TermDataMsg{
					ID:   req.ID,
					Data: base64.StdEncoding.EncodeToString(buf[:n]),
				})
			}
			if err != nil {
				return
			}
		}
	}()
}
