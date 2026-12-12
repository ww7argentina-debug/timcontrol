package session

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"math"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wangcontrol/wangcontrol/internal/encoder"
	hoststats "github.com/wangcontrol/wangcontrol/internal/sysinfo"
	"github.com/wangcontrol/wangcontrol/internal/terminal"
	"github.com/wangcontrol/wangcontrol/pkg/config"
	"github.com/wangcontrol/wangcontrol/pkg/crypto"
	"github.com/wangcontrol/wangcontrol/pkg/protocol"
	"github.com/wangcontrol/wangcontrol/pkg/sysinfo"
	"github.com/wangcontrol/wangcontrol/pkg/updater"
)

// Handler manages a single authenticated, end-to-end encrypted control session
// over Direct LAN WS, Public IPv6 WS, WebRTC P2P DataChannel, or VPS Relay WS.
type Handler struct {
	transport    Transport
	cfg          *config.AgentConfig
	deviceID     string
	githubRepo   string
	githubToken  string
	backend      DesktopBackend
	transportTag string // "LAN", "IPv6", "P2P", or "Relay"

	cipher  *crypto.SessionCipher
	sendMu  sync.Mutex
	closed  atomic.Bool
	done    chan struct{}

	// Optional dedicated secondary TCP priority control lane (eliminates video/file TCP HoL blocking
	// for mouse/keyboard input, Ping/Pong, Terminal I/O, FrameAck, and control responses).
	ctrlMu        sync.RWMutex
	ctrlSendMu    sync.Mutex
	ctrlTransport Transport
	ctrlCipher    *crypto.SessionCipher
	ctrlToken     string
	ctrlTokenSent atomic.Bool

	abrMu sync.Mutex
	abr   *abrController

	cfgMu        sync.RWMutex
	streamCfg    protocol.SessionConfig
	cfgChangedCh chan struct{}
	audioCfgCh   chan struct{}
	audioSeq     atomic.Uint32
	forceKey     atomic.Bool
	lastAckSeq  atomic.Uint32
	lastSentSeq atomic.Uint32
	lastSentAt  atomic.Int64
	sentAtRing  [256]atomic.Int64
	ackRTTMs    atomic.Int64
	minAckRTTMs atomic.Int64
	minAckRTTAt atomic.Int64

	h264Mu           sync.Mutex
	h264Enc          *encoder.H264Stream
	h264Seq          atomic.Uint32
	h264SessionID    string
	workerH264Active atomic.Bool

	termMu    sync.Mutex
	terminals map[string]terminal.Session

	files   *fileManager
	tunnels *tunnelManager

	clipMu       sync.Mutex
	lastClipHash string

	// Non-blocking coalesced input pipeline so mouse moves never stall FrameAck/Ping or pile up lag
	inputMu     sync.Mutex
	pendingMove *queuedInput
	inputQueue  chan queuedInput
	inputWake   chan struct{}

	takenOver atomic.Bool
}

var (
	activeDesktopMu      sync.Mutex
	activeDesktopSession *Handler
	nextH264SessionSeq   atomic.Uint64

	ctrlAttachMu       sync.Mutex
	ctrlAttachRegistry = make(map[string]*Handler)
)

func registerCtrlAttach(token string, h *Handler) {
	if token == "" || h == nil {
		return
	}
	ctrlAttachMu.Lock()
	ctrlAttachRegistry[token] = h
	ctrlAttachMu.Unlock()
}

func popCtrlAttach(token string) *Handler {
	if token == "" {
		return nil
	}
	ctrlAttachMu.Lock()
	h := ctrlAttachRegistry[token]
	delete(ctrlAttachRegistry, token)
	ctrlAttachMu.Unlock()
	return h
}

func unregisterCtrlAttach(token string, h *Handler) {
	if token == "" {
		return
	}
	ctrlAttachMu.Lock()
	if cur := ctrlAttachRegistry[token]; cur == h {
		delete(ctrlAttachRegistry, token)
	}
	ctrlAttachMu.Unlock()
}

// isHeadlessHost reports whether the host has no interactive graphical desktop
// (e.g. 1C1G headless Linux VPS). Headless hosts allow parallel terminal/monitor
// sessions from multiple controllers without displacing each other, while desktop
// hosts enforce single-controller exclusivity so two machines never fight over
// mouse, keyboard, and clipboard.
func (h *Handler) isHeadlessHost() bool {
	if h.backend == nil {
		return true
	}
	status := strings.ToLower(strings.TrimSpace(h.backend.DesktopStatus()))
	if strings.HasPrefix(status, "headless") {
		return true
	}
	disps := h.backend.Displays()
	if runtime.GOOS == "linux" && len(disps) == 1 && strings.EqualFold(strings.TrimSpace(disps[0].Name), "headless") {
		return true
	}
	return false
}

// claimDesktopExclusivity atomically registers h as the sole active desktop
// controller and returns any previously active session so the caller can
// gracefully notify and close it outside the lock.
func (h *Handler) claimDesktopExclusivity() *Handler {
	if h.isHeadlessHost() {
		return nil
	}
	activeDesktopMu.Lock()
	defer activeDesktopMu.Unlock()
	prev := activeDesktopSession
	if prev == h {
		return nil
	}
	activeDesktopSession = h
	return prev
}

func (h *Handler) releaseDesktopExclusivity() {
	activeDesktopMu.Lock()
	if activeDesktopSession == h {
		activeDesktopSession = nil
	}
	activeDesktopMu.Unlock()
}

// TakeOver notifies a previously active desktop controller that another
// controller has assumed control, then cleanly shuts down the old session.
func (h *Handler) TakeOver(reason string) {
	if h.closed.Load() || !h.takenOver.CompareAndSwap(false, true) {
		return
	}
	if reason == "" {
		reason = "此主机已由另一台控制端接管"
	}
	_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
		ReqID:   "takeover",
		Op:      "session_taken_over",
		OK:      true,
		Message: reason,
	})
	// Brief grace so the encrypted takeover frame flushes before closing transport
	time.Sleep(80 * time.Millisecond)
	h.cleanup()
}

type queuedInput struct {
	ev      protocol.InputEvent
	dispIdx int
}

func NewHandler(transport Transport, cfg *config.AgentConfig, backend DesktopBackend, transportTag string) *Handler {
	return &Handler{
		transport:    transport,
		cfg:          cfg,
		deviceID:     cfg.DeviceID,
		githubRepo:   cfg.GitHubRepo,
		githubToken:  cfg.GitHubToken,
		backend:      backend,
		transportTag: transportTag,
		done:         make(chan struct{}),
		cfgChangedCh: make(chan struct{}, 1),
		audioCfgCh:   make(chan struct{}, 1),
		streamCfg: protocol.SessionConfig{
			DisplayIndex: 0,
			Quality:      65,
			MaxFPS:       30,
			Scale:        1.0,
		},
		terminals:     make(map[string]terminal.Session),
		files:         newFileManager(),
		tunnels:       newTunnelManager(),
		inputQueue:    make(chan queuedInput, 128),
		inputWake:     make(chan struct{}, 1),
		h264SessionID: "s" + strconv.FormatUint(nextH264SessionSeq.Add(1), 10),
	}
}

func (h *Handler) Run() {
	defer h.cleanup()

	// Step 1: Mutual-Auth ECDH P-256 + AES-256-GCM E2EE Handshake
	// (or secondary Priority Control Lane attach via single-use token issued inside primary E2EE session).
	_, rawInit, err := h.transport.ReadMessage(15 * time.Second)
	if err != nil {
		log.Printf("[session:%s] handshake read error: %v", h.transportTag, err)
		return
	}
	var peek struct {
		Type  string `json:"type"`
		Token string `json:"token"`
	}
	if json.Unmarshal(rawInit, &peek) == nil && peek.Type == "ctrl_attach" {
		parent := popCtrlAttach(strings.TrimSpace(peek.Token))
		if parent == nil || parent.closed.Load() {
			errBytes, _ := json.Marshal(map[string]any{"type": "ctrl_attached", "ok": false, "error": "invalid or expired ctrl token"})
			_ = h.transport.WriteText(errBytes)
			return
		}
		parent.serveCtrlTransport(h.transport)
		// Transport ownership transferred to parent; avoid closing twice in defer h.cleanup().
		h.transport = nil
		return
	}
	var initMsg protocol.AuthInit
	if err := json.Unmarshal(rawInit, &initMsg); err != nil {
		log.Printf("[session:%s] handshake JSON error: %v", h.transportTag, err)
		return
	}
	resp, sc, err := crypto.AgentHandshake(h.cfg.GetAccessSecret(), &initMsg)
	if err != nil {
		log.Printf("[session:%s] AUTH REJECTED: %v", h.transportTag, err)
		errBytes, _ := json.Marshal(protocol.AuthResp{Type: "auth_err", Error: err.Error()})
		_ = h.transport.WriteText(errBytes)
		return
	}
	respBytes, _ := json.Marshal(resp)
	if err := h.transport.WriteText(respBytes); err != nil {
		log.Printf("[session:%s] handshake write error: %v", h.transportTag, err)
		return
	}
	h.cipher = sc
	h.ctrlToken = config.RandomHex(24)
	registerCtrlAttach(h.ctrlToken, h)
	if h.transportTag == "LAN" {
		// Cap LAN media socket SO_SNDBUF to 256 KB (~80ms at 25Mbps, full Gigabit capable)
		// so Windows TCP auto-tuning never buffers 2-4 MB of stale frames during a Wi-Fi stall.
		if wsTr, ok := h.transport.(*WSTransport); ok {
			wsTr.SetLowLatencySendBuffer(256 * 1024)
		}
	}
	log.Printf("[session:%s] E2EE session established!", h.transportTag)

	// Step 1.5: For desktop hosts, gracefully take over from any previous active controller
	// (only AFTER E2EE authentication succeeds, so invalid secrets can never displace a live session).
	if prev := h.claimDesktopExclusivity(); prev != nil {
		log.Printf("[session:%s] taking over desktop control from previous session (%s)", h.transportTag, prev.transportTag)
		prev.TakeOver("此主机已由另一台控制端接管")
	}

	// Step 2: Send host info & monitor metadata
	h.sendHostInfo()
	h.backend.ResetDiffer()
	h.forceKey.Store(true)

	// Step 3: Launch screen capture loop + audio loop + non-blocking input worker + clipboard sync watcher
	go h.screenLoop()
	go h.audioLoop()
	go h.inputLoop()
	go h.clipboardLoop()

	// Step 4: Main encrypted message read loop
	for {
		isBin, raw, err := h.transport.ReadMessage(0)
		if err != nil {
			return
		}
		if !isBin {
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
	h.releaseDesktopExclusivity()
	unregisterCtrlAttach(h.ctrlToken, h)
	if h.closed.Swap(true) {
		return
	}
	close(h.done)
	h.closeH264()
	if h.backend != nil && h.cipher != nil {
		_ = h.backend.InjectInput(protocol.InputEvent{Kind: "action", Action: "release_all"}, 0)
	}

	h.ctrlMu.Lock()
	ctrlTr := h.ctrlTransport
	h.ctrlTransport = nil
	h.ctrlCipher = nil
	h.ctrlMu.Unlock()
	if ctrlTr != nil {
		_ = ctrlTr.Close()
	}

	h.termMu.Lock()
	for id, t := range h.terminals {
		_ = t.Close()
		delete(h.terminals, id)
	}
	h.termMu.Unlock()

	if h.files != nil {
		h.files.closeAll()
	}
	if h.tunnels != nil {
		h.tunnels.closeAll()
	}
	if h.transport != nil {
		_ = h.transport.Close()
		log.Printf("[session:%s] session closed", h.transportTag)
	}
}

// serveCtrlTransport attaches an independent E2EE priority TCP lane for low-latency control/input/ping/terminal.
// If this secondary lane ever disconnects, the parent session continues seamlessly over the primary lane!
func (h *Handler) serveCtrlTransport(tr Transport) {
	defer tr.Close()
	ctrlCipher, err := h.cipher.DeriveSubCipher("ctrl")
	if err != nil {
		errBytes, _ := json.Marshal(map[string]any{"type": "ctrl_attached", "ok": false, "error": err.Error()})
		_ = tr.WriteText(errBytes)
		return
	}
	okBytes, _ := json.Marshal(map[string]any{"type": "ctrl_attached", "ok": true})
	if err := tr.WriteText(okBytes); err != nil {
		return
	}
	if wsTr, ok := tr.(*WSTransport); ok {
		wsTr.SetPriorityDSCP()
	}

	h.ctrlMu.Lock()
	if h.closed.Load() {
		h.ctrlMu.Unlock()
		return
	}
	oldTr := h.ctrlTransport
	h.ctrlTransport = tr
	h.ctrlCipher = ctrlCipher
	h.ctrlMu.Unlock()
	if oldTr != nil {
		_ = oldTr.Close()
	}

	log.Printf("[session:%s] priority control TCP lane attached (dual-channel active)", h.transportTag)
	defer func() {
		h.ctrlMu.Lock()
		if h.ctrlTransport == tr {
			h.ctrlTransport = nil
			h.ctrlCipher = nil
		}
		h.ctrlMu.Unlock()
		log.Printf("[session:%s] priority control TCP lane detached (seamless fallback to primary)", h.transportTag)
	}()

	for {
		isBin, raw, err := tr.ReadMessage(0)
		if err != nil {
			return
		}
		if !isBin {
			continue
		}
		pt, err := ctrlCipher.Decrypt(raw)
		if err != nil {
			log.Printf("[session:%s] ctrl lane decrypt error: %v", h.transportTag, err)
			return
		}
		if len(pt) == 0 {
			continue
		}
		h.dispatch(pt[0], pt[1:])
	}
}

func (h *Handler) closeH264() {
	h.h264Mu.Lock()
	if h.h264Enc != nil {
		_ = h.h264Enc.Close()
		h.h264Enc = nil
	}
	h.h264Mu.Unlock()
	if h.workerH264Active.Swap(false) {
		if h264BE, ok := h.backend.(H264EncoderBackend); ok {
			h264BE.StopH264(h.h264SessionID)
		}
	}
}

func (h *Handler) sendEncryptedRaw(payload []byte) error {
	if h.closed.Load() {
		return errors.New("session closed")
	}
	// Atomically pair sequence-number assignment (Encrypt) with wire transmission (WriteBinary)
	// so concurrent goroutines (screenLoop, file ACKs, Pong, clipboard, terminal) can NEVER send out-of-order seqs!
	h.sendMu.Lock()
	defer h.sendMu.Unlock()
	if h.closed.Load() {
		return errors.New("session closed")
	}
	ct := h.cipher.Encrypt(payload)
	return h.transport.WriteBinary(ct)
}

func isPriorityMsgType(msgType byte) bool {
	switch msgType {
	case protocol.MsgPong,
		protocol.MsgPing,
		protocol.MsgControlResp,
		protocol.MsgTermData,
		protocol.MsgTermClose,
		protocol.MsgClipboard,
		protocol.MsgHostInfo:
		return true
	default:
		return false
	}
}

func (h *Handler) sendPriorityRaw(payload []byte) error {
	if h.closed.Load() {
		return errors.New("session closed")
	}
	h.ctrlSendMu.Lock()
	h.ctrlMu.RLock()
	ctrlTr := h.ctrlTransport
	ctrlCipher := h.ctrlCipher
	h.ctrlMu.RUnlock()
	if ctrlTr != nil && ctrlCipher != nil {
		ct := ctrlCipher.Encrypt(payload)
		err := ctrlTr.WriteBinary(ct)
		h.ctrlSendMu.Unlock()
		if err == nil {
			return nil
		}
		// Secondary lane broke: detach cleanly and fall back immediately to primary lane!
		h.ctrlMu.Lock()
		if h.ctrlTransport == ctrlTr {
			h.ctrlTransport = nil
			h.ctrlCipher = nil
		}
		h.ctrlMu.Unlock()
		_ = ctrlTr.Close()
		return h.sendEncryptedRaw(payload)
	}
	h.ctrlSendMu.Unlock()
	return h.sendEncryptedRaw(payload)
}

func (h *Handler) sendJSON(msgType byte, v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	buf := make([]byte, 1+len(data))
	buf[0] = msgType
	copy(buf[1:], data)
	if isPriorityMsgType(msgType) {
		return h.sendPriorityRaw(buf)
	}
	return h.sendEncryptedRaw(buf)
}

func (h *Handler) notifyConfigChanged() {
	select {
	case h.cfgChangedCh <- struct{}{}:
	default:
	}
}

func (h *Handler) notifyAudioConfigChanged() {
	select {
	case h.audioCfgCh <- struct{}{}:
	default:
	}
}

func (h *Handler) audioLoop() {
	audioBE, ok := h.backend.(AudioStreamBackend)
	if !ok {
		return
	}

	for {
		if h.closed.Load() {
			return
		}
		h.cfgMu.RLock()
		enabled := h.streamCfg.AudioEnabled
		preferAAC := h.streamCfg.PreferAudioAAC
		muteRemote := h.streamCfg.MuteRemoteAudio
		h.cfgMu.RUnlock()

		if !enabled {
			select {
			case <-h.done:
				return
			case <-h.audioCfgCh:
				continue
			}
		}

		streamCtx, cancel := context.WithCancel(context.Background())
		startedAt := time.Now()
		streamDone := make(chan error, 1)

		go func() {
			streamDone <- audioBE.StreamAudio(streamCtx, h.h264SessionID, preferAAC, muteRemote, func(pkt *protocol.AudioPacket) error {
				if h.closed.Load() {
					return errors.New("session closed")
				}
				pkt.Seq = h.audioSeq.Add(1)
				pkt.TimestampMs = uint32(time.Since(startedAt).Milliseconds())
				return h.sendEncryptedRaw(protocol.EncodeAudioFrame(pkt))
			})
		}()

		restarting := false
		for !restarting {
			select {
			case <-h.done:
				cancel()
				<-streamDone
				return
			case <-h.audioCfgCh:
				h.cfgMu.RLock()
				curEnabled := h.streamCfg.AudioEnabled
				curAAC := h.streamCfg.PreferAudioAAC
				curMute := h.streamCfg.MuteRemoteAudio
				h.cfgMu.RUnlock()
				if curEnabled != enabled || curAAC != preferAAC || curMute != muteRemote {
					cancel()
					<-streamDone
					restarting = true
				}
			case err := <-streamDone:
				cancel()
				if err != nil && !h.closed.Load() {
					log.Printf("[session:%s] audio stream ended (%v); waiting before retry", h.transportTag, err)
					select {
					case <-h.done:
						return
					case <-h.audioCfgCh:
					case <-time.After(1500 * time.Millisecond):
					}
				}
				restarting = true
			}
		}
	}
}

func (h *Handler) sendHostInfo() {
	priv, label := sysinfo.PrivilegeStatus()
	h264OK, h264Name := false, ""
	hevcOK, hevcName := false, ""
	zeroCopy := false
	if vsBE, ok := h.backend.(VideoStreamBackend); ok {
		caps := vsBE.ProbeVideo()
		h264OK, h264Name = caps.H264OK, caps.H264Enc
		hevcOK, hevcName = caps.HEVCOK, caps.HEVCEnc
		zeroCopy = caps.ZeroCopy
	} else if h264BE, ok := h.backend.(H264EncoderBackend); ok {
		h264OK, h264Name = h264BE.ProbeH264()
	} else if _, rawCapOK := h.backend.(RawCapturer); rawCapOK {
		h264OK, h264Name = encoder.ProbeH264()
		hevcOK, hevcName = encoder.ProbeHEVC()
	}
	info := protocol.HostInfo{
		DeviceID:        h.deviceID,
		Hostname:        sysinfo.Hostname(),
		OS:              runtime.GOOS,
		Arch:            runtime.GOARCH,
		Privileged:      priv,
		PrivilegeLabel:  label,
		Displays:        h.backend.Displays(),
		AgentVersion:    config.Version,
		DesktopStatus:   h.backend.DesktopStatus(),
		H264Available:   h264OK,
		H264Encoder:     h264Name,
		HEVCAvailable:   hevcOK,
		HEVCEncoder:     hevcName,
		ZeroCopyCapture: zeroCopy,
	}
	if audioBE, ok := h.backend.(AudioStreamBackend); ok {
		acaps := audioBE.ProbeAudio()
		info.AudioAvailable = acaps.Available
		info.AudioBackend = acaps.Backend
		info.AudioAAC = acaps.AACOK
		info.AudioMuteRemote = acaps.MuteRemote
	}
	if dsc, ok := h.backend.(DisplayScaleController); ok {
		if scInfo, err := dsc.GetDisplayScale(0); err == nil && scInfo.Current > 0 {
			info.DisplayScale = scInfo.Current
			info.RecommendedScale = scInfo.Recommended
			info.AvailableScales = scInfo.Available
		}
	}
	if h.ctrlToken != "" && h.ctrlTokenSent.CompareAndSwap(false, true) {
		info.CtrlToken = h.ctrlToken
	}
	_ = h.sendJSON(protocol.MsgHostInfo, info)
}

func (h *Handler) adaptiveMaxInFlight() uint32 {
	ackRTT := h.ackRTTMs.Load()
	if h.transportTag == "Relay" {
		return 1
	}
	if h.transportTag == "LAN" {
		if ackRTT >= 80 {
			return 4 // Gentle LAN throttle under transient Wi-Fi jitter; never collapse!
		}
		return 8 // Smooth 60~144fps zero-stall pipelining on LAN with jitter headroom!
	}
	if ackRTT >= 110 {
		return 1
	}
	if ackRTT > 0 && ackRTT < 20 {
		return 6
	}
	if ackRTT >= 45 {
		return 2
	}
	return 4
}

// streamCongestionWindow computes BDP-aware (Little's Law: fps * baseRTT) in-flight frame ceilings
// for continuous hardware H.264/HEVC video streams.
// Unlike stop-and-wait JPEG frames, a continuous 60fps stream over a 50ms WAN Direct or 150ms Relay
// link naturally has 4~11 frames in flight across the network pipe even with zero congestion; capping
// below BDP would drop almost every GOP after the first few frames and trap the viewer at ~5-8fps!
func (h *Handler) streamCongestionWindow(fps int) (softLimit uint32, dropLimit uint32) {
	if fps <= 0 {
		fps = 60
	}
	if fps > 144 {
		fps = 144
	}
	baseRTT := h.minAckRTTMs.Load()
	if baseRTT <= 0 {
		baseRTT = h.ackRTTMs.Load()
	}
	if baseRTT <= 0 {
		switch h.transportTag {
		case "LAN":
			baseRTT = 15
		case "Relay":
			baseRTT = 150
		default:
			baseRTT = 60
		}
	}
	if baseRTT < 5 {
		baseRTT = 5
	}
	if baseRTT > 250 {
		baseRTT = 250
	}

	bdp := uint32((int64(fps)*baseRTT + 999) / 1000)
	if bdp < 2 {
		bdp = 2
	}

	softSlack := uint32(fps / 10)
	if softSlack < 6 {
		softSlack = 6
	}
	dropSlack := uint32(fps / 4)
	if h.transportTag == "Relay" {
		dropSlack = uint32(fps / 5)
	}
	if dropSlack < 12 {
		dropSlack = 12
	}

	softLimit = bdp + softSlack
	if softLimit < 8 {
		softLimit = 8
	}
	if softLimit > 36 {
		softLimit = 36
	}

	dropLimit = bdp + dropSlack
	if dropLimit < softLimit+6 {
		dropLimit = softLimit + 6
	}
	if dropLimit > 52 {
		dropLimit = 52
	}
	return softLimit, dropLimit
}

func (h *Handler) syncVideoSeqFloor() {
	// Ensure h264Seq is strictly ahead of any prior JPEG frame seq so in-flight math never underflows.
	floor := h.lastSentSeq.Load()
	if ack := h.lastAckSeq.Load(); ack > floor {
		floor = ack
	}
	for {
		cur := h.h264Seq.Load()
		if cur >= floor {
			break
		}
		if h.h264Seq.CompareAndSwap(cur, floor) {
			break
		}
	}
}

func (h *Handler) getOrCreateABR(cfg protocol.SessionConfig, targetKbps int) *abrController {
	disps := h.backend.Displays()
	w, ht := 1920, 1080
	if len(disps) > 0 {
		idx := cfg.DisplayIndex
		if idx < 0 || idx >= len(disps) {
			idx = 0
		}
		w, ht = disps[idx].Width, disps[idx].Height
		if cfg.Scale > 0.25 && cfg.Scale < 0.99 {
			w = int(math.Round(float64(w) * cfg.Scale))
			ht = int(math.Round(float64(ht) * cfg.Scale))
		}
	}
	h.abrMu.Lock()
	defer h.abrMu.Unlock()
	if h.abr != nil && h.abr.Matches(targetKbps, w, ht) {
		return h.abr
	}
	h.abr = newABRController(h.transportTag, targetKbps, w, ht, time.Now())
	return h.abr
}

func (h *Handler) runZeroCopyVideoStream(vsBE VideoStreamBackend, cfg protocol.SessionConfig) error {
	fps := cfg.MaxFPS
	if fps <= 0 {
		fps = 60
	}
	if fps > 144 {
		fps = 144
	}
	targetBitrate := resolveH264Bitrate(cfg)
	abr := h.getOrCreateABR(cfg, targetBitrate)
	bitrate := abr.CurrentKbps()
	h.forceKey.Store(false)
	h.syncVideoSeqFloor()

	_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
		ReqID:             "abr",
		Op:                "abr_state",
		OK:                true,
		BitrateKbps:       bitrate,
		TargetBitrateKbps: targetBitrate,
	})

	streamCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	streamStartedAt := time.Now()
	var lastKeySentAtMs atomic.Int64
	var abrAdjusted atomic.Bool

	watchDone := make(chan struct{})
	defer close(watchDone)
	go func() {
		for {
			select {
			case <-watchDone:
				return
			case <-h.done:
				cancel()
				return
			case <-h.cfgChangedCh:
				h.cfgMu.RLock()
				cur := h.streamCfg
				h.cfgMu.RUnlock()
				needParamRestart := cur.PauseVideo ||
					(!cur.PreferH264 && !cur.PreferHEVC) ||
					cur.DisplayIndex != cfg.DisplayIndex ||
					cur.MaxFPS != cfg.MaxFPS ||
					cur.Scale != cfg.Scale ||
					cur.BitrateKbps != cfg.BitrateKbps ||
					cur.PreferHEVC != cfg.PreferHEVC
				if needParamRestart {
					cancel()
					return
				}
				// On continuous GPU zero-copy streams (-g = 1s), a fresh IDR naturally arrives within
				// <= 1s (faster than killing & re-initializing FFmpeg DXGI/NVENC!). Only restart on an
				// explicit forceKey if the stream has been running > 2s and hasn't emitted an IDR recently.
				if h.forceKey.Load() {
					lastKey := lastKeySentAtMs.Load()
					recentKey := lastKey > 0 && time.Since(time.UnixMilli(lastKey)) < 1100*time.Millisecond
					if time.Since(streamStartedAt) < 1800*time.Millisecond || recentKey {
						h.forceKey.Store(false)
					} else {
						cancel()
						return
					}
				}
			}
		}
	}()

	droppingUntilKey := false
	var dropStartedAt time.Time
	var lastABRSampleAt time.Time
	err := vsBE.StreamVideo(streamCtx, h.h264SessionID, cfg.DisplayIndex, cfg.Scale, fps, bitrate, cfg.PreferHEVC, func(pkt *VideoPacket) error {
		if pkt == nil || len(pkt.Data) == 0 {
			return nil
		}
		if pkt.Keyframe {
			droppingUntilKey = false
			dropStartedAt = time.Time{}
			lastKeySentAtMs.Store(time.Now().UnixMilli())
		} else if droppingUntilKey {
			// Safety guard: if an encoder fails to emit a periodic IDR within 2.5s, restart the stream
			// cleanly to generate an immediate IDR instead of dropping frames forever at 0fps!
			if !dropStartedAt.IsZero() && time.Since(dropStartedAt) > 2500*time.Millisecond {
				return errors.New("keyframe starvation while recovering from congestion")
			}
			// Keep draining FFmpeg stdout immediately so stale frames NEVER pile up in OS pipes!
			return nil
		}

		// BDP-aware congestion guard: never throttle below natural (fps * baseRTT) pipe depth,
		// and only shed delta frames until next IDR when genuine queuing backlog exceeds dropLimit!
		softLimit, dropLimit := h.streamCongestionWindow(fps)
		inFlight := func() uint32 {
			sent := h.lastSentSeq.Load()
			acked := h.lastAckSeq.Load()
			if sent <= acked {
				return 0
			}
			return sent - acked
		}
		curInFlight := inFlight()
		if curInFlight > softLimit {
			waitStart := time.Now()
			for inFlight() > softLimit && time.Since(waitStart) < 8*time.Millisecond {
				select {
				case <-streamCtx.Done():
					return streamCtx.Err()
				case <-h.done:
					return errors.New("session closed")
				case <-time.After(2 * time.Millisecond):
				}
			}
			curInFlight = inFlight()
			// If genuinely backed up past BDP + queuing slack on a delta frame, skip cleanly until
			// next IDR instead of stuffing megabytes into TCP and starving Ping/Pong & mouse input!
			if !pkt.Keyframe && curInFlight > dropLimit {
				droppingUntilKey = true
				dropStartedAt = time.Now()
				if nextKbps, changed := abr.RecordDrop(time.Now()); changed {
					log.Printf("[session:%s] ABR step-down on congestion drop: %dk -> %dk (target %dk)", h.transportTag, bitrate, nextKbps, targetBitrate)
					abrAdjusted.Store(true)
					cancel()
					return context.Canceled
				}
				return nil
			}
		}

		// Periodic ABR bufferbloat / recovery check (4Hz)
		now := time.Now()
		if now.Sub(lastABRSampleAt) >= 250*time.Millisecond {
			lastABRSampleAt = now
			if nextKbps, changed := abr.ObserveSample(now, h.ackRTTMs.Load(), h.minAckRTTMs.Load(), curInFlight, softLimit); changed {
				log.Printf("[session:%s] ABR adjusting bitrate: %dk -> %dk (target %dk, ackRTT=%dms, minRTT=%dms)",
					h.transportTag, bitrate, nextKbps, targetBitrate, h.ackRTTMs.Load(), h.minAckRTTMs.Load())
				abrAdjusted.Store(true)
				cancel()
				return context.Canceled
			}
		}

		seq := h.h264Seq.Add(1)
		wire := protocol.EncodeVideoFrame(seq, pkt.Width, pkt.Height, pkt.Display, pkt.Keyframe, pkt.HEVC, pkt.Data)
		if err := h.sendEncryptedRaw(wire); err != nil {
			return err
		}
		nowMs := now.UnixMilli()
		h.sentAtRing[seq&255].Store(nowMs)
		h.lastSentSeq.Store(seq)
		h.lastSentAt.Store(nowMs)
		return nil
	})
	if abrAdjusted.Load() {
		return context.Canceled
	}
	return err
}

func (h *Handler) screenLoop() {
	lastDisplaysCount := -1
	lastDeskStatus := ""
	lastH264Avail := false
	lastZeroCopyAvail := false
	if vsBE, ok := h.backend.(VideoStreamBackend); ok {
		initCaps := vsBE.ProbeVideo()
		lastH264Avail = initCaps.H264OK
		lastZeroCopyAvail = initCaps.ZeroCopy
	}
	lastStatusPoll := time.Time{}
	zeroCopyBackoffUntil := time.Time{}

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
			h.closeH264()
			select {
			case <-h.done:
				return
			case <-h.cfgChangedCh:
				continue
			case <-time.After(150 * time.Millisecond):
				continue
			}
		}

		// Ultra-Low-Latency Path: Continuous GPU Zero-Copy Push Stream (Windows ddagrab -> NVENC/AMF/QSV)
		// Runs at full 60~144fps monitor refresh rate with 0% CPU pixel copies; automatically falls back
		// to GDI/pipe path on Winlogon (UAC / Lock screen) or unsupported virtual adapters!
		if (cfg.PreferH264 || cfg.PreferHEVC) && time.Now().After(zeroCopyBackoffUntil) {
			if vsBE, ok := h.backend.(VideoStreamBackend); ok {
				caps := vsBE.ProbeVideo()
				if caps.ZeroCopy {
					h.closeH264()
					err := h.runZeroCopyVideoStream(vsBE, cfg)
					select {
					case <-h.done:
						return
					default:
					}
					if err == nil || errors.Is(err, context.Canceled) {
						// Clean restart triggered by preset/codec/display/keyframe change
						continue
					}
					// UAC/Lock screen/display change: log, refresh host info & seamlessly fall back to GDI for 2s
					log.Printf("[session] zero-copy video stream ended (%v); falling back temporarily", err)
					zeroCopyBackoffUntil = time.Now().Add(2 * time.Second)
					h.sendHostInfo()
				}
			}
		}

		fps := cfg.MaxFPS
		if fps <= 0 {
			fps = 30
		}
		if fps > 144 {
			fps = 144
		}
		interval := time.Second / time.Duration(fps)

		maxInFlight := h.adaptiveMaxInFlight()
		sent := h.lastSentSeq.Load()
		acked := h.lastAckSeq.Load()
		if sent > acked+maxInFlight {
			if time.Since(time.UnixMilli(h.lastSentAt.Load())) < 800*time.Millisecond {
				select {
				case <-h.done:
					return
				case <-time.After(4 * time.Millisecond):
					continue
				}
			}
		}

		t0 := time.Now()
		force := h.forceKey.Swap(false)

		useH264 := false
		if cfg.PreferH264 {
			if h264BE, ok := h.backend.(H264EncoderBackend); ok {
				if ready, _ := h264BE.ProbeH264(); ready {
					bitrate := resolveH264Bitrate(cfg)
					h.workerH264Active.Store(true)
					pkt, err := h264BE.CaptureH264(h.h264SessionID, cfg.DisplayIndex, cfg.Scale, fps, bitrate, force)
					if err != nil {
						h.closeH264()
					} else {
						useH264 = true
						if pkt != nil && len(pkt.Data) > 0 {
							seq := h.h264Seq.Add(1)
							wire := protocol.EncodeH264Frame(seq, pkt.Width, pkt.Height, pkt.Display, pkt.Keyframe, pkt.Data)
							if err := h.sendEncryptedRaw(wire); err != nil {
								return
							}
							nowMs := time.Now().UnixMilli()
							h.sentAtRing[seq&255].Store(nowMs)
							h.lastSentSeq.Store(seq)
							h.lastSentAt.Store(nowMs)
						}
					}
				}
			} else if rawCap, hasRaw := h.backend.(RawCapturer); hasRaw {
				if h264Ready, _ := encoder.ProbeH264(); h264Ready {
					if err := h.pushH264Frame(rawCap, cfg, force); err != nil {
						h.closeH264()
					} else {
						useH264 = true
					}
				}
			}
		}
		var capErr error
		if !useH264 {
			h.closeH264()
			var pkt *protocol.FramePacket
			pkt, capErr = h.backend.CaptureFrame(cfg.DisplayIndex, cfg.Quality, cfg.Scale, force)
			if capErr == nil && pkt != nil {
				encoded := protocol.EncodeFrame(pkt)
				if err := h.sendEncryptedRaw(encoded); err != nil {
					return
				}
				nowMs := time.Now().UnixMilli()
				h.sentAtRing[pkt.Seq&255].Store(nowMs)
				h.lastSentSeq.Store(pkt.Seq)
				h.lastSentAt.Store(nowMs)
			}
		}

		// Poll monitor/Winlogon desktop status and newly-ready GPU capabilities every 1.5s
		// so a post-upgrade reconnect never stays stuck in CPU JPEG after the Session 1 worker finishes booting!
		if capErr != nil || time.Since(lastStatusPoll) >= 1500*time.Millisecond {
			lastStatusPoll = time.Now()
			curDisps := h.backend.Displays()
			curStatus := h.backend.DesktopStatus()
			capsChanged := false
			if vsBE, ok := h.backend.(VideoStreamBackend); ok && (!lastH264Avail || !lastZeroCopyAvail) {
				curCaps := vsBE.ProbeVideo()
				if curCaps.H264OK != lastH264Avail || curCaps.ZeroCopy != lastZeroCopyAvail {
					lastH264Avail = curCaps.H264OK
					lastZeroCopyAvail = curCaps.ZeroCopy
					capsChanged = true
				}
			}
			if capsChanged || len(curDisps) != lastDisplaysCount || curStatus != lastDeskStatus {
				lastDisplaysCount = len(curDisps)
				lastDeskStatus = curStatus
				h.sendHostInfo()
			}
		}

		elapsed := time.Since(t0)
		sleepDur := interval - elapsed
		if sleepDur < 1*time.Millisecond {
			sleepDur = 1 * time.Millisecond
		}
		select {
		case <-h.done:
			return
		case <-time.After(sleepDur):
		}
	}
}

func (h *Handler) enqueueInput(ev protocol.InputEvent, dispIdx int) {
	if ev.Kind == "mouse_move" {
		// Coalesce burst mouse moves so the pointer always jumps straight to the latest position!
		h.inputMu.Lock()
		h.pendingMove = &queuedInput{ev: ev, dispIdx: dispIdx}
		h.inputMu.Unlock()
		select {
		case h.inputWake <- struct{}{}:
		default:
		}
		return
	}
	select {
	case h.inputQueue <- queuedInput{ev: ev, dispIdx: dispIdx}:
	default:
		// Never block readLoop if input queue saturates
	}
}

func (h *Handler) flushPendingMove() {
	h.inputMu.Lock()
	mv := h.pendingMove
	h.pendingMove = nil
	h.inputMu.Unlock()
	if mv != nil {
		_ = h.backend.InjectInput(mv.ev, mv.dispIdx)
	}
}

func (h *Handler) inputLoop() {
	for {
		select {
		case <-h.done:
			return
		case item := <-h.inputQueue:
			// Flush latest mouse position before clicks/wheels so clicks land on the exact pixel
			if item.ev.Kind == "mouse_down" || item.ev.Kind == "mouse_up" || item.ev.Kind == "mouse_wheel" {
				h.flushPendingMove()
			}
			_ = h.backend.InjectInput(item.ev, item.dispIdx)
		case <-h.inputWake:
			h.flushPendingMove()
		}
	}
}

func clipboardFingerprint(msg protocol.ClipboardMsg) string {
	if len(msg.Files) > 0 {
		h := sha256.New()
		for _, f := range msg.Files {
			h.Write([]byte(f.Path))
			h.Write([]byte{0})
			h.Write([]byte(strconv.FormatInt(f.Size, 10)))
			h.Write([]byte{0})
			h.Write([]byte(strconv.Itoa(f.FileCount)))
			h.Write([]byte{0})
		}
		h.Write([]byte(strconv.FormatInt(msg.TotalBytes, 10)))
		h.Write([]byte{0})
		h.Write([]byte(strconv.Itoa(msg.TotalFiles)))
		sum := h.Sum(nil)
		return "files:" + hex.EncodeToString(sum[:16])
	}
	if msg.ImageBase64 != "" {
		sum := sha256.Sum256([]byte(msg.ImageBase64))
		return "img:" + hex.EncodeToString(sum[:16])
	}
	if msg.Text != "" {
		sum := sha256.Sum256([]byte(msg.Text))
		return "txt:" + hex.EncodeToString(sum[:16])
	}
	return ""
}

func (h *Handler) clipboardLoop() {
	if initial, err := h.backend.ReadClipboard(); err == nil {
		if fp := clipboardFingerprint(initial); fp != "" {
			h.clipMu.Lock()
			h.lastClipHash = fp
			h.clipMu.Unlock()
		}
	}
	ticker := time.NewTicker(700 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-h.done:
			return
		case <-ticker.C:
			msg, err := h.backend.ReadClipboard()
			if err != nil {
				continue
			}
			fp := clipboardFingerprint(msg)
			if fp == "" {
				continue
			}
			h.clipMu.Lock()
			changed := fp != h.lastClipHash
			if changed {
				h.lastClipHash = fp
			}
			h.clipMu.Unlock()
			if !changed {
				continue
			}
			if len(msg.Files) > 0 || (len(msg.Text) <= 512*1024 && len(msg.ImageBase64) <= 16*1024*1024) {
				_ = h.sendJSON(protocol.MsgClipboard, msg)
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
			if sentMs := h.sentAtRing[seq&255].Load(); sentMs > 0 {
				nowMs := time.Now().UnixMilli()
				rtt := nowMs - sentMs
				if rtt >= 0 && rtt < 5000 {
					prev := h.ackRTTMs.Load()
					if prev <= 0 {
						h.ackRTTMs.Store(rtt)
					} else {
						h.ackRTTMs.Store((prev*3 + rtt) / 4)
					}
					minRTT := h.minAckRTTMs.Load()
					minAt := h.minAckRTTAt.Load()
					if minRTT <= 0 || rtt <= minRTT {
						h.minAckRTTMs.Store(rtt)
						h.minAckRTTAt.Store(nowMs)
					} else if nowMs-minAt > 20000 {
						// Only refresh baseline upward when the link is NOT actively bloated;
						// otherwise chronic Wi-Fi bufferbloat would drag minAckRTT up and blind ABR!
						curSmooth := h.ackRTTMs.Load()
						allowDrift := curSmooth-minRTT < 40
						if h.transportTag == "LAN" && (rtt >= 40 || minRTT >= 25) {
							allowDrift = false
						}
						if allowDrift {
							nextMin := (minRTT*3 + rtt) / 4
							if nextMin > rtt {
								nextMin = rtt
							}
							if h.transportTag == "LAN" && nextMin > 25 {
								nextMin = 25
							}
							h.minAckRTTMs.Store(nextMin)
							h.minAckRTTAt.Store(nowMs)
						}
					}
				}
			}
		}

	case protocol.MsgInput:
		var ev protocol.InputEvent
		if json.Unmarshal(payload, &ev) == nil {
			h.cfgMu.RLock()
			dispIdx := h.streamCfg.DisplayIndex
			h.cfgMu.RUnlock()
			h.enqueueInput(ev, dispIdx)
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
			h.streamCfg.PreferH264 = cfg.PreferH264
			h.streamCfg.PreferHEVC = cfg.PreferHEVC
			if cfg.BitrateKbps > 0 {
				h.streamCfg.BitrateKbps = cfg.BitrateKbps
			}
			audioChanged := h.streamCfg.AudioEnabled != cfg.AudioEnabled ||
				h.streamCfg.PreferAudioAAC != cfg.PreferAudioAAC ||
				h.streamCfg.MuteRemoteAudio != cfg.MuteRemoteAudio
			h.streamCfg.AudioEnabled = cfg.AudioEnabled
			h.streamCfg.PreferAudioAAC = cfg.PreferAudioAAC
			h.streamCfg.MuteRemoteAudio = cfg.MuteRemoteAudio
			h.cfgMu.Unlock()
			if cfg.RequestKeyframe {
				h.forceKey.Store(true)
			}
			h.notifyConfigChanged()
			if audioChanged {
				h.notifyAudioConfigChanged()
			}
		}

	case protocol.MsgClipboard:
		var msg protocol.ClipboardMsg
		if json.Unmarshal(payload, &msg) == nil && (msg.Text != "" || msg.ImageBase64 != "" || len(msg.Files) > 0) {
			if fp := clipboardFingerprint(msg); fp != "" {
				h.clipMu.Lock()
				h.lastClipHash = fp
				h.clipMu.Unlock()
			}
			// Run clipboard write in goroutine so large PNG decode never stalls readLoop/input!
			go func(m protocol.ClipboardMsg) {
				_ = h.backend.WriteClipboard(m)
			}(msg)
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
			t := h.terminals[msg.ID]
			if t != nil {
				delete(h.terminals, msg.ID)
			}
			h.termMu.Unlock()
			if t != nil {
				// Close asynchronously so terminating a busy child shell never stalls readLoop
				go func(sess terminal.Session) { _ = sess.Close() }(t)
			}
		}

	case protocol.MsgFileReq:
		var req protocol.FileReq
		if json.Unmarshal(payload, &req) == nil {
			var disps []protocol.DisplayInfo
			var insp WindowInspector
			if req.Op == "drop_target" {
				disps = h.backend.Displays()
				if wi, ok := h.backend.(WindowInspector); ok {
					insp = wi
				}
			}
			h.files.handle(req, disps, insp, func(resp protocol.FileResp) {
				_ = h.sendJSON(protocol.MsgFileResp, resp)
			}, func(pkt []byte) error {
				return h.sendEncryptedRaw(pkt)
			})
		}

	case protocol.MsgFileChunkBin:
		h.files.handleBinaryChunk(payload, func(seq uint32, ok bool, tid string, errMsg string) {
			ack := protocol.EncodeFileChunkAck(seq, ok, tid, errMsg)
			go func(pkt []byte) {
				_ = h.sendEncryptedRaw(pkt)
			}(ack)
		})

	case protocol.MsgFileChunkAck:
		h.files.handleDownloadAck(payload)

	case protocol.MsgPing:
		var p protocol.PingPongMsg
		if json.Unmarshal(payload, &p) == nil {
			go func(msg protocol.PingPongMsg) {
				_ = h.sendJSON(protocol.MsgPong, msg)
			}(p)
		}

	case protocol.MsgControlReq:
		var req protocol.ControlReq
		if json.Unmarshal(payload, &req) == nil {
			go h.handleControlReq(req)
		}

	case protocol.MsgTunnelOpen:
		var req protocol.TunnelOpenMsg
		if json.Unmarshal(payload, &req) == nil && req.ID > 0 && req.Target != "" && h.tunnels != nil {
			go h.tunnels.open(
				req.ID,
				req.Target,
				func(ready protocol.TunnelReadyMsg) {
					_ = h.sendJSON(protocol.MsgTunnelReady, ready)
				},
				func(id uint32, data []byte) error {
					return h.sendEncryptedRaw(protocol.EncodeTunnelData(id, data))
				},
				func(closed protocol.TunnelCloseMsg) {
					_ = h.sendJSON(protocol.MsgTunnelClose, closed)
				},
			)
		}

	case protocol.MsgTunnelData:
		if h.tunnels != nil {
			if id, data, ok := protocol.DecodeTunnelData(payload); ok {
				h.tunnels.write(id, data)
			}
		}

	case protocol.MsgTunnelClose:
		var req protocol.TunnelCloseMsg
		if json.Unmarshal(payload, &req) == nil && req.ID > 0 && h.tunnels != nil {
			h.tunnels.closeStream(req.ID)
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

	case "rotate_secret":
		newSec := strings.TrimSpace(req.NewSecret)
		if len(newSec) < 6 {
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "新密钥长度不能少于 6 位",
			})
			return
		}
		if h.cfg == nil {
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "agent config unavailable",
			})
			return
		}
		oldSec := h.cfg.GetAccessSecret()
		h.cfg.SetAccessSecret(newSec)
		if err := h.cfg.Save(); err != nil {
			// Roll back in-memory secret if disk save fails
			h.cfg.SetAccessSecret(oldSec)
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "保存远程配置失败: " + err.Error(),
			})
			return
		}
		log.Printf("[session:%s] access secret rotated remotely and persisted to disk", h.transportTag)
		_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
			ReqID:   req.ReqID,
			Op:      req.Op,
			OK:      true,
			Updated: true,
			Message: "远程主机访问密钥已同步更新并立即生效",
		})

	case "rename_device":
		newName := strings.TrimSpace(req.NewName)
		if newName == "" {
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "主机名称不能为空",
			})
			return
		}
		if len([]rune(newName)) > 64 {
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "主机名称不能超过 64 个字符",
			})
			return
		}
		if strings.ContainsAny(newName, "\r\n\t\x00") {
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "主机名称不能包含换行或控制字符",
			})
			return
		}
		if h.cfg == nil {
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "agent config unavailable",
			})
			return
		}
		oldName := h.cfg.GetDeviceName()
		h.cfg.SetDeviceName(newName)
		if err := h.cfg.Save(); err != nil {
			h.cfg.SetDeviceName(oldName)
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "保存远程配置失败: " + err.Error(),
			})
			return
		}
		h.cfg.NotifyIdentityChanged()
		log.Printf("[session:%s] device renamed remotely: %q -> %q", h.transportTag, oldName, newName)
		_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
			ReqID:      req.ReqID,
			Op:         req.Op,
			OK:         true,
			Updated:    true,
			DeviceName: newName,
			Message:    "主机名称已更新为「" + newName + "」并立即生效",
		})

	case "sync_relays":
		if h.cfg == nil {
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "agent config unavailable",
			})
			return
		}
		incoming := make([]config.RelayEndpoint, 0, len(req.Relays))
		for _, item := range req.Relays {
			u := strings.TrimSpace(item.URL)
			if u == "" {
				continue
			}
			incoming = append(incoming, config.RelayEndpoint{
				URL:    u,
				Secret: item.Secret,
			})
		}
		keepLoopback := true
		if req.KeepLoopback != nil {
			keepLoopback = *req.KeepLoopback
		}
		oldURL, oldSec, oldList := h.cfg.ReplaceRelays(incoming, keepLoopback)
		if err := h.cfg.Save(); err != nil {
			h.cfg.RestoreRelays(oldURL, oldSec, oldList)
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "保存中转配置失败: " + err.Error(),
			})
			return
		}
		h.cfg.NotifyRelaysChanged()
		total := len(h.cfg.AllRelays())
		log.Printf("[session:%s] relays synced remotely (%d active endpoints), hot-reloaded in-process", h.transportTag, total)
		_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
			ReqID:      req.ReqID,
			Op:         req.Op,
			OK:         true,
			Updated:    true,
			RelayCount: total,
			Message:    "已同步并热加载 " + strconv.Itoa(total) + " 台中转节点（无需重启服务）",
		})

	case "inspect_relay_env":
		if runtime.GOOS != "linux" {
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "仅 Linux 服务器支持中转环境检测",
			})
			return
		}
		envInfo := InspectRelayEnv()
		_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
			ReqID:    req.ReqID,
			Op:       req.Op,
			OK:       true,
			RelayEnv: envInfo,
		})

	case "promote_relay":
		if h.cfg == nil {
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "agent config unavailable",
			})
			return
		}
		if runtime.GOOS != "linux" {
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "仅 Linux 服务器支持一键升级为中转 VPS",
			})
			return
		}
		repo := strings.TrimSpace(req.GitHubRepo)
		if repo == "" {
			repo = h.cfg.GitHubRepo
		}
		tok := strings.TrimSpace(req.GitHubToken)
		if tok == "" {
			tok = h.cfg.GitHubToken
		}
		res, err := PromoteToRelay(h.cfg, req.RelayDomain, req.RelayPort, req.TLSPort, req.RelaySecret, req.TLSCertPath, req.TLSKeyPath, repo, tok)
		if err != nil {
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: err.Error(),
			})
			return
		}
		// Attach co-located loopback relay in-process while preserving device name, access secret, traffic & existing backup relays
		h.cfg.UpsertRelay(res.LocalURL, res.RelaySecret)
		if err := h.cfg.Save(); err != nil {
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "中转服务已启动，但保存本地回环配置失败: " + err.Error(),
			})
			return
		}
		h.cfg.NotifyRelaysChanged()
		h.cfg.NotifyIdentityChanged()
		isRelayTrue := true
		total := len(h.cfg.AllRelays())
		msg := "已升级为中转 VPS（" + res.PublicURL + "）"
		if res.TLSEnabled {
			msg += " · 原生 TLS 已就绪"
		}
		log.Printf("[session:%s] host promoted to Relay VPS remotely: %s (relays=%d)", h.transportTag, res.PublicURL, total)
		_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
			ReqID:       req.ReqID,
			Op:          req.Op,
			OK:          true,
			Updated:     true,
			RelayURL:    res.PublicURL,
			RelaySecret: res.RelaySecret,
			IsRelayHost: &isRelayTrue,
			TLSEnabled:  res.TLSEnabled,
			RelayCount:  total,
			Message:     msg,
		})

	case "demote_relay":
		if h.cfg == nil {
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "agent config unavailable",
			})
			return
		}
		if runtime.GOOS != "linux" {
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "仅 Linux 服务器支持取消中转服务",
			})
			return
		}
		// Collect all non-loopback backup relays (from client fallback list + existing agent config)
		seen := make(map[string]int)
		var backups []config.RelayEndpoint
		addBackup := func(rawURL, sec string) {
			u := strings.TrimRight(strings.TrimSpace(rawURL), "/")
			if u == "" || config.IsLoopbackRelayURL(u) {
				return
			}
			key := strings.ToLower(u)
			if idx, ok := seen[key]; ok {
				if sec != "" {
					backups[idx].Secret = sec
				}
				return
			}
			seen[key] = len(backups)
			backups = append(backups, config.RelayEndpoint{URL: u, Secret: sec})
		}
		for _, item := range req.Relays {
			addBackup(item.URL, item.Secret)
		}
		for _, ep := range h.cfg.AllRelays() {
			addBackup(ep.URL, ep.Secret)
		}
		if len(backups) == 0 && !h.cfg.EnableLAN {
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "安全中止：未检测到其他可用备用中转，取消本机中转会导致该 VPS 失联。请至少保留 1 台其他在线中转。",
			})
			return
		}
		oldURL, oldSec, oldList := h.cfg.ReplaceRelays(backups, false)
		if err := h.cfg.Save(); err != nil {
			h.cfg.RestoreRelays(oldURL, oldSec, oldList)
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "保存配置失败: " + err.Error(),
			})
			return
		}
		h.cfg.NotifyRelaysChanged()
		h.cfg.NotifyIdentityChanged()
		isRelayFalse := false
		log.Printf("[session:%s] host demoted from Relay VPS to Public VPS (%d backup relays active)", h.transportTag, len(backups))
		_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
			ReqID:       req.ReqID,
			Op:          req.Op,
			OK:          true,
			Updated:     true,
			IsRelayHost: &isRelayFalse,
			RelayCount:  len(backups),
			Message:     "已取消本机中转服务并转为公网 VPS（通过其余 " + strconv.Itoa(len(backups)) + " 台中转保持在线）",
		})
		// Stop & remove local wangcontrol-relay AFTER ControlResp flushes cleanly!
		go func() {
			time.Sleep(700 * time.Millisecond)
			StopAndRemoveLocalRelay()
		}()

	case "self_uninstall":
		hoststats.DisableTrafficPersistence()
		if err := ScheduleSelfUninstall(); err != nil {
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: err.Error(),
			})
			return
		}
		log.Printf("[session:%s] remote self_uninstall scheduled by authenticated controller", h.transportTag)
		_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
			ReqID:   req.ReqID,
			Op:      req.Op,
			OK:      true,
			Updated: true,
			Message: "已下发远程卸载指令，该主机被控端将在 1 秒内停止并彻底清理",
		})
		go func() {
			time.Sleep(450 * time.Millisecond)
			h.cleanup()
		}()

	case "get_display_scale":
		dsc, ok := h.backend.(DisplayScaleController)
		if !ok {
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "当前系统暂不支持远程调节系统显示缩放",
			})
			return
		}
		scInfo, err := dsc.GetDisplayScale(req.DisplayIndex)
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
			ReqID:            req.ReqID,
			Op:               req.Op,
			OK:               true,
			DisplayIndex:     scInfo.DisplayIndex,
			ScalePercent:     scInfo.Current,
			RecommendedScale: scInfo.Recommended,
			AvailableScales:  scInfo.Available,
		})

	case "set_display_scale":
		dsc, ok := h.backend.(DisplayScaleController)
		if !ok {
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "当前系统暂不支持远程调节系统显示缩放",
			})
			return
		}
		scInfo, err := dsc.SetDisplayScale(req.DisplayIndex, req.ScalePercent)
		if err != nil {
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: err.Error(),
			})
			return
		}
		h.backend.ResetDiffer()
		h.forceKey.Store(true)
		log.Printf("[session:%s] display %d Windows DPI scale changed to %d%%", h.transportTag, scInfo.DisplayIndex, scInfo.Current)
		_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
			ReqID:            req.ReqID,
			Op:               req.Op,
			OK:               true,
			Updated:          true,
			DisplayIndex:     scInfo.DisplayIndex,
			ScalePercent:     scInfo.Current,
			RecommendedScale: scInfo.Recommended,
			AvailableScales:  scInfo.Available,
			Message:          "Windows 显示缩放已切换为 " + strconv.Itoa(scInfo.Current) + "%",
		})

	case "lan_network_info":
		info := collectLanNetworkInfo()
		_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
			ReqID:      req.ReqID,
			Op:         req.Op,
			OK:         true,
			LanNetwork: info,
		})

	case "sys_stats":
		st, err := hoststats.Collect()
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
			ReqID:    req.ReqID,
			Op:       req.Op,
			OK:       true,
			SysStats: st,
		})

	case "set_traffic_config":
		if req.TrafficConfig == nil {
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "missing traffic_config",
			})
			return
		}
		if _, err := hoststats.UpdateTrafficConfig(*req.TrafficConfig); err != nil {
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "保存流量配置失败: " + err.Error(),
			})
			return
		}
		st, _ := hoststats.Collect()
		_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
			ReqID:    req.ReqID,
			Op:       req.Op,
			OK:       true,
			Updated:  true,
			Message:  "月度流量统计配置已保存",
			SysStats: st,
		})

	case "traffic_report":
		rep := hoststats.GetTrafficReport(req.TrafficYear, req.TrafficInterface)
		_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
			ReqID:         req.ReqID,
			Op:            req.Op,
			OK:            true,
			TrafficReport: rep,
		})

	case "set_probe_targets":
		if h.cfg == nil {
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "agent config unavailable",
			})
			return
		}
		saved := make([]config.ProbeTarget, 0, len(req.ProbeTargets))
		for _, pt := range req.ProbeTargets {
			k := strings.TrimSpace(pt.Key)
			t := strings.TrimSpace(pt.Target)
			if k == "" || t == "" {
				continue
			}
			lbl := strings.TrimSpace(pt.Label)
			if lbl == "" {
				lbl = k
			}
			saved = append(saved, config.ProbeTarget{Key: k, Label: lbl, Target: t})
		}
		oldTargets := h.cfg.GetProbeTargets()
		h.cfg.SetProbeTargets(saved)
		if err := h.cfg.Save(); err != nil {
			h.cfg.SetProbeTargets(oldTargets)
			_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
				ReqID: req.ReqID,
				Op:    req.Op,
				OK:    false,
				Error: "保存三网探针配置失败: " + err.Error(),
			})
			return
		}
		hoststats.SetProbeTargets(req.ProbeTargets)
		h.cfg.NotifyIdentityChanged()
		_ = h.sendJSON(protocol.MsgControlResp, protocol.ControlResp{
			ReqID:   req.ReqID,
			Op:      req.Op,
			OK:      true,
			Updated: true,
			Message: "三网延迟探针目标已更新并立即测速",
		})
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
	old := h.terminals[req.ID]
	h.terminals[req.ID] = t
	h.termMu.Unlock()
	if old != nil {
		go func(sess terminal.Session) { _ = sess.Close() }(old)
	}

	go func() {
		defer func() {
			wasActive := false
			h.termMu.Lock()
			if cur := h.terminals[req.ID]; cur == t {
				delete(h.terminals, req.ID)
				wasActive = true
			}
			h.termMu.Unlock()
			_ = t.Close()
			// Only notify client when shell exited naturally — never emit a stale close event after explicit close/restart!
			if wasActive {
				_ = h.sendJSON(protocol.MsgTermClose, protocol.TermCloseMsg{ID: req.ID, Reason: "shell exited"})
			}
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

func resolveH264Bitrate(cfg protocol.SessionConfig) int {
	if cfg.BitrateKbps > 0 {
		return cfg.BitrateKbps
	}
	if cfg.Quality >= 78 {
		return 4500
	}
	if cfg.Quality <= 50 {
		return 1200
	}
	return 2500
}

func (h *Handler) pushH264Frame(rawCap RawCapturer, cfg protocol.SessionConfig, forceRestart bool) error {
	img, disp, err := rawCap.CaptureRGBA(cfg.DisplayIndex, cfg.Scale)
	if err != nil || img == nil {
		return err
	}
	w := img.Bounds().Dx() & ^1
	hgt := img.Bounds().Dy() & ^1
	if w < 64 || hgt < 64 {
		return errors.New("frame too small for h264")
	}

	bitrate := resolveH264Bitrate(cfg)

	h.h264Mu.Lock()
	needNew := h.h264Enc == nil || forceRestart || h.h264Enc.Width() != w || h.h264Enc.Height() != hgt || h.h264Enc.BitrateKbps() != bitrate
	if needNew {
		if h.h264Enc != nil {
			_ = h.h264Enc.Close()
			h.h264Enc = nil
		}
		enc, err := encoder.NewH264Stream(w, hgt, cfg.MaxFPS, bitrate)
		if err != nil {
			h.h264Mu.Unlock()
			return err
		}
		h.h264Enc = enc
		dispIdx := uint8(disp.Index)
		go h.drainH264Stream(enc, uint16(w), uint16(hgt), dispIdx)
	}
	enc := h.h264Enc
	h.h264Mu.Unlock()

	return enc.PushFrame(img)
}

func (h *Handler) drainH264Stream(enc *encoder.H264Stream, w, hgt uint16, dispIdx uint8) {
	for {
		select {
		case <-h.done:
			return
		case unit, ok := <-enc.Frames():
			if !ok {
				return
			}
			seq := h.h264Seq.Add(1)
			pkt := protocol.EncodeH264Frame(seq, w, hgt, dispIdx, unit.Keyframe, unit.Data)
			if err := h.sendEncryptedRaw(pkt); err != nil {
				return
			}
			nowMs := time.Now().UnixMilli()
			h.sentAtRing[seq&255].Store(nowMs)
			h.lastSentSeq.Store(seq)
			h.lastSentAt.Store(nowMs)
		}
	}
}
