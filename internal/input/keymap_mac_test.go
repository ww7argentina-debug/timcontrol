package input

import "testing"

func TestDomCodeToMacVKAndModifiers(t *testing.T) {
	cases := []struct {
		code   string
		wantVK uint16
	}{
		{"KeyA", 0x00},
		{"KeyC", 0x08},
		{"KeyV", 0x09},
		{"Enter", macVKReturn},
		{"Space", macVKSpace},
		{"Backspace", macVKDelete},
		{"Delete", macVKForwardDelete},
		{"Escape", macVKEscape},
		{"MetaLeft", macVKCommand},
		{"MetaRight", macVKRightCommand},
		{"ControlLeft", macVKControl},
		{"AltLeft", macVKOption},
		{"ShiftLeft", macVKShift},
		{"ArrowUp", macVKUpArrow},
		{"F12", 0x6F},
	}
	for _, tc := range cases {
		vk, ok := domCodeToMacVK(tc.code)
		if !ok || vk != tc.wantVK {
			t.Fatalf("domCodeToMacVK(%q) = (0x%02x, %v), want (0x%02x, true)", tc.code, vk, ok, tc.wantVK)
		}
	}
	if macModifierMaskBit(macVKCommand) == 0 || macModifierMaskBit(macVKShift) == 0 ||
		macModifierMaskBit(macVKControl) == 0 || macModifierMaskBit(macVKOption) == 0 {
		t.Fatalf("expected non-zero modifier bits for macOS modifiers")
	}
	if macModifierMaskBit(0x00) != 0 {
		t.Fatalf("expected 0 modifier bit for KeyA")
	}
}
