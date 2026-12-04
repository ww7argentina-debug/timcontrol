package input

import "github.com/timcontrol/timcontrol/pkg/protocol"

// Injector injects mouse, keyboard, and privileged OS actions into the active desktop.
type Injector interface {
	Handle(ev protocol.InputEvent, disp protocol.DisplayInfo) error
	ReleaseAll()
	Close() error
}
