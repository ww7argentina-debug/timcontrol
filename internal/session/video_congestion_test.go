package session

import "testing"

func TestStreamCongestionWindowExceedsBDP(t *testing.T) {
	cases := []struct {
		name      string
		transport string
		minRTT    int64
		ackRTT    int64
		fps       int
		minSoft   uint32
		minDrop   uint32
		maxDrop   uint32
	}{
		{
			name:      "LAN 60fps 5ms",
			transport: "LAN",
			minRTT:    5,
			ackRTT:    8,
			fps:       60,
			minSoft:   8,
			minDrop:   14,
			maxDrop:   24,
		},
		{
			name:      "WAN Direct 50ms (65ms ackRTT) 60fps",
			transport: "Direct",
			minRTT:    65,
			ackRTT:    75,
			fps:       60,
			minSoft:   10, // BDP=4 frames + 6 slack; old code capped at 2 and dropped GOPs -> 8fps!
			minDrop:   18,
			maxDrop:   28,
		},
		{
			name:      "WAN Relay 150ms (170ms ackRTT) 60fps",
			transport: "Relay",
			minRTT:    170,
			ackRTT:    185,
			fps:       60,
			minSoft:   16, // BDP=11 frames + 6 slack; old code capped at 1 -> 5fps!
			minDrop:   22,
			maxDrop:   35,
		},
		{
			name:      "Congestion spike uses minAckRTT not bloated ackRTT",
			transport: "Direct",
			minRTT:    60,
			ackRTT:    800, // severe queuing spike
			fps:       60,
			minSoft:   10,
			minDrop:   18,
			maxDrop:   24, // must NOT bloat with 800ms queuing delay
		},
		{
			name:      "LAN 120fps 5ms",
			transport: "LAN",
			minRTT:    5,
			ackRTT:    10,
			fps:       120,
			minSoft:   14,
			minDrop:   30,
			maxDrop:   40,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := &Handler{transportTag: tc.transport}
			h.minAckRTTMs.Store(tc.minRTT)
			h.ackRTTMs.Store(tc.ackRTT)

			soft, drop := h.streamCongestionWindow(tc.fps)
			if soft < tc.minSoft {
				t.Fatalf("softLimit=%d < expected min %d", soft, tc.minSoft)
			}
			if drop < tc.minDrop || drop > tc.maxDrop {
				t.Fatalf("dropLimit=%d outside [%d, %d]", drop, tc.minDrop, tc.maxDrop)
			}
			if drop <= soft {
				t.Fatalf("dropLimit=%d must exceed softLimit=%d", drop, soft)
			}
		})
	}
}
