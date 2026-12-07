package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/wangcontrol/wangcontrol/pkg/config"
	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

type stubAgentBackend struct{}

func (s *stubAgentBackend) Displays() []protocol.DisplayInfo {
	return []protocol.DisplayInfo{{Index: 0, Name: "headless", Width: 1280, Height: 720, Primary: true}}
}
func (s *stubAgentBackend) DesktopStatus() string { return "headless" }
func (s *stubAgentBackend) CaptureFrame(int, int, float64, bool) (*protocol.FramePacket, error) {
	return nil, nil
}
func (s *stubAgentBackend) InjectInput(protocol.InputEvent, int) error { return nil }
func (s *stubAgentBackend) ReadClipboard() (protocol.ClipboardMsg, error) {
	return protocol.ClipboardMsg{}, nil
}
func (s *stubAgentBackend) WriteClipboard(protocol.ClipboardMsg) error { return nil }
func (s *stubAgentBackend) ResetDiffer()                               {}
func (s *stubAgentBackend) Close() error                               { return nil }

func newTestWatchdogAgent() *Agent {
	return NewAgent(&config.AgentConfig{
		DeviceID:   "tc-watchdog-test",
		DeviceName: "watchdog-host",
		Group:      "Overseas VPS",
	}, &stubAgentBackend{})
}

func TestAgentRelayWatchdogDetectsSilentBlackhole(t *testing.T) {
	origPing := agentRelayPingInterval
	origHB := agentRelayHeartbeatInterval
	origRead := agentRelayReadTimeout
	origWrite := agentRelayWriteTimeout
	agentRelayPingInterval = 40 * time.Millisecond
	agentRelayHeartbeatInterval = 80 * time.Millisecond
	agentRelayReadTimeout = 180 * time.Millisecond
	agentRelayWriteTimeout = 200 * time.Millisecond
	t.Cleanup(func() {
		agentRelayPingInterval = origPing
		agentRelayHeartbeatInterval = origHB
		agentRelayReadTimeout = origRead
		agentRelayWriteTimeout = origWrite
	})

	upgrader := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return true }}
	holdDone := make(chan struct{})
	defer close(holdDone)

	// Blackhole relay: completes registration, then NEVER reads pings or sends pongs
	// (simulates dynamic-IP VPS silently rotating its IP without sending TCP RST).
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		var reg protocol.RelayEnvelope
		if err := ws.ReadJSON(&reg); err != nil {
			return
		}
		_ = ws.WriteJSON(protocol.RelayEnvelope{Type: "registered", DeviceID: "tc-watchdog-test"})
		<-holdDone
	}))
	defer srv.Close()

	wsBase := "ws" + strings.TrimPrefix(srv.URL, "http")
	ag := newTestWatchdogAgent()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	start := time.Now()
	registered, err := ag.connectRelayOnce(ctx, config.RelayEndpoint{URL: wsBase, Secret: "sec"})
	elapsed := time.Since(start)

	if !registered {
		t.Fatalf("expected agent to register before timing out, err=%v", err)
	}
	if err == nil {
		t.Fatalf("expected read-deadline timeout error on silent blackhole relay")
	}
	if elapsed < 120*time.Millisecond || elapsed > 1200*time.Millisecond {
		t.Fatalf("expected watchdog disconnect near 180ms, got %v (err=%v)", elapsed, err)
	}
}

func TestAgentRelayWatchdogStaysAliveWithPongs(t *testing.T) {
	origPing := agentRelayPingInterval
	origHB := agentRelayHeartbeatInterval
	origRead := agentRelayReadTimeout
	origWrite := agentRelayWriteTimeout
	agentRelayPingInterval = 40 * time.Millisecond
	agentRelayHeartbeatInterval = 80 * time.Millisecond
	agentRelayReadTimeout = 180 * time.Millisecond
	agentRelayWriteTimeout = 200 * time.Millisecond
	t.Cleanup(func() {
		agentRelayPingInterval = origPing
		agentRelayHeartbeatInterval = origHB
		agentRelayReadTimeout = origRead
		agentRelayWriteTimeout = origWrite
	})

	upgrader := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return true }}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		var reg protocol.RelayEnvelope
		if err := ws.ReadJSON(&reg); err != nil {
			return
		}
		_ = ws.WriteJSON(protocol.RelayEnvelope{Type: "registered", DeviceID: "tc-watchdog-test"})
		// Drain incoming messages so gorilla/websocket's default PingHandler sends Pongs!
		for {
			if _, _, err := ws.ReadMessage(); err != nil {
				return
			}
		}
	}))
	defer srv.Close()

	wsBase := "ws" + strings.TrimPrefix(srv.URL, "http")
	ag := newTestWatchdogAgent()

	// Must survive well past 2.5x agentRelayReadTimeout (450ms > 180ms) while relay pongs!
	ctx, cancel := context.WithTimeout(context.Background(), 480*time.Millisecond)
	defer cancel()

	start := time.Now()
	registered, _ := ag.connectRelayOnce(ctx, config.RelayEndpoint{URL: wsBase, Secret: "sec"})
	elapsed := time.Since(start)

	if !registered {
		t.Fatalf("expected agent to stay registered while receiving pongs")
	}
	if elapsed < 400*time.Millisecond {
		t.Fatalf("watchdog falsely disconnected healthy relay after only %v", elapsed)
	}
}
