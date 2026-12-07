package session

import (
	"sync/atomic"
	"testing"
	"time"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

type stubBackend struct {
	status   string
	displays []protocol.DisplayInfo
}

func (s *stubBackend) Displays() []protocol.DisplayInfo { return s.displays }
func (s *stubBackend) DesktopStatus() string            { return s.status }
func (s *stubBackend) CaptureFrame(int, int, float64, bool) (*protocol.FramePacket, error) {
	return nil, nil
}
func (s *stubBackend) InjectInput(protocol.InputEvent, int) error         { return nil }
func (s *stubBackend) ReadClipboard() (protocol.ClipboardMsg, error)      { return protocol.ClipboardMsg{}, nil }
func (s *stubBackend) WriteClipboard(protocol.ClipboardMsg) error         { return nil }
func (s *stubBackend) ResetDiffer()                                       {}
func (s *stubBackend) Close() error                                       { return nil }

type stubTransport struct {
	closed atomic.Bool
}

func (t *stubTransport) ReadMessage(time.Duration) (bool, []byte, error) { return false, nil, nil }
func (t *stubTransport) WriteText([]byte) error                          { return nil }
func (t *stubTransport) WriteBinary([]byte) error                        { return nil }
func (t *stubTransport) Close() error                                    { t.closed.Store(true); return nil }

func TestDesktopExclusiveTakeover(t *testing.T) {
	// Reset global registry before & after test
	activeDesktopMu.Lock()
	activeDesktopSession = nil
	activeDesktopMu.Unlock()
	defer func() {
		activeDesktopMu.Lock()
		activeDesktopSession = nil
		activeDesktopMu.Unlock()
	}()

	desktop := &stubBackend{
		status:   "interactive",
		displays: []protocol.DisplayInfo{{Index: 0, Name: "DISPLAY1", Width: 1920, Height: 1080}},
	}
	tr1 := &stubTransport{}
	tr2 := &stubTransport{}

	h1 := &Handler{transport: tr1, backend: desktop, done: make(chan struct{})}
	h2 := &Handler{transport: tr2, backend: desktop, done: make(chan struct{})}

	if prev := h1.claimDesktopExclusivity(); prev != nil {
		t.Fatalf("expected no previous session for h1, got %v", prev)
	}
	prev := h2.claimDesktopExclusivity()
	if prev != h1 {
		t.Fatalf("expected h2 to displace h1, got %v", prev)
	}

	// Cleaning up displaced h1 must NOT release h2's active ownership
	h1.cleanup()
	if !tr1.closed.Load() {
		t.Fatal("expected h1 transport closed after cleanup")
	}
	activeDesktopMu.Lock()
	cur := activeDesktopSession
	activeDesktopMu.Unlock()
	if cur != h2 {
		t.Fatalf("expected h2 to remain active owner after h1 cleanup, got %v", cur)
	}

	h2.cleanup()
	activeDesktopMu.Lock()
	cur = activeDesktopSession
	activeDesktopMu.Unlock()
	if cur != nil {
		t.Fatalf("expected nil active owner after h2 cleanup, got %v", cur)
	}
}

func TestHeadlessAllowsConcurrentSessions(t *testing.T) {
	activeDesktopMu.Lock()
	activeDesktopSession = nil
	activeDesktopMu.Unlock()

	headless := &stubBackend{
		status:   "headless (CLI + 文件模式，无图形桌面)",
		displays: []protocol.DisplayInfo{{Index: 0, Name: "headless", Width: 1280, Height: 720}},
	}
	h1 := &Handler{transport: &stubTransport{}, backend: headless, done: make(chan struct{})}
	h2 := &Handler{transport: &stubTransport{}, backend: headless, done: make(chan struct{})}

	if !h1.isHeadlessHost() {
		t.Fatal("expected headless host detection to return true")
	}
	if prev := h1.claimDesktopExclusivity(); prev != nil {
		t.Fatalf("headless h1 should not claim exclusivity")
	}
	if prev := h2.claimDesktopExclusivity(); prev != nil {
		t.Fatalf("headless h2 should not displace h1")
	}
}
