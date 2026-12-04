//go:build !windows

package session

import (
	"os"
	"path/filepath"
)

func activeDesktopDir() string {
	// If running as root on Ubuntu Desktop, prefer the first real user's ~/Desktop
	if os.Geteuid() == 0 {
		if entries, err := os.ReadDir("/home"); err == nil {
			for _, e := range entries {
				if e.IsDir() {
					desk := filepath.Join("/home", e.Name(), "Desktop")
					if info, err := os.Stat(desk); err == nil && info.IsDir() {
						return desk
					}
				}
			}
		}
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		desk := filepath.Join(home, "Desktop")
		if info, err := os.Stat(desk); err == nil && info.IsDir() {
			return desk
		}
		return home
	}
	return "/tmp"
}
