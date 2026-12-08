package main

import (
	"log"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
	"github.com/wangcontrol/wangcontrol/internal/session"
)

// China-first low-latency STUN servers (verified live from mainland China Telecom: 34~155ms)
// with Cloudflare as global fallback. Blocked Google STUN is intentionally omitted so
// ICE gathering never stalls 4 seconds on mainland networks.
var defaultSTUNServers = []string{
	"stun:stun.douyucdn.cn:18000",
	"stun:stun.chat.bilibili.com:3478",
	"stun:stun.hitv.com:3478",
	"stun:stun.miwifi.com:3478",
	"stun:stun.cloudflare.com:3478",
}

// acceptWebRTCOffer creates a pure-Go WebRTC PeerConnection, gathers STUN ICE candidates
// with fast srflx early-return, returns the complete SDP answer, and attaches our E2EE
// session handler when the P2P DataChannel opens.
func (a *Agent) acceptWebRTCOffer(offerSDP string) (string, error) {
	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{
		ICEServers: []webrtc.ICEServer{
			{URLs: defaultSTUNServers},
		},
	})
	if err != nil {
		return "", err
	}

	// Clean up unused PeerConnection if client falls back to Relay and never completes ICE.
	dcOpened := make(chan struct{})
	go func() {
		select {
		case <-dcOpened:
		case <-time.After(18 * time.Second):
			_ = pc.Close()
		}
	}()

	pc.OnDataChannel(func(dc *webrtc.DataChannel) {
		if dc.Label() != "wangcontrol" && dc.Label() != "timcontrol" {
			return
		}
		// Allocate transport BEFORE registering OnMessage so an AuthInit packet arriving in the
		// same SCTP burst as DCEP DATA_CHANNEL_OPEN can NEVER be dropped while waiting for OnOpen!
		transport := session.NewDataChannelTransport(
			func(b []byte) error { return dc.Send(b) },
			func() error {
				_ = dc.Close()
				return pc.Close()
			},
		)
		var startOnce sync.Once
		startSession := func() {
			startOnce.Do(func() {
				select {
				case <-dcOpened:
				default:
					close(dcOpened)
				}
				log.Printf("[agent] WebRTC P2P DataChannel opened! Starting E2EE session directly peer-to-peer.")
				h := session.NewHandler(transport, a.cfg, a.backend, "P2P")
				go a.runSessionHandler(h)
			})
		}
		dc.OnMessage(func(msg webrtc.DataChannelMessage) {
			startSession()
			transport.FeedChunk(msg.Data)
		})
		dc.OnOpen(func() {
			startSession()
		})
		dc.OnClose(func() {
			transport.NotifyClosed()
			_ = pc.Close()
		})
	})

	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if state == webrtc.PeerConnectionStateFailed || state == webrtc.PeerConnectionStateClosed {
			_ = pc.Close()
		}
	})

	// Fast early-return once at least one public srflx candidate is gathered:
	// wait just 350ms grace for secondary/IPv6 candidates instead of stalling on a slow STUN server.
	srflxReady := make(chan struct{})
	var srflxOnce sync.Once
	pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c != nil && c.Typ == webrtc.ICECandidateTypeSrflx {
			srflxOnce.Do(func() {
				go func() {
					time.Sleep(350 * time.Millisecond)
					close(srflxReady)
				}()
			})
		}
	})

	if err := pc.SetRemoteDescription(webrtc.SessionDescription{
		Type: webrtc.SDPTypeOffer,
		SDP:  offerSDP,
	}); err != nil {
		_ = pc.Close()
		return "", err
	}

	answer, err := pc.CreateAnswer(nil)
	if err != nil {
		_ = pc.Close()
		return "", err
	}

	gatherComplete := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(answer); err != nil {
		_ = pc.Close()
		return "", err
	}

	// Return as soon as gathering completes, 350ms after first public srflx arrives, or 2.4s hard cap.
	select {
	case <-gatherComplete:
	case <-srflxReady:
	case <-time.After(2400 * time.Millisecond):
	}

	localDesc := pc.LocalDescription()
	if localDesc == nil {
		_ = pc.Close()
		return "", err
	}
	return localDesc.SDP, nil
}
