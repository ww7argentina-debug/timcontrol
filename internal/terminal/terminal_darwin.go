//go:build darwin

package terminal

import (
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"

	"github.com/creack/pty"
)

type darwinPTY struct {
	cmd  *exec.Cmd
	ptmx *os.File
	once sync.Once
}

func (d *darwinPTY) Read(p []byte) (int, error)  { return d.ptmx.Read(p) }
func (d *darwinPTY) Write(p []byte) (int, error) { return d.ptmx.Write(p) }
func (d *darwinPTY) Resize(cols, rows int) error {
	if cols <= 0 {
		cols = 80
	}
	if rows <= 0 {
		rows = 24
	}
	return pty.Setsize(d.ptmx, &pty.Winsize{Rows: uint16(rows), Cols: uint16(cols)})
}

func (d *darwinPTY) Close() error {
	d.once.Do(func() {
		_ = d.ptmx.Close()
		if d.cmd.Process != nil {
			_ = syscall.Kill(-d.cmd.Process.Pid, syscall.SIGKILL)
			_ = d.cmd.Process.Kill()
		}
		_ = d.cmd.Wait()
	})
	return nil
}

// Start opens an interactive macOS login PTY shell (/bin/zsh by default, preserving Homebrew PATH & user $HOME).
func Start(shell string, cols, rows int) (Session, error) {
	shell = strings.TrimSpace(shell)
	switch strings.ToLower(shell) {
	case "", "zsh":
		if _, err := os.Stat("/bin/zsh"); err == nil {
			shell = "/bin/zsh"
		} else {
			shell = "/bin/bash"
		}
	case "bash":
		shell = "/bin/bash"
	case "sh":
		shell = "/bin/sh"
	}
	if cols <= 0 {
		cols = 100
	}
	if rows <= 0 {
		rows = 30
	}

	home, _ := os.UserHomeDir()
	if home == "" {
		home = "/tmp"
	}

	cmd := exec.Command(shell, "-l")
	cmd.Dir = home

	// Ensure Apple Silicon & Intel Homebrew paths are always discoverable inside LaunchAgent shells.
	basePath := os.Getenv("PATH")
	extraPaths := "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
	mergedPath := extraPaths
	if basePath != "" {
		mergedPath = basePath + ":" + extraPaths
	}
	env := make([]string, 0, len(os.Environ())+5)
	for _, kv := range os.Environ() {
		if strings.HasPrefix(kv, "PATH=") || strings.HasPrefix(kv, "TERM=") || strings.HasPrefix(kv, "COLORTERM=") {
			continue
		}
		env = append(env, kv)
	}
	env = append(env,
		"PATH="+mergedPath,
		"HOME="+home,
		"TERM=xterm-256color",
		"COLORTERM=truecolor",
		"LANG=en_US.UTF-8",
	)
	cmd.Env = env

	ptmx, err := pty.StartWithSize(cmd, &pty.Winsize{
		Rows: uint16(rows),
		Cols: uint16(cols),
	})
	if err != nil {
		return nil, err
	}
	return &darwinPTY{cmd: cmd, ptmx: ptmx}, nil
}
