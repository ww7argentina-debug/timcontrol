//go:build !windows && !linux && !(darwin && cgo)

package capture

import (
	"image"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

type stubCapturer struct{}

func NewCapturer() (Capturer, error) {
	return &stubCapturer{}, nil
}

func (s *stubCapturer) Displays() []protocol.DisplayInfo {
	return []protocol.DisplayInfo{{Index: 0, Name: "Stub", Width: 1280, Height: 720, Primary: true}}
}

func (s *stubCapturer) DesktopStatus() string { return "Unsupported OS Agent" }

func (s *stubCapturer) Capture(displayIdx int) (*image.RGBA, protocol.DisplayInfo, error) {
	disp := protocol.DisplayInfo{Index: 0, Name: "Stub", Width: 1280, Height: 720, Primary: true}
	return PlaceholderFrame(1280, 720), disp, nil
}

func (s *stubCapturer) Close() error { return nil }
