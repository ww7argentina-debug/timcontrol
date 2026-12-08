package session

import (
	"bytes"
	"io"
	"net"
	"testing"
	"time"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

func TestTunnelManagerRoundTrip(t *testing.T) {
	// Spin up an in-process echo TCP server simulating a remote LAN WebUI (e.g. Unraid / iKuai)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen echo server: %v", err)
	}
	defer ln.Close()

	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = io.Copy(conn, conn)
	}()

	tm := newTunnelManager()
	defer tm.closeAll()

	readyCh := make(chan protocol.TunnelReadyMsg, 1)
	dataCh := make(chan []byte, 4)
	closeCh := make(chan protocol.TunnelCloseMsg, 1)

	tm.open(
		42,
		ln.Addr().String(),
		func(r protocol.TunnelReadyMsg) { readyCh <- r },
		func(id uint32, data []byte) error {
			if id != 42 {
				t.Errorf("unexpected stream id: %d", id)
			}
			cp := make([]byte, len(data))
			copy(cp, data)
			dataCh <- cp
			return nil
		},
		func(c protocol.TunnelCloseMsg) { closeCh <- c },
	)

	select {
	case r := <-readyCh:
		if !r.OK {
			t.Fatalf("expected tunnel ready ok, got error: %s", r.Error)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for tunnel ready")
	}

	payload := []byte("GET / HTTP/1.1\r\nHost: 192.168.1.1\r\n\r\n")
	tm.write(42, payload)

	var got []byte
	deadline := time.After(3 * time.Second)
	for len(got) < len(payload) {
		select {
		case chunk := <-dataCh:
			got = append(got, chunk...)
		case <-deadline:
			t.Fatalf("timed out waiting for echo bytes: got %q", string(got))
		}
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("echo mismatch: got %q want %q", string(got), string(payload))
	}

	tm.closeStream(42)
	select {
	case c := <-closeCh:
		if c.ID != 42 {
			t.Fatalf("unexpected close id %d", c.ID)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for tunnel close")
	}
}
