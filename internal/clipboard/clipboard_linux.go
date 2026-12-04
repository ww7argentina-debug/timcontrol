//go:build linux

package clipboard

import (
	"bytes"
	"os/exec"
)

func readPlatform() (string, error) {
	for _, cmd := range [][]string{
		{"xclip", "-selection", "clipboard", "-o"},
		{"xsel", "--clipboard", "--output"},
		{"wl-paste", "--no-newline"},
	} {
		if path, err := exec.LookPath(cmd[0]); err == nil {
			out, err := exec.Command(path, cmd[1:]...).Output()
			if err == nil {
				return string(out), nil
			}
		}
	}
	return "", nil
}

func writePlatform(text string) error {
	for _, cmd := range [][]string{
		{"xclip", "-selection", "clipboard", "-i"},
		{"xsel", "--clipboard", "--input"},
		{"wl-copy"},
	} {
		if path, err := exec.LookPath(cmd[0]); err == nil {
			c := exec.Command(path, cmd[1:]...)
			c.Stdin = bytes.NewBufferString(text)
			if err := c.Run(); err == nil {
				return nil
			}
		}
	}
	return nil
}
