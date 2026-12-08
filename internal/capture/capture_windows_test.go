//go:build windows

package capture

import (
	"testing"
	"unsafe"
)

func TestDevModeWSizeAndRefreshRate(t *testing.T) {
	if sz := unsafe.Sizeof(devModeW{}); sz != 220 {
		t.Fatalf("devModeW size = %d, want 220 (Win32 DEVMODEW)", sz)
	}
	disps := enumDisplays()
	if len(disps) == 0 {
		t.Skip("no displays reported in this desktop context")
	}
	t.Logf("Detected %d display(s): %+v", len(disps), disps)
	for _, d := range disps {
		if d.Width > 0 && d.Height > 0 && d.RefreshRate < 0 {
			t.Fatalf("invalid refresh rate %d for display %s", d.RefreshRate, d.Name)
		}
	}
}
