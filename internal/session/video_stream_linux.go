//go:build linux

package session

import (
	"context"
	"fmt"
	"math"
	"time"

	"github.com/wangcontrol/wangcontrol/internal/encoder"
	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

type x11SessionProvider interface {
	X11SessionInfo() (display, xauth string)
}

func (b *LocalBackend) ProbeVideo() VideoCapabilities {
	h264OK, h264Enc := encoder.ProbeH264()
	hevcOK, hevcEnc := encoder.ProbeHEVC()
	hasX11 := false
	if prov, ok := b.capturer.(x11SessionProvider); ok {
		if disp, _ := prov.X11SessionInfo(); disp != "" {
			hasX11 = true
		}
	}
	return VideoCapabilities{
		H264OK:   h264OK,
		H264Enc:  h264Enc,
		HEVCOK:   hevcOK,
		HEVCEnc:  hevcEnc,
		ZeroCopy: h264OK && hasX11 && encoder.ProbeX11Grab(),
	}
}

func (b *LocalBackend) StreamVideo(
	ctx context.Context,
	_ string,
	displayIdx int,
	scale float64,
	maxFPS int,
	bitrateKbps int,
	preferHEVC bool,
	onPacket func(*VideoPacket) error,
) error {
	if !encoder.ProbeX11Grab() {
		return fmt.Errorf("x11grab unavailable")
	}
	disps := b.Displays()
	if len(disps) == 0 {
		return fmt.Errorf("no displays available")
	}
	if displayIdx < 0 || displayIdx >= len(disps) {
		displayIdx = 0
	}
	disp := disps[displayIdx]
	if disp.Name == "Headless" || disp.Width < 64 || disp.Height < 64 {
		return fmt.Errorf("no active X11 desktop display (%s %dx%d)", disp.Name, disp.Width, disp.Height)
	}

	prov, ok := b.capturer.(x11SessionProvider)
	if !ok {
		return fmt.Errorf("X11 session provider unavailable")
	}
	x11Display, x11Auth := prov.X11SessionInfo()
	if x11Display == "" {
		return fmt.Errorf("no active X11 DISPLAY")
	}

	dstW, dstH := disp.Width, disp.Height
	if scale > 0.25 && scale < 0.99 {
		dstW = int(math.Round(float64(disp.Width) * scale))
		dstH = int(math.Round(float64(disp.Height) * scale))
	}
	dstW &= ^1
	dstH &= ^1

	stream, err := encoder.NewDirectX11Stream(encoder.DirectX11Options{
		Display:          x11Display,
		XAuth:            x11Auth,
		SrcX:             disp.X,
		SrcY:             disp.Y,
		SrcWidth:         disp.Width,
		SrcHeight:        disp.Height,
		DstWidth:         dstW,
		DstHeight:        dstH,
		MonitorRefreshHz: disp.RefreshRate,
		FPS:              maxFPS,
		BitrateKbps:      bitrateKbps,
		PreferHEVC:       preferHEVC,
	})
	if err != nil {
		return err
	}
	defer stream.Close()

	// Watch for X11 session switch (e.g. GDM greeter -> logged-in user desktop) or RandR resize
	// so we cleanly restart x11grab with the new DISPLAY/XAUTHORITY/resolution.
	watchStop := make(chan struct{})
	defer close(watchStop)
	go func() {
		ticker := time.NewTicker(800 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-watchStop:
				return
			case <-ctx.Done():
				_ = stream.Close()
				return
			case <-ticker.C:
				curDisplay, curAuth := prov.X11SessionInfo()
				if curDisplay != x11Display || curAuth != x11Auth {
					_ = stream.Close()
					return
				}
				curDisps := b.Displays()
				if displayIdx < len(curDisps) {
					cd := curDisps[displayIdx]
					if cd.Name == "Headless" || cd.Width != disp.Width || cd.Height != disp.Height || cd.X != disp.X || cd.Y != disp.Y {
						_ = stream.Close()
						return
					}
				}
			}
		}
	}()

	gotFirst := false
	firstTimer := time.NewTimer(2500 * time.Millisecond)
	defer firstTimer.Stop()

	for {
		if !gotFirst {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-firstTimer.C:
				if tail := stream.StderrTail(); tail != "" {
					return fmt.Errorf("x11grab initial keyframe timeout: %s", tail)
				}
				return fmt.Errorf("x11grab initial keyframe timeout")
			case unit, ok := <-stream.Frames():
				if !ok {
					if tail := stream.StderrTail(); tail != "" {
						return fmt.Errorf("x11grab exited before first frame: %s", tail)
					}
					return fmt.Errorf("x11grab exited before first frame")
				}
				gotFirst = true
				if len(unit.Data) > 0 {
					if err := onPacket(&VideoPacket{
						Width:    uint16(stream.Width()),
						Height:   uint16(stream.Height()),
						Display:  uint8(disp.Index),
						Keyframe: unit.Keyframe,
						HEVC:     unit.HEVC,
						Data:     unit.Data,
					}); err != nil {
						return err
					}
				}
			}
			continue
		}

		select {
		case <-ctx.Done():
			return ctx.Err()
		case unit, ok := <-stream.Frames():
			if !ok {
				if tail := stream.StderrTail(); tail != "" {
					return fmt.Errorf("x11grab stream ended: %s", tail)
				}
				return fmt.Errorf("x11grab stream ended")
			}
			if len(unit.Data) == 0 {
				continue
			}
			if err := onPacket(&VideoPacket{
				Width:    uint16(stream.Width()),
				Height:   uint16(stream.Height()),
				Display:  uint8(disp.Index),
				Keyframe: unit.Keyframe,
				HEVC:     unit.HEVC,
				Data:     unit.Data,
			}); err != nil {
				return err
			}
		}
	}
}

var _ VideoStreamBackend = (*LocalBackend)(nil)
var _ protocol.DisplayInfo = protocol.DisplayInfo{}
