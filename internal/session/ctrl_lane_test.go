package session

import (
	"encoding/json"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/wangcontrol/wangcontrol/pkg/config"
	"github.com/wangcontrol/wangcontrol/pkg/crypto"
	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

type pipeMsg struct {
	isBin bool
	data  []byte
}

type pipeEnd struct {
	in      chan pipeMsg
	out     chan pipeMsg
	peerEnd *pipeEnd
	closed  atomic.Bool
	closeCh chan struct{}
	once    sync.Once
}

func newPipeTransportPair() (*pipeEnd, *pipeEnd) {
	a2b := make(chan pipeMsg, 64)
	b2a := make(chan pipeMsg, 64)
	a := &pipeEnd{in: b2a, out: a2b, closeCh: make(chan struct{})}
	b := &pipeEnd{in: a2b, out: b2a, closeCh: make(chan struct{})}
	a.peerEnd = b
	b.peerEnd = a
	return a, b
}

func (p *pipeEnd) ReadMessage(timeout time.Duration) (bool, []byte, error) {
	if timeout > 0 {
		timer := time.NewTimer(timeout)
		defer timer.Stop()
		select {
		case msg := <-p.in:
			return msg.isBin, msg.data, nil
		case <-p.closeCh:
			return false, nil, errors.New("pipe closed")
		case <-p.peerEnd.closeCh:
			return false, nil, errors.New("peer closed")
		case <-timer.C:
			return false, nil, errors.New("read timeout")
		}
	}
	select {
	case msg := <-p.in:
		return msg.isBin, msg.data, nil
	case <-p.closeCh:
		return false, nil, errors.New("pipe closed")
	case <-p.peerEnd.closeCh:
		return false, nil, errors.New("peer closed")
	}
}

func (p *pipeEnd) write(isBin bool, data []byte) error {
	if p.closed.Load() || p.peerEnd.closed.Load() {
		return errors.New("pipe closed")
	}
	cp := make([]byte, len(data))
	copy(cp, data)
	select {
	case p.out <- pipeMsg{isBin: isBin, data: cp}:
		return nil
	case <-p.closeCh:
		return errors.New("pipe closed")
	case <-p.peerEnd.closeCh:
		return errors.New("peer closed")
	}
}

func (p *pipeEnd) WriteText(data []byte) error   { return p.write(false, data) }
func (p *pipeEnd) WriteBinary(data []byte) error { return p.write(true, data) }
func (p *pipeEnd) Close() error {
	p.once.Do(func() {
		p.closed.Store(true)
		close(p.closeCh)
	})
	return nil
}

type fakeDesktopBackend struct {
	releaseAllCalls atomic.Int32
}

func (f *fakeDesktopBackend) Displays() []protocol.DisplayInfo {
	return []protocol.DisplayInfo{{Index: 0, Name: "TEST", Width: 1920, Height: 1080, RefreshRate: 60, Primary: true}}
}
func (f *fakeDesktopBackend) DesktopStatus() string { return "headless (test)" }
func (f *fakeDesktopBackend) CaptureFrame(int, int, float64, bool) (*protocol.FramePacket, error) {
	return nil, nil
}
func (f *fakeDesktopBackend) InjectInput(ev protocol.InputEvent, _ int) error {
	if ev.Kind == "action" && ev.Action == "release_all" {
		f.releaseAllCalls.Add(1)
	}
	return nil
}
func (f *fakeDesktopBackend) ReadClipboard() (protocol.ClipboardMsg, error) {
	return protocol.ClipboardMsg{}, nil
}
func (f *fakeDesktopBackend) WriteClipboard(protocol.ClipboardMsg) error { return nil }
func (f *fakeDesktopBackend) ResetDiffer()                               {}
func (f *fakeDesktopBackend) Close() error                               { return nil }

func encodeJSONFrame(msgType byte, v any) []byte {
	body, _ := json.Marshal(v)
	out := make([]byte, 1+len(body))
	out[0] = msgType
	copy(out[1:], body)
	return out
}

func readUntilMsgType(t *testing.T, tr *pipeEnd, c *crypto.SessionCipher, want byte, timeout time.Duration) []byte {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		rem := time.Until(deadline)
		if rem <= 0 {
			t.Fatalf("timed out waiting for msgType=0x%02x", want)
		}
		isBin, raw, err := tr.ReadMessage(rem)
		if err != nil || !isBin {
			t.Fatalf("read msgType=0x%02x failed: err=%v isBin=%v", want, err, isBin)
		}
		pt, err := c.Decrypt(raw)
		if err != nil {
			t.Fatalf("decrypt failed: %v", err)
		}
		if len(pt) > 0 && pt[0] == want {
			return pt[1:]
		}
	}
}

func TestDualLaneCtrlAttachAndSeamlessFallback(t *testing.T) {
	const secret = "test-dual-lane-secret-0123456789"
	cfg := &config.AgentConfig{
		DeviceID:     "test-device",
		DeviceName:   "TestHost",
		AccessSecret: secret,
	}
	be := &fakeDesktopBackend{}

	// 1. Establish primary E2EE session
	agentPrimary, clientPrimary := newPipeTransportPair()
	hPrimary := NewHandler(agentPrimary, cfg, be, "Direct")
	primaryDone := make(chan struct{})
	go func() {
		defer close(primaryDone)
		hPrimary.Run()
	}()
	defer func() {
		_ = clientPrimary.Close()
		select {
		case <-primaryDone:
		case <-time.After(2 * time.Second):
			t.Errorf("primary handler did not exit cleanly")
		}
	}()

	initMsg, clientState, err := crypto.ClientHandshakeInit(secret)
	if err != nil {
		t.Fatalf("ClientHandshakeInit: %v", err)
	}
	initBytes, _ := json.Marshal(initMsg)
	if err := clientPrimary.WriteText(initBytes); err != nil {
		t.Fatalf("write AuthInit: %v", err)
	}
	isBin, respRaw, err := clientPrimary.ReadMessage(2 * time.Second)
	if err != nil || isBin {
		t.Fatalf("read AuthResp: err=%v isBin=%v", err, isBin)
	}
	var authResp protocol.AuthResp
	if err := json.Unmarshal(respRaw, &authResp); err != nil {
		t.Fatalf("unmarshal AuthResp: %v", err)
	}
	clientCipher, err := crypto.ClientHandshakeFinish(clientState, &authResp)
	if err != nil {
		t.Fatalf("ClientHandshakeFinish: %v", err)
	}

	// Read encrypted HostInfo and extract one-time ctrl_token
	isBin, hostRaw, err := clientPrimary.ReadMessage(2 * time.Second)
	if err != nil || !isBin {
		t.Fatalf("read HostInfo: err=%v isBin=%v", err, isBin)
	}
	hostPT, err := clientCipher.Decrypt(hostRaw)
	if err != nil {
		t.Fatalf("decrypt HostInfo: %v", err)
	}
	if len(hostPT) < 2 || hostPT[0] != protocol.MsgHostInfo {
		t.Fatalf("expected MsgHostInfo, got type=%d", hostPT[0])
	}
	var hostInfo protocol.HostInfo
	if err := json.Unmarshal(hostPT[1:], &hostInfo); err != nil {
		t.Fatalf("unmarshal HostInfo: %v", err)
	}
	if len(hostInfo.CtrlToken) < 32 {
		t.Fatalf("expected non-empty ctrl_token in HostInfo, got %q", hostInfo.CtrlToken)
	}

	// 2. Attach secondary priority control lane using single-use token
	agentCtrl, clientCtrl := newPipeTransportPair()
	hCtrl := NewHandler(agentCtrl, cfg, be, "Direct")
	ctrlDone := make(chan struct{})
	go func() {
		defer close(ctrlDone)
		hCtrl.Run()
	}()

	attachReq, _ := json.Marshal(map[string]string{"type": "ctrl_attach", "token": hostInfo.CtrlToken})
	if err := clientCtrl.WriteText(attachReq); err != nil {
		t.Fatalf("write ctrl_attach: %v", err)
	}
	isBin, attachRespRaw, err := clientCtrl.ReadMessage(2 * time.Second)
	if err != nil || isBin {
		t.Fatalf("read ctrl_attached: err=%v isBin=%v", err, isBin)
	}
	var attachResp struct {
		Type string `json:"type"`
		OK   bool   `json:"ok"`
	}
	if err := json.Unmarshal(attachRespRaw, &attachResp); err != nil || attachResp.Type != "ctrl_attached" || !attachResp.OK {
		t.Fatalf("unexpected ctrl_attached response: %s", string(attachRespRaw))
	}

	// 3. Reusing the single-use ctrl_token must be rejected cleanly
	agentReplay, clientReplay := newPipeTransportPair()
	hReplay := NewHandler(agentReplay, cfg, be, "Direct")
	replayDone := make(chan struct{})
	go func() {
		defer close(replayDone)
		hReplay.Run()
	}()
	_ = clientReplay.WriteText(attachReq)
	_, replayRaw, err := clientReplay.ReadMessage(2 * time.Second)
	if err != nil {
		t.Fatalf("read replay resp: %v", err)
	}
	var replayResp struct {
		OK bool `json:"ok"`
	}
	if json.Unmarshal(replayRaw, &replayResp) != nil || replayResp.OK {
		t.Fatalf("expected reused ctrl_token to be rejected, got %s", string(replayRaw))
	}
	_ = clientReplay.Close()
	<-replayDone

	// 4. Send encrypted Ping over ctrl lane -> must receive Pong over ctrl lane!
	clientCtrlCipher, err := clientCipher.DeriveSubCipher("ctrl")
	if err != nil {
		t.Fatalf("DeriveSubCipher: %v", err)
	}
	pingPayload := encodeJSONFrame(protocol.MsgPing, map[string]int64{"ts": 123456})
	if err := clientCtrl.WriteBinary(clientCtrlCipher.Encrypt(pingPayload)); err != nil {
		t.Fatalf("write ctrl ping: %v", err)
	}
	pongPayload := readUntilMsgType(t, clientCtrl, clientCtrlCipher, protocol.MsgPong, 2*time.Second)
	var pongBody struct {
		TS int64 `json:"ts"`
	}
	if err := json.Unmarshal(pongPayload, &pongBody); err != nil || pongBody.TS != 123456 {
		t.Fatalf("unexpected pong payload: %s", string(pongPayload))
	}

	// 5. Close ctrl lane -> must NOT release_all or tear down primary session, and Ping/Pong falls back to primary!
	_ = clientCtrl.Close()
	select {
	case <-ctrlDone:
	case <-time.After(2 * time.Second):
		t.Fatalf("ctrl lane handler did not exit after close")
	}
	if got := be.releaseAllCalls.Load(); got != 0 {
		t.Fatalf("closing ctrl lane must not invoke release_all on backend, got %d calls", got)
	}

	fallbackPing := encodeJSONFrame(protocol.MsgPing, map[string]int64{"ts": 789012})
	if err := clientPrimary.WriteBinary(clientCipher.Encrypt(fallbackPing)); err != nil {
		t.Fatalf("write fallback ping: %v", err)
	}
	fbPayload := readUntilMsgType(t, clientPrimary, clientCipher, protocol.MsgPong, 2*time.Second)
	var fbBody struct {
		TS int64 `json:"ts"`
	}
	if err := json.Unmarshal(fbPayload, &fbBody); err != nil || fbBody.TS != 789012 {
		t.Fatalf("unexpected fallback pong payload: %s", string(fbPayload))
	}
}
