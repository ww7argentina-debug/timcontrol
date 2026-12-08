package session

import (
	"fmt"
	"net"
	"strings"
	"sync"
	"time"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

const (
	maxConcurrentTunnels = 64
	tunnelReadBufSize    = 32 * 1024
	tunnelWriteQueueCap  = 64
)

type activeTunnelStream struct {
	id      uint32
	conn    net.Conn
	writeCh chan []byte
	closeCh chan struct{}
	once    sync.Once
}

func (s *activeTunnelStream) close() {
	s.once.Do(func() {
		close(s.closeCh)
		_ = s.conn.Close()
	})
}

// tunnelManager multiplexes TCP port-forwarding streams over an authenticated E2EE session,
// enabling one-click access to remote LAN web UIs (Unraid WebUI, iKuai/OpenWrt router, optical modem, Docker apps).
type tunnelManager struct {
	mu      sync.Mutex
	streams map[uint32]*activeTunnelStream
	closed  bool
}

func newTunnelManager() *tunnelManager {
	return &tunnelManager{
		streams: make(map[uint32]*activeTunnelStream),
	}
}

func (tm *tunnelManager) open(
	id uint32,
	target string,
	sendReady func(protocol.TunnelReadyMsg),
	sendData func(id uint32, data []byte) error,
	sendClose func(protocol.TunnelCloseMsg),
) {
	target = strings.TrimSpace(target)
	host, port, err := net.SplitHostPort(target)
	if err != nil || host == "" || port == "" {
		sendReady(protocol.TunnelReadyMsg{ID: id, OK: false, Error: "目标地址格式无效（应为 IP:端口）"})
		return
	}

	tm.mu.Lock()
	if tm.closed {
		tm.mu.Unlock()
		sendReady(protocol.TunnelReadyMsg{ID: id, OK: false, Error: "会话已关闭"})
		return
	}
	if len(tm.streams) >= maxConcurrentTunnels {
		tm.mu.Unlock()
		sendReady(protocol.TunnelReadyMsg{ID: id, OK: false, Error: "并发穿透连接数已达上限"})
		return
	}
	tm.mu.Unlock()

	conn, err := net.DialTimeout("tcp", net.JoinHostPort(host, port), 8*time.Second)
	if err != nil {
		sendReady(protocol.TunnelReadyMsg{ID: id, OK: false, Error: fmt.Sprintf("连接 %s 失败: %v", target, err)})
		return
	}
	if tc, ok := conn.(*net.TCPConn); ok {
		_ = tc.SetNoDelay(true)
	}

	st := &activeTunnelStream{
		id:      id,
		conn:    conn,
		writeCh: make(chan []byte, tunnelWriteQueueCap),
		closeCh: make(chan struct{}),
	}

	tm.mu.Lock()
	if tm.closed {
		tm.mu.Unlock()
		st.close()
		sendReady(protocol.TunnelReadyMsg{ID: id, OK: false, Error: "会话已关闭"})
		return
	}
	if old := tm.streams[id]; old != nil {
		old.close()
	}
	tm.streams[id] = st
	tm.mu.Unlock()

	sendReady(protocol.TunnelReadyMsg{ID: id, OK: true})

	// Dedicated writer goroutine so slow remote LAN targets never stall the main E2EE readLoop
	go func() {
		defer st.close()
		for {
			select {
			case <-st.closeCh:
				return
			case chunk := <-st.writeCh:
				if len(chunk) == 0 {
					continue
				}
				_ = conn.SetWriteDeadline(time.Now().Add(30 * time.Second))
				if _, err := conn.Write(chunk); err != nil {
					return
				}
			}
		}
	}()

	// Dedicated reader goroutine forwarding remote TCP bytes -> E2EE client
	go func() {
		defer func() {
			tm.remove(id, st)
			st.close()
			sendClose(protocol.TunnelCloseMsg{ID: id, Reason: "eof"})
		}()
		buf := make([]byte, tunnelReadBufSize)
		for {
			n, err := conn.Read(buf)
			if n > 0 {
				if sendErr := sendData(id, buf[:n]); sendErr != nil {
					return
				}
			}
			if err != nil {
				return
			}
		}
	}()
}

func (tm *tunnelManager) write(id uint32, data []byte) {
	if len(data) == 0 {
		return
	}
	tm.mu.Lock()
	st := tm.streams[id]
	tm.mu.Unlock()
	if st == nil {
		return
	}
	cp := make([]byte, len(data))
	copy(cp, data)
	select {
	case st.writeCh <- cp:
	case <-st.closeCh:
	default:
		// Writer queue saturated: close sluggish stream cleanly rather than deadlocking session
		tm.remove(id, st)
		st.close()
	}
}

func (tm *tunnelManager) closeStream(id uint32) {
	tm.mu.Lock()
	st := tm.streams[id]
	if st != nil {
		delete(tm.streams, id)
	}
	tm.mu.Unlock()
	if st != nil {
		st.close()
	}
}

func (tm *tunnelManager) remove(id uint32, target *activeTunnelStream) {
	tm.mu.Lock()
	if tm.streams[id] == target {
		delete(tm.streams, id)
	}
	tm.mu.Unlock()
}

func (tm *tunnelManager) closeAll() {
	tm.mu.Lock()
	tm.closed = true
	all := make([]*activeTunnelStream, 0, len(tm.streams))
	for id, st := range tm.streams {
		all = append(all, st)
		delete(tm.streams, id)
	}
	tm.mu.Unlock()
	for _, st := range all {
		st.close()
	}
}
