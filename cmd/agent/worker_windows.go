//go:build windows

package main

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"sync"
	"time"
	"unsafe"

	"github.com/wangcontrol/wangcontrol/internal/audio"
	"github.com/wangcontrol/wangcontrol/internal/capture"
	"github.com/wangcontrol/wangcontrol/internal/encoder"
	"github.com/wangcontrol/wangcontrol/internal/input"
	"github.com/wangcontrol/wangcontrol/internal/session"
	"github.com/wangcontrol/wangcontrol/pkg/config"
	"github.com/wangcontrol/wangcontrol/pkg/protocol"
	"golang.org/x/sys/windows"
)

var (
	kernel32DLL = windows.NewLazySystemDLL("kernel32.dll")
	advapi32DLL = windows.NewLazySystemDLL("advapi32.dll")

	procWTSGetActiveConsoleSessionId = kernel32DLL.NewProc("WTSGetActiveConsoleSessionId")
	procCreateProcessAsUserW         = advapi32DLL.NewProc("CreateProcessAsUserW")
)

const (
	createNoWindow       = 0x08000000
	createUnicodeEnv     = 0x00000400
	normalPriorityClass  = 0x00000020
	tokenSessionIdClass  = 12
)

// runDesktopWorker runs inside the active user console session (Session 1+)
// with LocalSystem privileges so it can capture and inject into BOTH Default and Winlogon (UAC/Lock) desktops.
func runDesktopWorker(addr, token string) error {
	backend, err := session.NewLocalBackend()
	if err != nil {
		return err
	}
	defer backend.Close()

	var (
		h264Mu    sync.Mutex
		h264Enc   *encoder.H264Stream
		h264Owner string

		directMu     sync.Mutex
		directCancel context.CancelFunc
		directSeq    uint64

		audioMu     sync.Mutex
		audioCancel context.CancelFunc
		audioSeq    uint64
	)
	closeWorkerH264 := func() {
		h264Mu.Lock()
		if h264Enc != nil {
			_ = h264Enc.Close()
			h264Enc = nil
		}
		h264Owner = ""
		h264Mu.Unlock()
		directMu.Lock()
		if directCancel != nil {
			directCancel()
			directCancel = nil
		}
		directMu.Unlock()
	}
	defer closeWorkerH264()

	authCheck := func(next http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Worker-Token")), []byte(token)) != 1 {
				http.Error(w, "forbidden", http.StatusForbidden)
				return
			}
			next(w, r)
		}
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/status", authCheck(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"displays": backend.Displays(),
			"status":   backend.DesktopStatus(),
		})
	}))
	mux.HandleFunc("/frame", authCheck(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		dispIdx, _ := strconv.Atoi(q.Get("display"))
		qual, _ := strconv.Atoi(q.Get("quality"))
		scale, _ := strconv.ParseFloat(q.Get("scale"), 64)
		force := q.Get("force") == "1"
		pkt, err := backend.CaptureFrame(dispIdx, qual, scale, force)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		if pkt == nil {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write(protocol.EncodeFrame(pkt))
	}))
	mux.HandleFunc("/input", authCheck(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Event      protocol.InputEvent `json:"event"`
			DisplayIdx int                 `json:"display_idx"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		_ = backend.InjectInput(req.Event, req.DisplayIdx)
		w.WriteHeader(http.StatusOK)
	}))
	mux.HandleFunc("/clipboard", authCheck(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			msg, _ := backend.ReadClipboard()
			_ = json.NewEncoder(w).Encode(msg)
			return
		}
		var msg protocol.ClipboardMsg
		if json.NewDecoder(r.Body).Decode(&msg) == nil {
			_ = backend.WriteClipboard(msg)
		}
		w.WriteHeader(http.StatusOK)
	}))
	mux.HandleFunc("/h264/probe", authCheck(func(w http.ResponseWriter, r *http.Request) {
		ok, enc := encoder.ProbeH264()
		_ = json.NewEncoder(w).Encode(map[string]any{
			"available": ok,
			"encoder":   enc,
		})
	}))
	mux.HandleFunc("/video/probe", authCheck(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(backend.ProbeVideo())
	}))
	mux.HandleFunc("/video/stream", authCheck(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		sid := q.Get("sid")
		dispIdx, _ := strconv.Atoi(q.Get("display"))
		scale, _ := strconv.ParseFloat(q.Get("scale"), 64)
		fps, _ := strconv.Atoi(q.Get("fps"))
		bitrate, _ := strconv.Atoi(q.Get("bitrate"))
		preferHEVC := q.Get("hevc") == "1"

		if !encoder.ProbeDDAGrab() && !encoder.ProbeAMFCapture() {
			http.Error(w, "ddagrab/vsrc_amf unavailable", http.StatusServiceUnavailable)
			return
		}
		if capture.InputDesktopName() != "Default" {
			http.Error(w, "non-default desktop", http.StatusConflict)
			return
		}

		// Close any legacy pipe H.264 encoder & supersede any previous direct video stream cleanly.
		h264Mu.Lock()
		if h264Enc != nil {
			_ = h264Enc.Close()
			h264Enc = nil
			h264Owner = ""
		}
		h264Mu.Unlock()

		streamCtx, cancel := context.WithCancel(r.Context())
		directMu.Lock()
		if directCancel != nil {
			directCancel()
		}
		directSeq++
		myDirectSeq := directSeq
		directCancel = cancel
		directMu.Unlock()
		defer func() {
			cancel()
			directMu.Lock()
			if directSeq == myDirectSeq {
				directCancel = nil
			}
			directMu.Unlock()
		}()

		flusher, _ := w.(http.Flusher)
		headersSent := false
		hdrBuf := make([]byte, 10) // [4B payloadLen][2B w][2B h][1B disp][1B flags]

		err := backend.StreamVideo(streamCtx, sid, dispIdx, scale, fps, bitrate, preferHEVC, func(pkt *session.VideoPacket) error {
			if !headersSent {
				w.Header().Set("Content-Type", "application/octet-stream")
				w.Header().Set("X-Content-Type-Options", "nosniff")
				w.WriteHeader(http.StatusOK)
				headersSent = true
			}
			payloadLen := 6 + len(pkt.Data)
			binary.BigEndian.PutUint32(hdrBuf[0:4], uint32(payloadLen))
			binary.BigEndian.PutUint16(hdrBuf[4:6], pkt.Width)
			binary.BigEndian.PutUint16(hdrBuf[6:8], pkt.Height)
			hdrBuf[8] = pkt.Display
			var flags byte
			if pkt.Keyframe {
				flags |= 1 << 0
			}
			if pkt.HEVC {
				flags |= 1 << 1
			}
			hdrBuf[9] = flags
			if _, werr := w.Write(hdrBuf); werr != nil {
				return werr
			}
			if _, werr := w.Write(pkt.Data); werr != nil {
				return werr
			}
			if flusher != nil {
				flusher.Flush()
			}
			return nil
		})
		if err != nil && !headersSent {
			http.Error(w, err.Error(), http.StatusServiceUnavailable)
		}
	}))
	mux.HandleFunc("/audio/probe", authCheck(func(w http.ResponseWriter, r *http.Request) {
		caps := backend.ProbeAudio()
		_ = json.NewEncoder(w).Encode(caps)
	}))
	mux.HandleFunc("/audio/stream", authCheck(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		sid := q.Get("sid")
		preferAAC := q.Get("aac") != "0"
		muteRemote := q.Get("mute") == "1"

		if !backend.ProbeAudio().Available {
			http.Error(w, "system audio unavailable", http.StatusServiceUnavailable)
			return
		}

		streamCtx, cancel := context.WithCancel(r.Context())
		audioMu.Lock()
		if audioCancel != nil {
			audioCancel()
		}
		audioSeq++
		myAudioSeq := audioSeq
		audioCancel = cancel
		audioMu.Unlock()
		defer func() {
			cancel()
			audioMu.Lock()
			if audioSeq == myAudioSeq {
				audioCancel = nil
			}
			audioMu.Unlock()
		}()

		// Flush HTTP 200 headers immediately so the client does not block while remote desktop is silent!
		flusher, _ := w.(http.Flusher)
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(http.StatusOK)
		if flusher != nil {
			flusher.Flush()
		}

		hdrBuf := make([]byte, 8) // [4B payloadLen][1B codec][1B channels][2B sampleRate/100]
		_ = backend.StreamAudio(streamCtx, sid, preferAAC, muteRemote, func(pkt *protocol.AudioPacket) error {
			payloadLen := 4 + len(pkt.Data)
			binary.BigEndian.PutUint32(hdrBuf[0:4], uint32(payloadLen))
			hdrBuf[4] = pkt.Codec
			hdrBuf[5] = pkt.Channels
			srDiv := uint16(pkt.SampleRate / 100)
			if srDiv == 0 {
				srDiv = 480
			}
			binary.BigEndian.PutUint16(hdrBuf[6:8], srDiv)
			if _, werr := w.Write(hdrBuf); werr != nil {
				return werr
			}
			if _, werr := w.Write(pkt.Data); werr != nil {
				return werr
			}
			if flusher != nil {
				flusher.Flush()
			}
			return nil
		})
	}))
	mux.HandleFunc("/h264/stop", authCheck(func(w http.ResponseWriter, r *http.Request) {
		sid := r.URL.Query().Get("sid")
		h264Mu.Lock()
		if h264Enc != nil && (sid == "" || h264Owner == sid) {
			_ = h264Enc.Close()
			h264Enc = nil
			h264Owner = ""
		}
		h264Mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	mux.HandleFunc("/h264/frame", authCheck(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		sid := q.Get("sid")
		dispIdx, _ := strconv.Atoi(q.Get("display"))
		scale, _ := strconv.ParseFloat(q.Get("scale"), 64)
		fps, _ := strconv.Atoi(q.Get("fps"))
		bitrate, _ := strconv.Atoi(q.Get("bitrate"))
		force := q.Get("force") == "1"

		img, disp, err := backend.CaptureRGBA(dispIdx, scale)
		if err != nil || img == nil {
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			w.WriteHeader(http.StatusNoContent)
			return
		}
		width := img.Bounds().Dx() & ^1
		height := img.Bounds().Dy() & ^1
		if width < 64 || height < 64 {
			http.Error(w, "frame too small for h264", http.StatusBadRequest)
			return
		}
		if fps <= 0 {
			fps = 30
		}
		if bitrate <= 0 {
			bitrate = 2500
		}

		h264Mu.Lock()
		defer h264Mu.Unlock()

		needNew := h264Enc == nil ||
			force ||
			(sid != "" && h264Owner != sid) ||
			h264Enc.Width() != width ||
			h264Enc.Height() != height ||
			h264Enc.BitrateKbps() != bitrate
		if needNew {
			if h264Enc != nil {
				_ = h264Enc.Close()
				h264Enc = nil
			}
			enc, err := encoder.NewH264Stream(width, height, fps, bitrate)
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			h264Enc = enc
			h264Owner = sid
		}

		enc := h264Enc
		if err := enc.PushFrame(img); err != nil {
			_ = enc.Close()
			h264Enc = nil
			h264Owner = ""
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}

		var (
			unit   encoder.H264Unit
			got    bool
			closed bool
		)
		if needNew {
			// On a brand-new stream, wait briefly for immediate emit; if annexBAssembler is waiting for
			// the next start code to close the initial IDR NAL, push one priming frame so the first
			// SPS+PPS+IDR keyframe flushes immediately without stalling!
			select {
			case u, ok := <-enc.Frames():
				if !ok {
					closed = true
				} else {
					unit, got = u, true
				}
			case <-time.After(180 * time.Millisecond):
				if err := enc.PushFrame(img); err != nil {
					_ = enc.Close()
					h264Enc = nil
					h264Owner = ""
					http.Error(w, err.Error(), http.StatusInternalServerError)
					return
				}
				select {
				case u, ok := <-enc.Frames():
					if !ok {
						closed = true
					} else {
						unit, got = u, true
					}
				case <-time.After(2000 * time.Millisecond):
				}
			}
		} else {
			select {
			case u, ok := <-enc.Frames():
				if !ok {
					closed = true
				} else {
					unit, got = u, true
				}
			case <-time.After(450 * time.Millisecond):
			}
		}

		if closed {
			_ = enc.Close()
			h264Enc = nil
			h264Owner = ""
			http.Error(w, "h264 encoder exited", http.StatusInternalServerError)
			return
		}
		if !got || len(unit.Data) == 0 {
			w.WriteHeader(http.StatusNoContent)
			return
		}

		buf := make([]byte, 6+len(unit.Data))
		binary.BigEndian.PutUint16(buf[0:2], uint16(width))
		binary.BigEndian.PutUint16(buf[2:4], uint16(height))
		buf[4] = uint8(disp.Index)
		if unit.Keyframe {
			buf[5] = 1
		}
		copy(buf[6:], unit.Data)
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write(buf)
	}))
	mux.HandleFunc("/reset", authCheck(func(w http.ResponseWriter, r *http.Request) {
		backend.ResetDiffer()
		w.WriteHeader(http.StatusOK)
	}))
	mux.HandleFunc("/window-at", authCheck(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		px, _ := strconv.Atoi(q.Get("x"))
		py, _ := strconv.Atoi(q.Get("y"))
		info, _ := session.InspectWindowAtPoint(px, py)
		_ = json.NewEncoder(w).Encode(info)
	}))
	mux.HandleFunc("/display-scale", authCheck(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			var req struct {
				DisplayIndex int `json:"display_index"`
				ScalePercent int `json:"scale_percent"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			info, err := session.SetWindowsDisplayScale(req.DisplayIndex, req.ScalePercent)
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(info)
			return
		}
		dispIdx, _ := strconv.Atoi(r.URL.Query().Get("display"))
		info, err := session.GetWindowsDisplayScale(dispIdx)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		_ = json.NewEncoder(w).Encode(info)
	}))

	log.Printf("[worker] desktop session worker listening on %s", addr)
	return http.ListenAndServe(addr, mux)
}

// SessionWorkerBackend runs inside Windows Service (Session 0) and manages a LocalSystem Worker
// spawned inside whichever console session is currently active (surviving logouts, user switches, UAC, lock screens).
type SessionWorkerBackend struct {
	token        string
	addr         string
	httpClient   *http.Client
	probeClient  *http.Client
	streamClient *http.Client

	mu               sync.Mutex
	activeSessID     uint32
	workerProc       windows.Handle
	workerJob        windows.Handle
	displays         []protocol.DisplayInfo
	desktopStatus    string
	h264ProbedOK     bool
	h264EncoderName  string
	h264ProbeMissAt  time.Time
	h264ProbeMissTTL time.Duration
	videoCaps        session.VideoCapabilities
	videoCapsReady   bool
	videoProbeMissAt time.Time
	videoProbeMissTTL time.Duration
	audioCaps        audio.Capabilities
	audioCapsReady   bool
	audioProbeMissAt time.Time
	cancel           context.CancelFunc
}

func NewSessionWorkerBackend() (*SessionWorkerBackend, error) {
	// Pick a free loopback port
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	addr := ln.Addr().String()
	_ = ln.Close()

	ctx, cancel := context.WithCancel(context.Background())
	b := &SessionWorkerBackend{
		token: config.RandomHex(24),
		addr:  addr,
		httpClient: &http.Client{
			Timeout: 3 * time.Second,
			Transport: &http.Transport{
				MaxIdleConns:        16,
				MaxIdleConnsPerHost: 16,
				IdleConnTimeout:     60 * time.Second,
				DisableCompression:  true,
			},
		},
		probeClient: &http.Client{
			Timeout: 12 * time.Second,
		},
		streamClient: &http.Client{
			Timeout: 0, // Long-lived push stream; lifecycle controlled by request context
			Transport: &http.Transport{
				MaxIdleConns:        8,
				MaxIdleConnsPerHost: 8,
				IdleConnTimeout:     60 * time.Second,
				DisableCompression:  true,
			},
		},
		displays:      []protocol.DisplayInfo{{Index: 0, Name: "Connecting Session...", Width: 1280, Height: 720, Primary: true}},
		desktopStatus: "Session 0 (starting worker)",
		cancel:        cancel,
	}
	go b.monitorLoop(ctx)
	return b, nil
}

func (b *SessionWorkerBackend) monitorLoop(ctx context.Context) {
	ticker := time.NewTicker(1 * time.Second)
	defer ticker.Stop()

	b.ensureWorker()
	for {
		select {
		case <-ctx.Done():
			b.killWorker()
			return
		case <-ticker.C:
			b.ensureWorker()
		}
	}
}

func (b *SessionWorkerBackend) ensureWorker() {
	sessIDRaw, _, _ := procWTSGetActiveConsoleSessionId.Call()
	sessID := uint32(sessIDRaw)
	if sessID == 0xFFFFFFFF {
		return
	}

	b.mu.Lock()
	defer b.mu.Unlock()

	alive := false
	if b.workerProc != 0 {
		var code uint32
		if err := windows.GetExitCodeProcess(b.workerProc, &code); err == nil && code == 259 { // STILL_ACTIVE
			alive = true
		}
	}

	if alive && b.activeSessID == sessID {
		return
	}
	b.killWorkerLocked()

	proc, err := spawnWorkerInSession(sessID, b.addr, b.token)
	if err != nil {
		log.Printf("[service] failed to spawn worker in session %d: %v", sessID, err)
		b.desktopStatus = fmt.Sprintf("Session %d spawn pending", sessID)
		return
	}
	if job, jerr := createWorkerKillOnCloseJob(proc); jerr == nil {
		b.workerJob = job
	} else {
		log.Printf("[service] warning: could not assign worker to kill-on-close job object: %v", jerr)
	}
	b.workerProc = proc
	b.activeSessID = sessID
	b.desktopStatus = fmt.Sprintf("Session %d active", sessID)
	b.h264ProbedOK = false
	b.h264EncoderName = ""
	b.h264ProbeMissAt = time.Time{}
	b.h264ProbeMissTTL = 0
	b.videoCapsReady = false
	b.videoProbeMissAt = time.Time{}
	b.videoProbeMissTTL = 0
	b.audioCapsReady = false
	b.audioProbeMissAt = time.Time{}
	log.Printf("[service] spawned LocalSystem desktop worker in console session %d on %s", sessID, b.addr)
}

func (b *SessionWorkerBackend) killWorker() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.killWorkerLocked()
}

func (b *SessionWorkerBackend) killWorkerLocked() {
	if b.workerJob != 0 {
		// Atomically terminates both Session 1 worker AND all child processes (e.g. ffmpeg.exe)
		// so AMD vsrc_amf / DXGI exclusive capture handles are never leaked across restarts or upgrades.
		_ = windows.TerminateJobObject(b.workerJob, 0)
		_ = windows.CloseHandle(b.workerJob)
		b.workerJob = 0
	}
	if b.workerProc != 0 {
		_ = windows.TerminateProcess(b.workerProc, 0)
		_ = windows.CloseHandle(b.workerProc)
		b.workerProc = 0
	}
}

func createWorkerKillOnCloseJob(proc windows.Handle) (windows.Handle, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return 0, fmt.Errorf("CreateJobObject: %w", err)
	}
	var info windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(
		job,
		windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)),
		uint32(unsafe.Sizeof(info)),
	); err != nil {
		_ = windows.CloseHandle(job)
		return 0, fmt.Errorf("SetInformationJobObject: %w", err)
	}
	if err := windows.AssignProcessToJobObject(job, proc); err != nil {
		_ = windows.CloseHandle(job)
		return 0, fmt.Errorf("AssignProcessToJobObject: %w", err)
	}
	return job, nil
}

func spawnWorkerInSession(sessionID uint32, addr, token string) (windows.Handle, error) {
	exePath, err := os.Executable()
	if err != nil {
		return 0, err
	}

	var curToken windows.Token
	if err := windows.OpenProcessToken(windows.CurrentProcess(), windows.TOKEN_ALL_ACCESS, &curToken); err != nil {
		return 0, fmt.Errorf("OpenProcessToken: %w", err)
	}
	defer curToken.Close()

	var dupToken windows.Token
	if err := windows.DuplicateTokenEx(
		curToken,
		windows.MAXIMUM_ALLOWED,
		nil,
		windows.SecurityIdentification,
		windows.TokenPrimary,
		&dupToken,
	); err != nil {
		return 0, fmt.Errorf("DuplicateTokenEx: %w", err)
	}
	defer dupToken.Close()

	if err := windows.SetTokenInformation(
		dupToken,
		tokenSessionIdClass,
		(*byte)(unsafe.Pointer(&sessionID)),
		uint32(unsafe.Sizeof(sessionID)),
	); err != nil {
		return 0, fmt.Errorf("SetTokenInformation(TokenSessionId=%d): %w", sessionID, err)
	}

	cmdLineStr := fmt.Sprintf(`"%s" --worker --worker-addr %s --worker-token %s`, exePath, addr, token)
	cmdLinePtr, err := windows.UTF16PtrFromString(cmdLineStr)
	if err != nil {
		return 0, err
	}
	desktopPtr, _ := windows.UTF16PtrFromString(`winsta0\default`)

	var si windows.StartupInfo
	si.Cb = uint32(unsafe.Sizeof(si))
	si.Desktop = desktopPtr
	var pi windows.ProcessInformation

	r, _, callErr := procCreateProcessAsUserW.Call(
		uintptr(dupToken),
		0,
		uintptr(unsafe.Pointer(cmdLinePtr)),
		0,
		0,
		0,
		uintptr(normalPriorityClass|createNoWindow|createUnicodeEnv),
		0,
		0,
		uintptr(unsafe.Pointer(&si)),
		uintptr(unsafe.Pointer(&pi)),
	)
	if r == 0 {
		return 0, fmt.Errorf("CreateProcessAsUserW: %v", callErr)
	}
	_ = windows.CloseHandle(pi.Thread)
	return pi.Process, nil
}

func (b *SessionWorkerBackend) doReq(method, path string, body io.Reader) (*http.Response, error) {
	req, err := http.NewRequest(method, "http://"+b.addr+path, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("X-Worker-Token", b.token)
	return b.httpClient.Do(req)
}

func (b *SessionWorkerBackend) Displays() []protocol.DisplayInfo {
	resp, err := b.doReq(http.MethodGet, "/status", nil)
	if err == nil {
		defer resp.Body.Close()
		var st struct {
			Displays []protocol.DisplayInfo `json:"displays"`
			Status   string                 `json:"status"`
		}
		if json.NewDecoder(resp.Body).Decode(&st) == nil && len(st.Displays) > 0 {
			b.mu.Lock()
			b.displays = st.Displays
			b.desktopStatus = st.Status
			b.mu.Unlock()
		}
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]protocol.DisplayInfo, len(b.displays))
	copy(out, b.displays)
	return out
}

func (b *SessionWorkerBackend) DesktopStatus() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.desktopStatus
}

func (b *SessionWorkerBackend) CaptureFrame(displayIdx int, quality int, scale float64, forceKeyframe bool) (*protocol.FramePacket, error) {
	forceStr := "0"
	if forceKeyframe {
		forceStr = "1"
	}
	path := fmt.Sprintf("/frame?display=%d&quality=%d&scale=%.2f&force=%s", displayIdx, quality, scale, forceStr)
	resp, err := b.doReq(http.MethodGet, path, nil)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNoContent {
		return nil, nil
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("worker frame status %d", resp.StatusCode)
	}
	data, err := io.ReadAll(resp.Body)
	if err != nil || len(data) < 2 {
		return nil, err
	}
	return protocol.DecodeFrame(data[1:])
}

func (b *SessionWorkerBackend) InjectInput(ev protocol.InputEvent, displayIdx int) error {
	// System-level actions run directly inside the Session 0 LocalSystem Service process
	// where SeTcbPrivilege is guaranteed for SendSAS(FALSE) and WTSQueryUserToken(LockWorkStation)!
	if ev.Kind == "action" {
		switch ev.Action {
		case "ctrl_alt_del":
			return input.SendCtrlAltDel()
		case "lock_screen":
			return input.LockActiveWorkStation()
		}
	}
	payload, _ := json.Marshal(map[string]any{
		"event":       ev,
		"display_idx": displayIdx,
	})
	resp, err := b.doReq(http.MethodPost, "/input", bytes.NewReader(payload))
	if err != nil {
		return err
	}
	_ = resp.Body.Close()
	return nil
}

func (b *SessionWorkerBackend) ReadClipboard() (protocol.ClipboardMsg, error) {
	resp, err := b.doReq(http.MethodGet, "/clipboard", nil)
	if err != nil {
		return protocol.ClipboardMsg{}, err
	}
	defer resp.Body.Close()
	var msg protocol.ClipboardMsg
	if err := json.NewDecoder(resp.Body).Decode(&msg); err != nil {
		return protocol.ClipboardMsg{}, err
	}
	return msg, nil
}

func (b *SessionWorkerBackend) WriteClipboard(msg protocol.ClipboardMsg) error {
	payload, _ := json.Marshal(msg)
	resp, err := b.doReq(http.MethodPost, "/clipboard", bytes.NewReader(payload))
	if err != nil {
		return err
	}
	_ = resp.Body.Close()
	return nil
}

func (b *SessionWorkerBackend) ResetDiffer() {
	if resp, err := b.doReq(http.MethodPost, "/reset", nil); err == nil {
		_ = resp.Body.Close()
	}
}

func (b *SessionWorkerBackend) WindowAtPoint(px, py int) (session.WindowAtPointInfo, error) {
	resp, err := b.doReq(http.MethodGet, fmt.Sprintf("/window-at?x=%d&y=%d", px, py), nil)
	if err != nil {
		return session.WindowAtPointInfo{}, err
	}
	defer resp.Body.Close()
	var info session.WindowAtPointInfo
	if err := json.NewDecoder(resp.Body).Decode(&info); err != nil {
		return session.WindowAtPointInfo{}, err
	}
	return info, nil
}

func (b *SessionWorkerBackend) GetDisplayScale(displayIdx int) (session.DisplayScaleInfo, error) {
	resp, err := b.doReq(http.MethodGet, fmt.Sprintf("/display-scale?display=%d", displayIdx), nil)
	if err != nil {
		return session.DisplayScaleInfo{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return session.DisplayScaleInfo{}, fmt.Errorf("%s", bytes.TrimSpace(body))
	}
	var info session.DisplayScaleInfo
	if err := json.NewDecoder(resp.Body).Decode(&info); err != nil {
		return session.DisplayScaleInfo{}, err
	}
	return info, nil
}

func (b *SessionWorkerBackend) SetDisplayScale(displayIdx int, scalePct int) (session.DisplayScaleInfo, error) {
	payload, _ := json.Marshal(map[string]any{
		"display_index": displayIdx,
		"scale_percent": scalePct,
	})
	resp, err := b.doReq(http.MethodPost, "/display-scale", bytes.NewReader(payload))
	if err != nil {
		return session.DisplayScaleInfo{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return session.DisplayScaleInfo{}, fmt.Errorf("%s", bytes.TrimSpace(body))
	}
	var info session.DisplayScaleInfo
	if err := json.NewDecoder(resp.Body).Decode(&info); err != nil {
		return session.DisplayScaleInfo{}, err
	}
	return info, nil
}

func (b *SessionWorkerBackend) ProbeH264() (bool, string) {
	b.mu.Lock()
	if b.h264ProbedOK && b.h264EncoderName != "" {
		enc := b.h264EncoderName
		b.mu.Unlock()
		return true, enc
	}
	h264TTL := b.h264ProbeMissTTL
	if h264TTL <= 0 {
		h264TTL = 15 * time.Second
	}
	if !b.h264ProbeMissAt.IsZero() && time.Since(b.h264ProbeMissAt) < h264TTL {
		b.mu.Unlock()
		return false, ""
	}
	b.mu.Unlock()

	req, err := http.NewRequest(http.MethodGet, "http://"+b.addr+"/h264/probe", nil)
	if err != nil {
		return false, ""
	}
	req.Header.Set("X-Worker-Token", b.token)
	resp, err := b.probeClient.Do(req)
	if err != nil {
		b.mu.Lock()
		// Worker may still be booting right after service restart: retry quickly (1.5s) instead of 15s!
		b.h264ProbeMissAt = time.Now()
		b.h264ProbeMissTTL = 1500 * time.Millisecond
		b.mu.Unlock()
		return false, ""
	}
	defer resp.Body.Close()

	var res struct {
		Available bool   `json:"available"`
		Encoder   string `json:"encoder"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&res); err != nil || !res.Available || res.Encoder == "" {
		b.mu.Lock()
		b.h264ProbeMissAt = time.Now()
		b.h264ProbeMissTTL = 15 * time.Second
		b.mu.Unlock()
		return false, ""
	}

	b.mu.Lock()
	b.h264ProbedOK = true
	b.h264EncoderName = res.Encoder
	b.h264ProbeMissAt = time.Time{}
	b.h264ProbeMissTTL = 0
	b.mu.Unlock()
	return true, res.Encoder
}

func (b *SessionWorkerBackend) CaptureH264(sessionID string, displayIdx int, scale float64, maxFPS int, bitrateKbps int, forceKeyframe bool) (*session.H264Packet, error) {
	forceStr := "0"
	if forceKeyframe {
		forceStr = "1"
	}
	path := fmt.Sprintf("/h264/frame?sid=%s&display=%d&scale=%.3f&fps=%d&bitrate=%d&force=%s",
		sessionID, displayIdx, scale, maxFPS, bitrateKbps, forceStr)
	resp, err := b.doReq(http.MethodGet, path, nil)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNoContent {
		return nil, nil
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("worker h264 status %d", resp.StatusCode)
	}
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if len(data) <= 6 {
		return nil, nil
	}
	return &session.H264Packet{
		Width:    binary.BigEndian.Uint16(data[0:2]),
		Height:   binary.BigEndian.Uint16(data[2:4]),
		Display:  data[4],
		Keyframe: (data[5] & 1) != 0,
		Data:     data[6:],
	}, nil
}

func (b *SessionWorkerBackend) StopH264(sessionID string) {
	if resp, err := b.doReq(http.MethodPost, "/h264/stop?sid="+sessionID, nil); err == nil {
		_ = resp.Body.Close()
	}
}

func (b *SessionWorkerBackend) ProbeVideo() session.VideoCapabilities {
	b.mu.Lock()
	if b.videoCapsReady {
		caps := b.videoCaps
		b.mu.Unlock()
		return caps
	}
	videoTTL := b.videoProbeMissTTL
	if videoTTL <= 0 {
		videoTTL = 15 * time.Second
	}
	if !b.videoProbeMissAt.IsZero() && time.Since(b.videoProbeMissAt) < videoTTL {
		b.mu.Unlock()
		return session.VideoCapabilities{}
	}
	b.mu.Unlock()

	req, err := http.NewRequest(http.MethodGet, "http://"+b.addr+"/video/probe", nil)
	if err != nil {
		return session.VideoCapabilities{}
	}
	req.Header.Set("X-Worker-Token", b.token)
	resp, err := b.probeClient.Do(req)
	if err != nil {
		b.mu.Lock()
		// Transient dial refusal while Session 1 desktop worker starts up: re-probe in 1.5s, never 15s!
		b.videoProbeMissAt = time.Now()
		b.videoProbeMissTTL = 1500 * time.Millisecond
		b.mu.Unlock()
		return session.VideoCapabilities{}
	}
	defer resp.Body.Close()

	var caps session.VideoCapabilities
	if err := json.NewDecoder(resp.Body).Decode(&caps); err != nil {
		b.mu.Lock()
		b.videoProbeMissAt = time.Now()
		b.videoProbeMissTTL = 2 * time.Second
		b.mu.Unlock()
		return session.VideoCapabilities{}
	}

	b.mu.Lock()
	b.videoCaps = caps
	b.videoCapsReady = caps.H264OK
	if caps.H264OK {
		b.h264ProbedOK = true
		b.h264EncoderName = caps.H264Enc
		b.videoProbeMissAt = time.Time{}
		b.videoProbeMissTTL = 0
	} else {
		b.videoProbeMissAt = time.Now()
		b.videoProbeMissTTL = 15 * time.Second
	}
	b.mu.Unlock()
	return caps
}

func (b *SessionWorkerBackend) StreamVideo(
	ctx context.Context,
	sessionID string,
	displayIdx int,
	scale float64,
	maxFPS int,
	bitrateKbps int,
	preferHEVC bool,
	onPacket func(*session.VideoPacket) error,
) error {
	hevcFlag := "0"
	if preferHEVC {
		hevcFlag = "1"
	}
	reqURL := fmt.Sprintf("http://%s/video/stream?sid=%s&display=%d&scale=%.3f&fps=%d&bitrate=%d&hevc=%s",
		b.addr, sessionID, displayIdx, scale, maxFPS, bitrateKbps, hevcFlag)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("X-Worker-Token", b.token)
	resp, err := b.streamClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 256))
		return fmt.Errorf("worker video stream status %d: %s", resp.StatusCode, bytes.TrimSpace(msg))
	}

	lenBuf := make([]byte, 4)
	for {
		if _, err := io.ReadFull(resp.Body, lenBuf); err != nil {
			return err
		}
		frameLen := int(binary.BigEndian.Uint32(lenBuf))
		if frameLen < 6 || frameLen > 16*1024*1024 {
			return fmt.Errorf("invalid video frame length: %d", frameLen)
		}
		buf := make([]byte, frameLen)
		if _, err := io.ReadFull(resp.Body, buf); err != nil {
			return err
		}
		pkt := &session.VideoPacket{
			Width:    binary.BigEndian.Uint16(buf[0:2]),
			Height:   binary.BigEndian.Uint16(buf[2:4]),
			Display:  buf[4],
			Keyframe: (buf[5] & 1) != 0,
			HEVC:     (buf[5] & 2) != 0,
			Data:     buf[6:],
		}
		if err := onPacket(pkt); err != nil {
			return err
		}
	}
}

func (b *SessionWorkerBackend) ProbeAudio() audio.Capabilities {
	b.mu.Lock()
	if b.audioCapsReady {
		caps := b.audioCaps
		b.mu.Unlock()
		return caps
	}
	if !b.audioProbeMissAt.IsZero() && time.Since(b.audioProbeMissAt) < 15*time.Second {
		b.mu.Unlock()
		return audio.Capabilities{}
	}
	b.mu.Unlock()

	req, err := http.NewRequest(http.MethodGet, "http://"+b.addr+"/audio/probe", nil)
	if err != nil {
		return audio.Capabilities{}
	}
	req.Header.Set("X-Worker-Token", b.token)
	resp, err := b.probeClient.Do(req)
	if err != nil {
		b.mu.Lock()
		b.audioProbeMissAt = time.Now()
		b.mu.Unlock()
		return audio.Capabilities{}
	}
	defer resp.Body.Close()

	var caps audio.Capabilities
	if err := json.NewDecoder(resp.Body).Decode(&caps); err != nil {
		b.mu.Lock()
		b.audioProbeMissAt = time.Now()
		b.mu.Unlock()
		return audio.Capabilities{}
	}

	b.mu.Lock()
	b.audioCaps = caps
	b.audioCapsReady = caps.Available
	if caps.Available {
		b.audioProbeMissAt = time.Time{}
	} else {
		b.audioProbeMissAt = time.Now()
	}
	b.mu.Unlock()
	return caps
}

func (b *SessionWorkerBackend) StreamAudio(
	ctx context.Context,
	sessionID string,
	preferAAC bool,
	muteRemoteSpeaker bool,
	onPacket func(*protocol.AudioPacket) error,
) error {
	aacFlag := "0"
	if preferAAC {
		aacFlag = "1"
	}
	muteFlag := "0"
	if muteRemoteSpeaker {
		muteFlag = "1"
	}
	reqURL := fmt.Sprintf("http://%s/audio/stream?sid=%s&aac=%s&mute=%s",
		b.addr, sessionID, aacFlag, muteFlag)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("X-Worker-Token", b.token)
	resp, err := b.streamClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 256))
		return fmt.Errorf("worker audio stream status %d: %s", resp.StatusCode, bytes.TrimSpace(msg))
	}

	lenBuf := make([]byte, 4)
	for {
		if _, err := io.ReadFull(resp.Body, lenBuf); err != nil {
			return err
		}
		frameLen := int(binary.BigEndian.Uint32(lenBuf))
		if frameLen < 4 || frameLen > 1024*1024 {
			return fmt.Errorf("invalid audio frame length: %d", frameLen)
		}
		buf := make([]byte, frameLen)
		if _, err := io.ReadFull(resp.Body, buf); err != nil {
			return err
		}
		pkt := &protocol.AudioPacket{
			Codec:      buf[0],
			Channels:   buf[1],
			SampleRate: uint32(binary.BigEndian.Uint16(buf[2:4])) * 100,
			Data:       buf[4:],
		}
		if err := onPacket(pkt); err != nil {
			return err
		}
	}
}

var _ session.H264EncoderBackend = (*SessionWorkerBackend)(nil)
var _ session.VideoStreamBackend = (*SessionWorkerBackend)(nil)
var _ session.AudioStreamBackend = (*SessionWorkerBackend)(nil)

func (b *SessionWorkerBackend) Close() error {
	b.cancel()
	b.killWorker()
	return nil
}
