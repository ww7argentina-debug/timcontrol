//go:build !windows && !darwin && !linux

package audio

import (
	"context"
	"errors"
)

func probePlatformCapabilities() Capabilities {
	return Capabilities{}
}

func streamPlatformAudio(ctx context.Context, opts StreamOptions, onFrame FrameCallback) error {
	return errors.New("system audio capture is not supported on this platform")
}
