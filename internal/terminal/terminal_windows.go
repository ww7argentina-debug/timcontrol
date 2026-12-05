//go:build windows

package terminal

import (
	"fmt"
	"io"
	"os/exec"
	"strings"
	"sync"

	"github.com/UserExistsError/conpty"
)

type conptySession struct {
	cpty *conpty.ConPty
	once sync.Once
}

func (c *conptySession) Read(p []byte) (int, error)  { return c.cpty.Read(p) }
func (c *conptySession) Write(p []byte) (int, error) { return c.cpty.Write(p) }
func (c *conptySession) Resize(cols, rows int) error {
	if cols <= 0 {
		cols = 80
	}
	if rows <= 0 {
		rows = 24
	}
	return c.cpty.Resize(cols, rows)
}
func (c *conptySession) Close() error {
	var err error
	c.once.Do(func() {
		err = c.cpty.Close()
	})
	return err
}

type pipeSession struct {
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	stdout io.ReadCloser
	once   sync.Once
}

func (p *pipeSession) Read(b []byte) (int, error)  { return p.stdout.Read(b) }
func (p *pipeSession) Write(b []byte) (int, error) { return p.stdin.Write(b) }
func (p *pipeSession) Resize(int, int) error       { return nil }
func (p *pipeSession) Close() error {
	p.once.Do(func() {
		_ = p.stdin.Close()
		_ = p.stdout.Close()
		if p.cmd.Process != nil {
			_ = p.cmd.Process.Kill()
		}
	})
	return nil
}

// Start opens a full-privilege Windows interactive terminal (ConPTY PowerShell/CMD with pipe fallback).
func Start(shell string, cols, rows int) (Session, error) {
	if cols <= 0 {
		cols = 100
	}
	if rows <= 0 {
		rows = 30
	}
	cmdLine := strings.TrimSpace(shell)
	switch strings.ToLower(cmdLine) {
	case "", "powershell", "pwsh":
		if _, err := exec.LookPath("pwsh.exe"); err == nil {
			cmdLine = "pwsh.exe -NoLogo"
		} else if _, err := exec.LookPath("powershell.exe"); err == nil {
			cmdLine = "powershell.exe -NoLogo"
		} else {
			cmdLine = "cmd.exe"
		}
	case "cmd", "cmd.exe":
		cmdLine = "cmd.exe"
	}

	if conpty.IsConPtyAvailable() {
		cpty, err := conpty.Start(cmdLine, conpty.ConPtyDimensions(cols, rows))
		if err == nil {
			return &conptySession{cpty: cpty}, nil
		}
	}

	// Fallback if ConPTY isn't supported (e.g. older Windows Server 2016)
	cmd := exec.Command("powershell.exe", "-NoLogo", "-NoExit")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("stdin pipe: %w", err)
	}
	pr, pw := io.Pipe()
	cmd.Stdout = pw
	cmd.Stderr = pw
	if err := cmd.Start(); err != nil {
		_ = pw.Close()
		_ = pr.Close()
		return nil, err
	}
	go func() {
		_ = cmd.Wait()
		_ = pw.Close()
	}()
	return &pipeSession{cmd: cmd, stdin: stdin, stdout: pr}, nil
}
