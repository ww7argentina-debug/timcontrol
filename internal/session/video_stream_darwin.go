//go:build darwin && cgo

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

type darwinDisplayDetailProvider interface {
	DisplayDetail(idx int) (capture.DarwinDisplayDetail, bool)
}

func (b *LocalBackend) ProbeVideo() VideoCapabilities {
	// Native Apple ScreenCaptureKit + VideoToolbox hardware H.264 & HEVC encoding:
	// zero external FFmpeg required, GPU IOSurface zero-copy on Apple Silicon & Intel Macs!
	return VideoCapabilities{
		H264OK:   true,
		H264Enc:  "h264_videotoolbox",
		HEVCOK:   true,
		HEVCEnc:  "hevc_videotoolbox",
		ZeroCopy: true,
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
	if !capture.HasDarwinScreenPermission() {
		return fmt.Errorf("macOS 尚未授予屏幕录制权限（请在菜单栏 WANG Control 图标点击授权）")
	}
	capture.WakeDarwinDisplay()

	prov, ok := b.capturer.(darwinDisplayDetailProvider)
	if !ok {
		return fmt.Errorf("macOS display provider unavailable")
	}
	detail, found := prov.DisplayDetail(displayIdx)
	if !found || detail.WidthPx < 64 || detail.HeightPx < 64 {
		return fmt.Errorf("未检测到可用 macOS 显示器（无显示器 Mac mini 请开启虚拟显示器）")
	}

	dstW, dstH := detail.WidthPx, detail.HeightPx
	if scale > 0.25 && scale < 0.99 {
		dstW = int(math.Round(float64(detail.WidthPx) * scale))
		dstH = int(math.Round(float64(detail.HeightPx) * scale))
	}
	dstW &= ^1
	dstH &= ^1

	fps := maxFPS
	if fps <= 0 {
		fps = 60
	}
	if fps > 120 {
		fps = 120
	}
	if monHz := encoder.NormalizeMonitorRefreshHz(detail.RefreshHz); monHz >= 30 && fps > monHz {
		fps = monHz
	}
	if !preferHEVC {
		fps = encoder.ClampH264Level52FPS(dstW, dstH, fps)
	}

	stream, err := capture.StartDarwinVideoStream(detail.DisplayID, dstW, dstH, fps, bitrateKbps, preferHEVC)
	if err != nil {
		return err
	}
	defer stream.Close()

	// Watch for display hotplug / resolution change / virtual display switch so we seamlessly restart.
	watchStop := make(chan struct{})
	defer close(watchStop)
	go func() {
		ticker := time.NewTicker(900 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-watchStop:
				return
			case <-ctx.Done():
				_ = stream.Close()
				return
			case <-ticker.C:
				cur, ok := prov.DisplayDetail(displayIdx)
				if !ok || cur.DisplayID != detail.DisplayID || cur.WidthPx != detail.WidthPx || cur.HeightPx != detail.HeightPx {
					_ = stream.Close()
					return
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
			case err := <-stream.Err():
				return err
			case <-firstTimer.C:
				return fmt.Errorf("ScreenCaptureKit initial keyframe timeout")
			case unit, ok := <-stream.Frames():
				if !ok {
					return fmt.Errorf("ScreenCaptureKit stream closed before first frame")
				}
				gotFirst = true
				if len(unit.Data) > 0 {
					if err := onPacket(&VideoPacket{
						Width:    uint16(stream.Width()),
						Height:   uint16(stream.Height()),
						Display:  uint8(displayIdx),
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
		case err := <-stream.Err():
			return err
		case unit, ok := <-stream.Frames():
			if !ok {
				return fmt.Errorf("ScreenCaptureKit stream ended")
			}
			if len(unit.Data) == 0 {
				continue
			}
			if err := onPacket(&VideoPacket{
				Width:    uint16(stream.Width()),
				Height:   uint16(stream.Height()),
				Display:  uint8(displayIdx),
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
