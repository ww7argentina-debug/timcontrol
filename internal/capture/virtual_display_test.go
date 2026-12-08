package capture

import "testing"

func TestParseVirtualDisplayPreset(t *testing.T) {
	w, h, hi, kind := ParseVirtualDisplayPreset("")
	if w != 1920 || h != 1080 || !hi || kind != "auto" {
		t.Fatalf("empty preset -> (%d,%d,%v,%s)", w, h, hi, kind)
	}
	w, h, hi, kind = ParseVirtualDisplayPreset("off")
	if kind != "off" || w != 0 || h != 0 {
		t.Fatalf("off preset -> (%d,%d,%v,%s)", w, h, hi, kind)
	}
	w, h, hi, kind = ParseVirtualDisplayPreset("2560x1440")
	if w != 2560 || h != 1440 || !hi || kind != "force" {
		t.Fatalf("2k preset -> (%d,%d,%v,%s)", w, h, hi, kind)
	}
	w, h, hi, kind = ParseVirtualDisplayPreset("3840x2160")
	if w != 3840 || h != 2160 || hi || kind != "force" {
		t.Fatalf("4k preset -> (%d,%d,%v,%s)", w, h, hi, kind)
	}
	w, h, hi, kind = ParseVirtualDisplayPreset("1600x900")
	if w != 1600 || h != 900 || !hi || kind != "force" {
		t.Fatalf("custom preset -> (%d,%d,%v,%s)", w, h, hi, kind)
	}
}
