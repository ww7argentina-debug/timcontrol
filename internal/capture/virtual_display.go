package capture

import (
	"strconv"
	"strings"
)

// ParseVirtualDisplayPreset converts a config string ("auto", "off", "1920x1080", "2560x1440", "3840x2160")
// into logical width, height, HiDPI flag, and mode kind ("auto", "off", "force").
func ParseVirtualDisplayPreset(mode string) (width, height int, hidpi bool, modeKind string) {
	m := strings.ToLower(strings.TrimSpace(mode))
	switch m {
	case "", "auto":
		return 1920, 1080, true, "auto"
	case "off", "none", "disabled", "0":
		return 0, 0, false, "off"
	case "1080p", "1920x1080":
		return 1920, 1080, true, "force"
	case "2k", "1440p", "2560x1440":
		return 2560, 1440, true, "force"
	case "4k", "2160p", "3840x2160":
		return 3840, 2160, false, "force"
	default:
		parts := strings.Split(m, "x")
		if len(parts) == 2 {
			w, err1 := strconv.Atoi(parts[0])
			h, err2 := strconv.Atoi(parts[1])
			if err1 == nil && err2 == nil && w >= 640 && h >= 480 && w <= 7680 && h <= 4320 {
				return w, h, w <= 2560, "force"
			}
		}
		return 1920, 1080, true, "auto"
	}
}
