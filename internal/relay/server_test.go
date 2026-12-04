package relay

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/timcontrol/timcontrol/pkg/protocol"
)

func TestRelayRegisterAndTunnelBridge(t *testing.T) {
	srv := NewServer("test-relay-secret")
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

	// 1. Agent connects and registers
	agWS, _, err := websocket.DefaultDialer.Dial(wsBase+"/ws/agent", nil)
	if err != nil {
		t.Fatalf("agent dial: %v", err)
	}
	defer agWS.Close()

	err = agWS.WriteJSON(protocol.RelayEnvelope{
		Type:        "register",
		RelaySecret: "test-relay-secret",
		Device: &protocol.DeviceInfo{
			ID:      "tc-win-vm1",
			Name:    "Unraid-Win11",
			Group:   "Unraid VM",
			OS:      "windows",
			Arch:    "amd64",
			LANIPs:  []string{"192.168.1.50"},
			LANPort: 17890,
		},
	})
	if err != nil {
		t.Fatalf("agent register write: %v", err)
	}
	var regResp protocol.RelayEnvelope
	if err := agWS.ReadJSON(&regResp); err != nil || regResp.Type != "registered" {
		t.Fatalf("unexpected register response: %+v, err=%v", regResp, err)
	}

	// 2. Client subscribes and receives device list
	clWS, _, err := websocket.DefaultDialer.Dial(wsBase+"/ws/client?secret=test-relay-secret", nil)
	if err != nil {
		t.Fatalf("client dial: %v", err)
	}
	defer clWS.Close()

	var listMsg protocol.RelayEnvelope
	if err := clWS.ReadJSON(&listMsg); err != nil || listMsg.Type != "device_list" || len(listMsg.Devices) != 1 {
		t.Fatalf("expected 1 online device, got %+v, err=%v", listMsg, err)
	}

	// 3. Client requests a tunnel
	if err := clWS.WriteJSON(protocol.RelayEnvelope{Type: "open_tunnel", DeviceID: "tc-win-vm1"}); err != nil {
		t.Fatalf("open_tunnel write: %v", err)
	}
	var readyMsg protocol.RelayEnvelope
	for i := 0; i < 5; i++ {
		if err := clWS.ReadJSON(&readyMsg); err != nil {
			t.Fatalf("read tunnel_ready failed: %v", err)
		}
		if readyMsg.Type == "device_list" {
			continue // ignore concurrent broadcast from agent registration
		}
		break
	}
	if readyMsg.Type != "tunnel_ready" || readyMsg.SessionID == "" {
		t.Fatalf("expected tunnel_ready, got %+v", readyMsg)
	}

	// Agent should receive open_tunnel command
	var agCmd protocol.RelayEnvelope
	if err := agWS.ReadJSON(&agCmd); err != nil || agCmd.Type != "open_tunnel" || agCmd.SessionID != readyMsg.SessionID {
		t.Fatalf("expected agent open_tunnel %s, got %+v, err=%v", readyMsg.SessionID, agCmd, err)
	}

	// 4. Both join tunnel and exchange binary data
	tClient, _, err := websocket.DefaultDialer.Dial(wsBase+"/ws/tunnel?sid="+readyMsg.SessionID+"&role=client", nil)
	if err != nil {
		t.Fatalf("tunnel client dial: %v", err)
	}
	defer tClient.Close()

	tAgent, _, err := websocket.DefaultDialer.Dial(wsBase+"/ws/tunnel?sid="+readyMsg.SessionID+"&role=agent", nil)
	if err != nil {
		t.Fatalf("tunnel agent dial: %v", err)
	}
	defer tAgent.Close()

	_ = tClient.SetReadDeadline(time.Now().Add(3 * time.Second))
	_ = tAgent.SetReadDeadline(time.Now().Add(3 * time.Second))

	if err := tClient.WriteMessage(websocket.BinaryMessage, []byte("encrypted-ping")); err != nil {
		t.Fatalf("tunnel client write: %v", err)
	}
	mt, data, err := tAgent.ReadMessage()
	if err != nil || mt != websocket.BinaryMessage || string(data) != "encrypted-ping" {
		t.Fatalf("agent tunnel read failed: mt=%d data=%q err=%v", mt, string(data), err)
	}

	if err := tAgent.WriteMessage(websocket.BinaryMessage, []byte("encrypted-pong")); err != nil {
		t.Fatalf("tunnel agent write: %v", err)
	}
	mt, data, err = tClient.ReadMessage()
	if err != nil || mt != websocket.BinaryMessage || string(data) != "encrypted-pong" {
		t.Fatalf("client tunnel read failed: mt=%d data=%q err=%v", mt, string(data), err)
	}
}
