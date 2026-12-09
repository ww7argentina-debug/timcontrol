//go:build !linux && !darwin && !windows

package session

import "errors"

func ScheduleSelfUninstall() error {
	return errors.New("remote self-uninstall is not supported on this platform")
}
