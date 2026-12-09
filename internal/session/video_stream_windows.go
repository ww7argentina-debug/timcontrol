//go:build windows

package session

import (
	"context"
	"fmt"
	"log"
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
		ZeroCopy: h264OK && (encoder.ProbeDDAGrab() || encoder.ProbeAMFCapture()),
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
	if !encoder.ProbeDDAGrab() && !encoder.ProbeAMFCapture() {
		return fmt.Errorf("ddagrab/vsrc_amf unavailable")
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

	opts := encoder.DirectVideoOptions{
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
	}

	gotFirst, usedAMF, err := b.runDirectVideoOnce(ctx, disp, displayIdx, opts, onPacket)
	if err != nil && !gotFirst && usedAMF && ctx.Err() == nil && capture.InputDesktopName() == "Default" && encoder.ProbeDDAGrab() {
		// If native AMD vsrc_amf failed before first frame (e.g. virtual/non-AMD display on hybrid system),
		// immediately fall back to ddagrab -> hwdownload,format=bgra,format=nv12 -> h264_amf/hevc_amf!
		log.Printf("[video] AMD native vsrc_amf failed before first frame (%v); retrying with ddagrab->nv12 AMF fallback", err)
		opts.DisableAMFCapture = true
		_, _, err = b.runDirectVideoOnce(ctx, disp, displayIdx, opts, onPacket)
	}
	return err
}

func (b *LocalBackend) runDirectVideoOnce(
	ctx context.Context,
	disp protocol.DisplayInfo,
	displayIdx int,
	opts encoder.DirectVideoOptions,
	onPacket func(*VideoPacket) error,
) (gotFirst bool, usedAMF bool, err error) {
	stream, err := encoder.NewDirectVideoStream(opts)
	if err != nil {
		return false, false, err
	}
	defer stream.Close()
	usedAMF = stream.UsesAMFCapture()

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

	firstTimer := time.NewTimer(2500 * time.Millisecond)
	defer firstTimer.Stop()

	for {
		if !gotFirst {
			select {
			case <-ctx.Done():
				return false, usedAMF, ctx.Err()
			case <-firstTimer.C:
				if tail := stream.StderrTail(); tail != "" {
					return false, usedAMF, fmt.Errorf("direct video initial keyframe timeout: %s", tail)
				}
				return false, usedAMF, fmt.Errorf("direct video initial keyframe timeout")
			case unit, ok := <-stream.Frames():
				if !ok {
					if tail := stream.StderrTail(); tail != "" {
						return false, usedAMF, fmt.Errorf("direct video exited before first frame: %s", tail)
					}
					return false, usedAMF, fmt.Errorf("direct video exited before first frame")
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
						return true, usedAMF, err
					}
				}
			}
			continue
		}

		select {
		case <-ctx.Done():
			return true, usedAMF, ctx.Err()
		case unit, ok := <-stream.Frames():
			if !ok {
				return true, usedAMF, fmt.Errorf("direct video stream ended")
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
				return true, usedAMF, err
			}
		}
	}
}

var _ VideoStreamBackend = (*LocalBackend)(nil)
var _ protocol.DisplayInfo = protocol.DisplayInfo{}
