//go:build linux

package clipboard

import (
	"bytes"
	"net/url"
	"os"
	"os/exec"
	"strings"
)

func parseLinuxURIList(raw string) []string {
	var paths []string
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") || line == "copy" || line == "cut" {
			continue
		}
		if !strings.HasPrefix(line, "file://") {
			continue
		}
		u, err := url.Parse(line)
		if err != nil {
			continue
		}
		p, err := url.PathUnescape(u.Path)
		if err != nil || p == "" {
			continue
		}
		if _, err := os.Stat(p); err == nil {
			paths = append(paths, p)
		}
	}
	return paths
}

func encodeLinuxURIList(paths []string) string {
	var b strings.Builder
	for _, p := range paths {
		if p == "" {
			continue
		}
		u := url.URL{Scheme: "file", Path: p}
		b.WriteString(u.String())
		b.WriteString("\r\n")
	}
	return b.String()
}

func readContentPlatform() (Content, error) {
	// 0. Check copied files (text/uri-list / x-special/gnome-copied-files) first
	if path, err := exec.LookPath("xclip"); err == nil {
		targets, err := exec.Command(path, "-selection", "clipboard", "-t", "TARGETS", "-o").Output()
		if err == nil {
			tStr := string(targets)
			if strings.Contains(tStr, "text/uri-list") {
				if out, err := exec.Command(path, "-selection", "clipboard", "-t", "text/uri-list", "-o").Output(); err == nil {
					if files := parseLinuxURIList(string(out)); len(files) > 0 {
						return Content{FilePaths: files}, nil
					}
				}
			}
			if strings.Contains(tStr, "image/png") && !strings.Contains(tStr, "UTF8_STRING") {
				if out, err := exec.Command(path, "-selection", "clipboard", "-t", "image/png", "-o").Output(); err == nil && len(out) > 8 {
					return Content{ImagePNG: out}, nil
				}
			}
		}
	}
	if path, err := exec.LookPath("wl-paste"); err == nil {
		types, err := exec.Command(path, "--list-types").Output()
		if err == nil {
			tStr := string(types)
			if strings.Contains(tStr, "text/uri-list") {
				if out, err := exec.Command(path, "--type", "text/uri-list").Output(); err == nil {
					if files := parseLinuxURIList(string(out)); len(files) > 0 {
						return Content{FilePaths: files}, nil
					}
				}
			}
			if strings.Contains(tStr, "image/png") && !strings.Contains(tStr, "text/plain") {
				if out, err := exec.Command(path, "--type", "image/png").Output(); err == nil && len(out) > 8 {
					return Content{ImagePNG: out}, nil
				}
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
	if len(c.FilePaths) > 0 {
		uriList := encodeLinuxURIList(c.FilePaths)
		if uriList == "" {
			return nil
		}
		for _, cmd := range [][]string{
			{"xclip", "-selection", "clipboard", "-t", "text/uri-list", "-i"},
			{"wl-copy", "--type", "text/uri-list"},
		} {
			if path, err := exec.LookPath(cmd[0]); err == nil {
				proc := exec.Command(path, cmd[1:]...)
				proc.Stdin = strings.NewReader(uriList)
				if err := proc.Run(); err == nil {
					return nil
				}
			}
		}
		return nil
	}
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
