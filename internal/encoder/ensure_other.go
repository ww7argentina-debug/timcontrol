//go:build !windows

package encoder

import "context"

// EnsureFFmpeg returns any installed ffmpeg binary on non-Windows platforms
// (Linux desktop installs ffmpeg via apt in wangcontrol-linux.sh; headless 1C1G VPSs skip it).
func EnsureFFmpeg(_ context.Context) (string, error) {
	return findFFmpeg(), nil
}

// EnsureFFmpegBackground is a no-op on non-Windows platforms.
func EnsureFFmpegBackground(_ context.Context) {}
