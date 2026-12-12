package session

import (
	"encoding/binary"
	"errors"
	"net"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// Transport abstracts message-oriented transports (Direct LAN WS, IPv6 WS, VPS Relay WS, or WebRTC P2P DataChannel).
type Transport interface {
	ReadMessage(timeout time.Duration) (isBinary bool, data []byte, err error)
	WriteText(data []byte) error
	WriteBinary(data []byte) error
	Close() error
}

// WSTransport adapts *websocket.Conn to Transport.
type WSTransport struct {
	ws      *websocket.Conn
	writeMu sync.Mutex
}

func NewWSTransport(ws *websocket.Conn) *WSTransport {
	ws.SetReadLimit(32 * 1024 * 1024)
	if tc, ok := ws.UnderlyingConn().(*net.TCPConn); ok {
		_ = tc.SetNoDelay(true)
	}
	return &WSTransport{ws: ws}
}

func (w *WSTransport) ReadMessage(timeout time.Duration) (bool, []byte, error) {
	if timeout > 0 {
		_ = w.ws.SetReadDeadline(time.Now().Add(timeout))
	} else {
		_ = w.ws.SetReadDeadline(time.Time{})
	}
	mt, data, err := w.ws.ReadMessage()
	if err != nil {
		return false, nil, err
	}
	return mt == websocket.BinaryMessage, data, nil
}

func (w *WSTransport) WriteText(data []byte) error {
	w.writeMu.Lock()
	defer w.writeMu.Unlock()
	_ = w.ws.SetWriteDeadline(time.Now().Add(15 * time.Second))
	return w.ws.WriteMessage(websocket.TextMessage, data)
}

func (w *WSTransport) WriteBinary(data []byte) error {
	w.writeMu.Lock()
	defer w.writeMu.Unlock()
	_ = w.ws.SetWriteDeadline(time.Now().Add(15 * time.Second))
	return w.ws.WriteMessage(websocket.BinaryMessage, data)
}

func (w *WSTransport) Close() error {
	return w.ws.Close()
}

// SetPriorityDSCP marks the underlying TCP socket with DSCP EF (Wi-Fi WMM Voice AC_VO)
// so control-lane Ping/Pong, mouse/keyboard input, and terminal I/O jump ahead of bulk video on Wi-Fi routers.
func (w *WSTransport) SetPriorityDSCP() {
	if w == nil || w.ws == nil {
		return
	}
	if tc, ok := w.ws.UnderlyingConn().(*net.TCPConn); ok {
		setTCPPriorityDSCP(tc)
	}
}

// SetLowLatencySendBuffer caps kernel SO_SNDBUF on local LAN video sockets so transient Wi-Fi
// stalls cannot silently buffer megabytes of stale video frames inside the OS TCP stack.
func (w *WSTransport) SetLowLatencySendBuffer(bytes int) {
	if w == nil || w.ws == nil || bytes <= 0 {
		return
	}
	if tc, ok := w.ws.UnderlyingConn().(*net.TCPConn); ok {
		_ = tc.SetWriteBuffer(bytes)
	}
}

// DataChannelTransport adapts a chunk-reassembled WebRTC RTCDataChannel to Transport.
// WebRTC DataChannels have ~64KB SCTP message size limits across browsers, so we chunk large frames
// with a tiny 9-byte header: [1B flags: bit0=binary, bit1=final][4B msgID][4B totalLen] + chunk bytes!
// Since the DataChannel is ordered & reliable, chunks always arrive in exact order.
const (
	dcMaxChunk = 48 * 1024 // 48 KB safe across all browsers/SCTP stacks
	dcFlagBin  = 1 << 0
	dcFlagFin  = 1 << 1
)

type dcMsg struct {
	isBin bool
	data  []byte
}

type DataChannelTransport struct {
	sendFn  func([]byte) error
	closeFn func() error

	writeMu sync.Mutex
	nextID  uint32

	recvCh  chan dcMsg
	closeCh chan struct{}
	once    sync.Once

	// Reassembly buffer (single-threaded from OnMessage callback)
	curID    uint32
	curBin   bool
	curBuf   []byte
	curTotal int
}

func NewDataChannelTransport(sendFn func([]byte) error, closeFn func() error) *DataChannelTransport {
	return &DataChannelTransport{
		sendFn:  sendFn,
		closeFn: closeFn,
		recvCh:  make(chan dcMsg, 64),
		closeCh: make(chan struct{}),
	}
}

// FeedChunk must be called from the DataChannel's OnMessage handler.
func (d *DataChannelTransport) FeedChunk(raw []byte) {
	if len(raw) < 9 {
		return
	}
	flags := raw[0]
	id := binary.BigEndian.Uint32(raw[1:5])
	total := int(binary.BigEndian.Uint32(raw[5:9]))
	payload := raw[9:]

	if total <= 0 || total > 32*1024*1024 {
		return
	}
	if id != d.curID || d.curBuf == nil {
		d.curID = id
		d.curBin = (flags & dcFlagBin) != 0
		d.curTotal = total
		d.curBuf = make([]byte, 0, total)
	}
	d.curBuf = append(d.curBuf, payload...)
	if (flags&dcFlagFin) != 0 || len(d.curBuf) >= d.curTotal {
		msg := dcMsg{isBin: d.curBin, data: d.curBuf}
		d.curBuf = nil
		d.curID = 0
		select {
		case d.recvCh <- msg:
		case <-d.closeCh:
		}
	}
}

// NotifyClosed marks the channel closed from the DataChannel's OnClose handler.
func (d *DataChannelTransport) NotifyClosed() {
	d.once.Do(func() {
		close(d.closeCh)
	})
}

func (d *DataChannelTransport) ReadMessage(timeout time.Duration) (bool, []byte, error) {
	if timeout > 0 {
		t := time.NewTimer(timeout)
		defer t.Stop()
		select {
		case m := <-d.recvCh:
			return m.isBin, m.data, nil
		case <-d.closeCh:
			return false, nil, errors.New("p2p datachannel closed")
		case <-t.C:
			return false, nil, errors.New("p2p datachannel read timeout")
		}
	}
	select {
	case m := <-d.recvCh:
		return m.isBin, m.data, nil
	case <-d.closeCh:
		return false, nil, errors.New("p2p datachannel closed")
	}
}

func (d *DataChannelTransport) writeFramed(isBin bool, data []byte) error {
	d.writeMu.Lock()
	defer d.writeMu.Unlock()

	d.nextID++
	id := d.nextID
	total := len(data)
	if total == 0 {
		var hdr [9]byte
		hdr[0] = dcFlagFin
		if isBin {
			hdr[0] |= dcFlagBin
		}
		binary.BigEndian.PutUint32(hdr[1:5], id)
		binary.BigEndian.PutUint32(hdr[5:9], 0)
		return d.sendFn(hdr[:])
	}

	for off := 0; off < total; off += dcMaxChunk {
		end := off + dcMaxChunk
		fin := false
		if end >= total {
			end = total
			fin = true
		}
		pkt := make([]byte, 9+(end-off))
		var flags byte
		if isBin {
			flags |= dcFlagBin
		}
		if fin {
			flags |= dcFlagFin
		}
		pkt[0] = flags
		binary.BigEndian.PutUint32(pkt[1:5], id)
		binary.BigEndian.PutUint32(pkt[5:9], uint32(total))
		copy(pkt[9:], data[off:end])
		if err := d.sendFn(pkt); err != nil {
			return err
		}
	}
	return nil
}

func (d *DataChannelTransport) WriteText(data []byte) error   { return d.writeFramed(false, data) }
func (d *DataChannelTransport) WriteBinary(data []byte) error { return d.writeFramed(true, data) }

func (d *DataChannelTransport) Close() error {
	d.NotifyClosed()
	if d.closeFn != nil {
		return d.closeFn()
	}
	return nil
}
