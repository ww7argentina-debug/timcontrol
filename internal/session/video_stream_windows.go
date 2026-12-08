//go:build windows

package session

import (
	"context"
	"fmt"
	"math"
	"time"

	"github.com/wangcontrol/wangcontrol/internal/capture"
	"github.com/wangcontrol/wangcontrol/internal/encoder"
	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

func (b *LocalBackend) ProbeVideo() VideoCapabilities {
	h264OK, h264Enc := encoder.ProbeH264()
	hevcOK, hevcEnc := encoder.ProbeHEVC()
	return VideoCapabilities{
		H264OK:   h264OK,
		H264Enc:  h264Enc,
		HEVCOK:   hevcOK,
		HEVCEnc:  hevcEnc,
		ZeroCopy: h264OK && encoder.ProbeDDAGrab(),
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
	if !encoder.ProbeDDAGrab() {
		return fmt.Errorf("ddagrab unavailable")
	}
	if capture.InputDesktopName() != "Default" {
		return fmt.Errorf("desktop is not Default (Winlogon/UAC)")
	}
	// Release Go's in-process DXGI Desktop Duplication session (~120MB RAM) before FFmpeg ddagrab takes over.
	if rel, ok := b.capturer.(interface{ ReleaseDXGI() }); ok {
		rel.ReleaseDXGI()
	}
	disps := b.Displays()
	if len(disps) == 0 {
		return fmt.Errorf("no displays available")
	}
	if displayIdx < 0 || displayIdx >= len(disps) {
		displayIdx = 0
	}
	disp := disps[displayIdx]
	if disp.Width < 64 || disp.Height < 64 {
		return fmt.Errorf("invalid display size %dx%d", disp.Width, disp.Height)
	}

	adapterIdx, outputIdx, _ := capture.FindDXGIOutputIndex(disp)
	dstW, dstH := disp.Width, disp.Height
	if scale > 0.25 && scale < 0.99 {
		dstW = int(math.Round(float64(disp.Width) * scale))
		dstH = int(math.Round(float64(disp.Height) * scale))
	}
	dstW &= ^1
	dstH &= ^1

	stream, err := encoder.NewDirectVideoStream(encoder.DirectVideoOptions{
		AdapterIdx:       adapterIdx,
		OutputIdx:        outputIdx,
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

	// Watch for desktop switch (UAC / Lock screen) or display resolution change so we fall back cleanly.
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
				if capture.InputDesktopName() != "Default" {
					_ = stream.Close()
					return
				}
				curDisps := b.Displays()
				if displayIdx < len(curDisps) {
					cd := curDisps[displayIdx]
					if cd.Width != disp.Width || cd.Height != disp.Height {
						_ = stream.Close()
						return
					}
				}
			}
		}
	}()

	gotFirst := false
	firstTimer := time.NewTimer(2000 * time.Millisecond)
	defer firstTimer.Stop()

	for {
		if !gotFirst {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-firstTimer.C:
				if tail := stream.StderrTail(); tail != "" {
					return fmt.Errorf("ddagrab initial keyframe timeout: %s", tail)
				}
				return fmt.Errorf("ddagrab initial keyframe timeout")
			case unit, ok := <-stream.Frames():
				if !ok {
					if tail := stream.StderrTail(); tail != "" {
						return fmt.Errorf("ddagrab exited before first frame: %s", tail)
					}
					return fmt.Errorf("ddagrab exited before first frame")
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
				return fmt.Errorf("ddagrab stream ended")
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
