//go:build linux

package audio

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

// detectLinuxPulseEnv discovers the active desktop user's PulseAudio / PipeWire-Pulse runtime directory
// so a root systemd agent can capture desktop audio without manual environment variables.
func detectLinuxPulseEnv() (runtimeDir string, pulseServer string, ok bool) {
	if ps := strings.TrimSpace(os.Getenv("PULSE_SERVER")); ps != "" {
		return os.Getenv("XDG_RUNTIME_DIR"), ps, true
	}
	if xdg := strings.TrimSpace(os.Getenv("XDG_RUNTIME_DIR")); xdg != "" {
		sock := filepath.Join(xdg, "pulse", "native")
		if _, err := os.Stat(sock); err == nil {
			return xdg, "unix:" + sock, true
		}
	}
	// Scan /run/user/<uid>/pulse/native (works for both PulseAudio and PipeWire-Pulse!)
	entries, err := os.ReadDir("/run/user")
	if err != nil {
		return "", "", false
	}
	for _, de := range entries {
		if !de.IsDir() {
			continue
		}
		if _, err := strconv.Atoi(de.Name()); err != nil {
			continue
		}
		dir := filepath.Join("/run/user", de.Name())
		sock := filepath.Join(dir, "pulse", "native")
		if _, err := os.Stat(sock); err == nil {
			return dir, "unix:" + sock, true
		}
	}
	return "", "", false
}

func probePlatformCapabilities() Capabilities {
	if _, err := exec.LookPath("parec"); err != nil {
		return Capabilities{}
	}
	if _, _, ok := detectLinuxPulseEnv(); !ok {
		return Capabilities{}
	}
	_, ffErr := exec.LookPath("ffmpeg")
	aacOK := ffErr == nil
	backend := "pulse-adpcm"
	if aacOK {
		backend = "pulse-aac"
	}
	return Capabilities{
		Available:  true,
		Backend:    backend,
		AACOK:      aacOK,
		MuteRemote: false, // Muting a PulseAudio/PipeWire sink also mutes its .monitor source
	}
}

func streamPlatformAudio(ctx context.Context, opts StreamOptions, onFrame FrameCallback) error {
	parecPath, err := exec.LookPath("parec")
	if err != nil {
		return fmt.Errorf("parec not installed (install pulseaudio-utils or pipewire-pulse)")
	}
	runtimeDir, pulseServer, ok := detectLinuxPulseEnv()
	if !ok {
		return fmt.Errorf("no active PulseAudio / PipeWire desktop session found")
	}

	env := append([]string(nil), os.Environ()...)
	if runtimeDir != "" {
		env = append(env, "XDG_RUNTIME_DIR="+runtimeDir)
	}
	if pulseServer != "" {
		env = append(env, "PULSE_SERVER="+pulseServer)
	}

	recCmd := exec.CommandContext(ctx, parecPath,
		"--raw",
		"--format=s16le",
		fmt.Sprintf("--rate=%d", SampleRate),
		fmt.Sprintf("--channels=%d", Channels),
		"--latency-msec=20",
		"--device=@DEFAULT_MONITOR@",
	)
	recCmd.Env = env
	recOut, err := recCmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := recCmd.Start(); err != nil {
		return fmt.Errorf("start parec: %w", err)
	}
	defer func() {
		if recCmd.Process != nil {
			_ = recCmd.Process.Kill()
		}
		_ = recCmd.Wait()
	}()

	ffPath, ffErr := exec.LookPath("ffmpeg")
	useAAC := opts.PreferAAC && ffErr == nil

	if !useAAC {
		silence := NewSilenceTracker()
		var adpcm IMAADPCMEncoder
		buf := make([]byte, FrameBytes)
		for {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if _, err := io.ReadFull(recOut, buf); err != nil {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				return err
			}
			if !silence.ShouldEmit(buf) {
				continue
			}
			blk := adpcm.EncodeStereoBlock(buf)
			if err := onFrame(protocol.AudioCodecADPCM, Channels, SampleRate, blk); err != nil {
				return err
			}
		}
	}

	// Pipe non-silent PCM16 into ffmpeg AAC-LC (128kbps ADTS) -> strip ADTS header -> raw AAC-LC frames
	ffCmd := exec.CommandContext(ctx, ffPath,
		"-hide_banner", "-loglevel", "error",
		"-f", "s16le",
		"-ar", strconv.Itoa(SampleRate),
		"-ac", strconv.Itoa(Channels),
		"-i", "pipe:0",
		"-c:a", "aac",
		"-b:a", strconv.Itoa(BitrateBps),
		"-profile:a", "aac_low",
		"-flush_packets", "1",
		"-f", "adts",
		"pipe:1",
	)
	ffIn, err := ffCmd.StdinPipe()
	if err != nil {
		return err
	}
	ffOut, err := ffCmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := ffCmd.Start(); err != nil {
		return fmt.Errorf("start ffmpeg aac: %w", err)
	}
	defer func() {
		_ = ffIn.Close()
		if ffCmd.Process != nil {
			_ = ffCmd.Process.Kill()
		}
		_ = ffCmd.Wait()
	}()

	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	var (
		errOnce sync.Once
		runErr  error
	)
	setErr := func(e error) {
		if e == nil {
			return
		}
		errOnce.Do(func() {
			runErr = e
			cancel()
		})
	}

	// Reader goroutine: parse ADTS frames from ffmpeg stdout and emit raw AAC-LC frames
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		var parser ADTSParser
		chunk := make([]byte, 4096)
		for {
			n, rerr := ffOut.Read(chunk)
			if n > 0 {
				if perr := parser.Push(chunk[:n], func(rawAAC []byte) error {
					return onFrame(protocol.AudioCodecAAC, Channels, SampleRate, rawAAC)
				}); perr != nil {
					setErr(perr)
					return
				}
			}
			if rerr != nil {
				if runCtx.Err() == nil && rerr != io.EOF {
					setErr(rerr)
				}
				return
			}
		}
	}()

	// Writer loop: read 1024-sample PCM frames from parec, apply silence suppression, feed ffmpeg
	silence := NewSilenceTracker()
	frame := make([]byte, FrameBytes)
	for {
		if runCtx.Err() != nil {
			break
		}
		if _, err := io.ReadFull(recOut, frame); err != nil {
			if runCtx.Err() == nil {
				setErr(err)
			}
			break
		}
		if !silence.ShouldEmit(frame) {
			continue
		}
		if _, err := ffIn.Write(frame); err != nil {
			if runCtx.Err() == nil {
				setErr(err)
			}
			break
		}
	}
	_ = ffIn.Close()
	wg.Wait()
	if runErr != nil {
		return runErr
	}
	return ctx.Err()
}
