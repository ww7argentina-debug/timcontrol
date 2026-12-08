//go:build !windows && !linux && !darwin

package terminal

import "errors"

func Start(shell string, cols, rows int) (Session, error) {
	return nil, errors.New("remote terminal not supported on this OS")
}
