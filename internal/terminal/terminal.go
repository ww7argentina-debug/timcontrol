package terminal

import "io"

// Session represents an interactive elevated/root PTY shell session.
type Session interface {
	io.ReadWriteCloser
	Resize(cols, rows int) error
}
