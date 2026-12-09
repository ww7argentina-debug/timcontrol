package relay

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/wangcontrol/wangcontrol/pkg/protocol"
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

func TestRelayPrefersLoopbackOverDuplicateSelf(t *testing.T) {
	srv := NewServer("test-relay-secret")
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

	// 1. Co-located agent registers via loopback (127.0.0.1)
	loopWS, _, err := websocket.DefaultDialer.Dial(wsBase+"/ws/agent", nil)
	if err != nil {
		t.Fatalf("loopback dial: %v", err)
	}
	defer loopWS.Close()

	regMsg := protocol.RelayEnvelope{
		Type:        "register",
		RelaySecret: "test-relay-secret",
		Device: &protocol.DeviceInfo{
			ID:          "tc-sg-relay",
			Name:        "sg-amd1",
			Group:       "Overseas VPS",
			OS:          "linux",
			Arch:        "amd64",
			IsRelayHost: true,
		},
	}
	if err := loopWS.WriteJSON(regMsg); err != nil {
		t.Fatalf("loopback register: %v", err)
	}
	var resp protocol.RelayEnvelope
	if err := loopWS.ReadJSON(&resp); err != nil || resp.Type != "registered" {
		t.Fatalf("loopback expected registered, got %+v err=%v", resp, err)
	}

	// 2. Duplicate public self-connection arrives with same device ID (non-loopback IP)
	pubHeaders := http.Header{"X-Forwarded-For": []string{"161.118.211.98"}}
	pubWS, _, err := websocket.DefaultDialer.Dial(wsBase+"/ws/agent", pubHeaders)
	if err != nil {
		t.Fatalf("public dial: %v", err)
	}
	defer pubWS.Close()

	if err := pubWS.WriteJSON(regMsg); err != nil {
		t.Fatalf("public register: %v", err)
	}
	var pubResp protocol.RelayEnvelope
	if err := pubWS.ReadJSON(&pubResp); err != nil {
		t.Fatalf("public read resp: %v", err)
	}
	if pubResp.Type != "error" || pubResp.Error != "duplicate_self_relay" {
		t.Fatalf("expected duplicate_self_relay rejection, got %+v", pubResp)
	}

	// 3. Original loopback connection must still be active and healthy
	devs := srv.snapshotDevices()
	if len(devs) != 1 || !devs[0].Online || devs[0].PublicIP != "127.0.0.1" {
		t.Fatalf("expected loopback registration to stay online, got %+v", devs)
	}
}

func TestRelayDeleteDevice(t *testing.T) {
	srv := NewServer("test-relay-secret")
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")
	agWS, _, err := websocket.DefaultDialer.Dial(wsBase+"/ws/agent", nil)
	if err != nil {
		t.Fatalf("agent dial: %v", err)
	}
	defer agWS.Close()

	if err := agWS.WriteJSON(protocol.RelayEnvelope{
		Type:        "register",
		RelaySecret: "test-relay-secret",
		Device: &protocol.DeviceInfo{
			ID:   "dev-yl-01",
			Name: "YL",
			OS:   "linux",
		},
	}); err != nil {
		t.Fatalf("register write: %v", err)
	}
	var regResp protocol.RelayEnvelope
	if err := agWS.ReadJSON(&regResp); err != nil || regResp.Type != "registered" {
		t.Fatalf("expected registered, got %+v err=%v", regResp, err)
	}

	// Unauthorized DELETE must fail
	reqUnauth, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/devices?id=dev-yl-01", nil)
	respUnauth, err := http.DefaultClient.Do(reqUnauth)
	if err != nil {
		t.Fatalf("unauth delete req: %v", err)
	}
	respUnauth.Body.Close()
	if respUnauth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", respUnauth.StatusCode)
	}

	// Authorized DELETE purges device record and closes agent socket
	reqDel, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/devices?id=dev-yl-01", nil)
	reqDel.Header.Set("Authorization", "Bearer test-relay-secret")
	respDel, err := http.DefaultClient.Do(reqDel)
	if err != nil {
		t.Fatalf("delete req: %v", err)
	}
	respDel.Body.Close()
	if respDel.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", respDel.StatusCode)
	}

	if devs := srv.snapshotDevices(); len(devs) != 0 {
		t.Fatalf("expected 0 devices after delete, got %+v", devs)
	}
}
