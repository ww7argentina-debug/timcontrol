//go:build !windows

package encoder

import "fmt"

type DirectVideoOptions struct {
	AdapterIdx        int
	OutputIdx         int
	SrcWidth          int
	SrcHeight         int
	DstWidth          int
	DstHeight         int
	MonitorRefreshHz  int
	FPS               int
	BitrateKbps       int
	PreferHEVC        bool
	DisableAMFCapture bool
}

type DirectVideoStream struct{}

func NewDirectVideoStream(_ DirectVideoOptions) (*DirectVideoStream, error) {
	return nil, fmt.Errorf("ddagrab zero-copy stream is only supported on Windows")
}

func (s *DirectVideoStream) Width() int              { return 0 }
func (s *DirectVideoStream) Height() int             { return 0 }
func (s *DirectVideoStream) Encoder() string         { return "" }
func (s *DirectVideoStream) IsHEVC() bool            { return false }
func (s *DirectVideoStream) UsesAMFCapture() bool    { return false }
func (s *DirectVideoStream) Frames() <-chan H264Unit { return nil }
func (s *DirectVideoStream) Close() error            { return nil }
