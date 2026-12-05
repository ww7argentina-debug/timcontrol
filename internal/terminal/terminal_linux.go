//go:build linux

package terminal

import (
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"

	"github.com/creack/pty"
)

type linuxPTY struct {
	cmd  *exec.Cmd
	ptmx *os.File
	once sync.Once
}

func (l *linuxPTY) Read(p []byte) (int, error)  { return l.ptmx.Read(p) }
func (l *linuxPTY) Write(p []byte) (int, error) { return l.ptmx.Write(p) }
func (l *linuxPTY) Resize(cols, rows int) error {
	if cols <= 0 {
		cols = 80
	}
	if rows <= 0 {
		rows = 24
	}
	return pty.Setsize(l.ptmx, &pty.Winsize{Rows: uint16(rows), Cols: uint16(cols)})
}
func (l *linuxPTY) Close() error {
	l.once.Do(func() {
		_ = l.ptmx.Close()
		if l.cmd.Process != nil {
			// Kill the entire PTY session process group so child commands (journalctl -f, tail, ping) never linger
			_ = syscall.Kill(-l.cmd.Process.Pid, syscall.SIGKILL)
			_ = l.cmd.Process.Kill()
		}
		_ = l.cmd.Wait()
	})
	return nil
}

// Start opens a full-privilege interactive Linux PTY shell (/bin/bash or /bin/sh).
func Start(shell string, cols, rows int) (Session, error) {
	shell = strings.TrimSpace(shell)
	switch strings.ToLower(shell) {
	case "", "bash":
		if _, err := os.Stat("/bin/bash"); err == nil {
			shell = "/bin/bash"
		} else {
			shell = "/bin/sh"
		}
	case "sh":
		shell = "/bin/sh"
	case "zsh":
		if p, err := exec.LookPath("zsh"); err == nil {
			shell = p
		} else {
			shell = "/bin/bash"
		}
	}
	if cols <= 0 {
		cols = 100
	}
	if rows <= 0 {
		rows = 30
	}
	cmd := exec.Command(shell, "-l")
	if fi, err := os.Stat("/root"); err == nil && fi.IsDir() {
		cmd.Dir = "/root"
	}
	cmd.Env = append(os.Environ(), "TERM=xterm-256color", "COLORTERM=truecolor", "HOME=/root")
	ptmx, err := pty.StartWithSize(cmd, &pty.Winsize{
		Rows: uint16(rows),
		Cols: uint16(cols),
	})
	if err != nil {
		return nil, err
	}
	return &linuxPTY{cmd: cmd, ptmx: ptmx}, nil
}
