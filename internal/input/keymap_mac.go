package input

// macOS ANSI virtual keycodes (matching Carbon HIToolbox Events.h kVK_* constants)
// kept in pure Go so DOM code -> macOS keycode mapping is unit-tested across all platforms.
const (
	macVKReturn        uint16 = 0x24
	macVKTab           uint16 = 0x30
	macVKSpace         uint16 = 0x31
	macVKDelete        uint16 = 0x33 // Backspace
	macVKEscape        uint16 = 0x35
	macVKCommand       uint16 = 0x37
	macVKRightCommand  uint16 = 0x36
	macVKShift         uint16 = 0x38
	macVKCapsLock      uint16 = 0x39
	macVKOption        uint16 = 0x3A
	macVKControl       uint16 = 0x3B
	macVKRightShift    uint16 = 0x3C
	macVKRightOption   uint16 = 0x3D
	macVKRightControl  uint16 = 0x3E
	macVKForwardDelete uint16 = 0x75
	macVKHome          uint16 = 0x73
	macVKEnd           uint16 = 0x77
	macVKPageUp        uint16 = 0x74
	macVKPageDown      uint16 = 0x79
	macVKLeftArrow     uint16 = 0x7B
	macVKRightArrow    uint16 = 0x7C
	macVKDownArrow     uint16 = 0x7D
	macVKUpArrow       uint16 = 0x7E
)

var domCodeToMacVKMap = map[string]uint16{
	// Letters
	"KeyA": 0x00, "KeyS": 0x01, "KeyD": 0x02, "KeyF": 0x03, "KeyH": 0x04,
	"KeyG": 0x05, "KeyZ": 0x06, "KeyX": 0x07, "KeyC": 0x08, "KeyV": 0x09,
	"KeyB": 0x0B, "KeyQ": 0x0C, "KeyW": 0x0D, "KeyE": 0x0E, "KeyR": 0x0F,
	"KeyY": 0x10, "KeyT": 0x11, "KeyO": 0x1F, "KeyU": 0x20, "KeyI": 0x22,
	"KeyP": 0x23, "KeyL": 0x25, "KeyJ": 0x26, "KeyK": 0x28, "KeyN": 0x2D,
	"KeyM": 0x2E,

	// Digits
	"Digit1": 0x12, "Digit2": 0x13, "Digit3": 0x14, "Digit4": 0x15,
	"Digit6": 0x16, "Digit5": 0x17, "Digit9": 0x19, "Digit7": 0x1A,
	"Digit8": 0x1C, "Digit0": 0x1D,

	// Punctuation
	"Equal":        0x18,
	"Minus":        0x1B,
	"BracketRight": 0x1E,
	"BracketLeft":  0x21,
	"Quote":        0x27,
	"Semicolon":    0x29,
	"Backslash":    0x2A,
	"Comma":        0x2B,
	"Slash":        0x2C,
	"Period":       0x2F,
	"Backquote":    0x32,

	// Control / Navigation
	"Enter":      macVKReturn,
	"Tab":        macVKTab,
	"Space":      macVKSpace,
	"Backspace":  macVKDelete,
	"Escape":     macVKEscape,
	"Delete":     macVKForwardDelete,
	"Home":       macVKHome,
	"End":        macVKEnd,
	"PageUp":     macVKPageUp,
	"PageDown":   macVKPageDown,
	"ArrowLeft":  macVKLeftArrow,
	"ArrowRight": macVKRightArrow,
	"ArrowDown":  macVKDownArrow,
	"ArrowUp":    macVKUpArrow,

	// Modifiers
	"ShiftLeft":    macVKShift,
	"ShiftRight":   macVKRightShift,
	"ControlLeft":  macVKControl,
	"ControlRight": macVKRightControl,
	"AltLeft":      macVKOption,
	"AltRight":     macVKRightOption,
	"MetaLeft":     macVKCommand,
	"MetaRight":    macVKRightCommand,
	"CapsLock":     macVKCapsLock,

	// Function keys
	"F1":  0x7A, "F2": 0x78, "F3": 0x63, "F4": 0x76,
	"F5":  0x60, "F6": 0x61, "F7": 0x62, "F8": 0x64,
	"F9":  0x65, "F10": 0x6D, "F11": 0x67, "F12": 0x6F,
	"F13": 0x69, "F14": 0x6B, "F15": 0x71, "F16": 0x6A,

	// Numpad
	"NumpadDecimal":  0x41,
	"NumpadMultiply": 0x43,
	"NumpadAdd":      0x45,
	"NumLock":        0x47,
	"NumpadDivide":   0x4B,
	"NumpadEnter":    0x4C,
	"NumpadSubtract": 0x4E,
	"NumpadEqual":    0x51,
	"Numpad0":        0x52,
	"Numpad1":        0x53,
	"Numpad2":        0x54,
	"Numpad3":        0x55,
	"Numpad4":        0x56,
	"Numpad5":        0x57,
	"Numpad6":        0x58,
	"Numpad7":        0x59,
	"Numpad8":        0x5B,
	"Numpad9":        0x5C,
}

func domCodeToMacVK(code string) (uint16, bool) {
	vk, ok := domCodeToMacVKMap[code]
	return vk, ok
}

// macModifierMaskBits returns the CGEventFlags modifier mask bit for a macOS modifier keycode (0 if non-modifier).
func macModifierMaskBit(vk uint16) uint64 {
	const (
		flagShift   uint64 = 0x00020000 // kCGEventFlagMaskShift
		flagControl uint64 = 0x00040000 // kCGEventFlagMaskControl
		flagOption  uint64 = 0x00080000 // kCGEventFlagMaskAlternate
		flagCommand uint64 = 0x00100000 // kCGEventFlagMaskCommand
	)
	switch vk {
	case macVKShift, macVKRightShift:
		return flagShift
	case macVKControl, macVKRightControl:
		return flagControl
	case macVKOption, macVKRightOption:
		return flagOption
	case macVKCommand, macVKRightCommand:
		return flagCommand
	default:
		return 0
	}
}
