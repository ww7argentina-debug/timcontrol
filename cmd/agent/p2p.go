package main

import (
	"log"
	"time"

	"github.com/pion/webrtc/v4"
	"github.com/wangcontrol/wangcontrol/internal/session"
)

var defaultSTUNServers = []string{
	"stun:stun.cloudflare.com:3478",
	"stun:stun.miwifi.com:3478",
	"stun:stun.l.google.com:19302",
}

// acceptWebRTCOffer creates a pure-Go WebRTC PeerConnection, gathers STUN ICE candidates,
// returns the complete SDP answer, and attaches our E2EE session handler when the P2P DataChannel opens.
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
		var transport *session.DataChannelTransport
		dc.OnOpen(func() {
			select {
			case <-dcOpened:
			default:
				close(dcOpened)
			}
			log.Printf("[agent] WebRTC P2P DataChannel opened! Starting E2EE session directly peer-to-peer.")
			transport = session.NewDataChannelTransport(
				func(b []byte) error { return dc.Send(b) },
				func() error {
					_ = dc.Close()
					return pc.Close()
				},
			)
			h := session.NewHandler(transport, a.cfg, a.backend, "P2P")
			go h.Run()
		})
		dc.OnMessage(func(msg webrtc.DataChannelMessage) {
			if transport != nil {
				transport.FeedChunk(msg.Data)
			}
		})
		dc.OnClose(func() {
			if transport != nil {
				transport.NotifyClosed()
			}
			_ = pc.Close()
		})
	})

	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if state == webrtc.PeerConnectionStateFailed || state == webrtc.PeerConnectionStateClosed {
			_ = pc.Close()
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

	// Wait up to 4s for STUN ICE candidates so we return a complete single-roundtrip SDP answer.
	select {
	case <-gatherComplete:
	case <-time.After(4 * time.Second):
	}

	localDesc := pc.LocalDescription()
	if localDesc == nil {
		_ = pc.Close()
		return "", err
	}
	return localDesc.SDP, nil
}
