//go:build linux

package clipboard

import (
	"bytes"
	"os/exec"
	"strings"
)

func readContentPlatform() (Content, error) {
	// Check image/png on X11 or Wayland if available
	if path, err := exec.LookPath("xclip"); err == nil {
		targets, err := exec.Command(path, "-selection", "clipboard", "-t", "TARGETS", "-o").Output()
		if err == nil && strings.Contains(string(targets), "image/png") && !strings.Contains(string(targets), "UTF8_STRING") {
			if out, err := exec.Command(path, "-selection", "clipboard", "-t", "image/png", "-o").Output(); err == nil && len(out) > 8 {
				return Content{ImagePNG: out}, nil
			}
		}
	}
	if path, err := exec.LookPath("wl-paste"); err == nil {
		types, err := exec.Command(path, "--list-types").Output()
		if err == nil && strings.Contains(string(types), "image/png") && !strings.Contains(string(types), "text/plain") {
			if out, err := exec.Command(path, "--type", "image/png").Output(); err == nil && len(out) > 8 {
				return Content{ImagePNG: out}, nil
			}
		}
	}
	for _, cmd := range [][]string{
		{"xclip", "-selection", "clipboard", "-o"},
		{"xsel", "--clipboard", "--output"},
		{"wl-paste", "--no-newline"},
	} {
		if path, err := exec.LookPath(cmd[0]); err == nil {
			if out, err := exec.Command(path, cmd[1:]...).Output(); err == nil && len(out) > 0 {
				return Content{Text: string(out)}, nil
			}
		}
	}
	return Content{}, nil
}

func writeContentPlatform(c Content) error {
	if len(c.ImagePNG) > 0 {
		for _, cmd := range [][]string{
			{"xclip", "-selection", "clipboard", "-t", "image/png", "-i"},
			{"wl-copy", "--type", "image/png"},
		} {
			if path, err := exec.LookPath(cmd[0]); err == nil {
				proc := exec.Command(path, cmd[1:]...)
				proc.Stdin = bytes.NewReader(c.ImagePNG)
				if err := proc.Run(); err == nil {
					return nil
				}
			}
		}
		return nil
	}
	if c.Text == "" {
		return nil
	}
	for _, cmd := range [][]string{
		{"xclip", "-selection", "clipboard", "-i"},
		{"xsel", "--clipboard", "--input"},
		{"wl-copy"},
	} {
		if path, err := exec.LookPath(cmd[0]); err == nil {
			proc := exec.Command(path, cmd[1:]...)
			proc.Stdin = bytes.NewBufferString(c.Text)
			if err := proc.Run(); err == nil {
				return nil
			}
		}
	}
	return nil
}
