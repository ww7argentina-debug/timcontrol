//go:build windows

package encoder

import (
	"archive/zip"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

const (
	managedFFmpegDir  = `C:\ProgramData\WangControl\bin`
	managedFFmpegPath = `C:\ProgramData\WangControl\bin\ffmpeg.exe`
)

var (
	ensureFFmpegMu sync.Mutex
	ffmpegMirrors  = []string{
		"https://gh-proxy.com/https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip",
		"https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip",
		"https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip",
	}
)

// EnsureFFmpeg ensures ffmpeg.exe is available on Windows for zero-config NVIDIA/AMD/Intel H.264
// hardware encoding. If ffmpeg is already present anywhere on the machine it returns immediately;
// otherwise it downloads Gyan.dev FFmpeg Essentials via China-friendly mirrors and extracts ONLY
// ffmpeg.exe into C:\ProgramData\WangControl\bin\ffmpeg.exe atomically.
func EnsureFFmpeg(ctx context.Context) (string, error) {
	if p := findFFmpeg(); p != "" {
		return p, nil
	}

	ensureFFmpegMu.Lock()
	defer ensureFFmpegMu.Unlock()

	if p := findFFmpeg(); p != "" {
		return p, nil
	}

	if err := os.MkdirAll(managedFFmpegDir, 0755); err != nil {
		return "", fmt.Errorf("create ffmpeg dir: %w", err)
	}

	var lastErr error
	for _, mirror := range ffmpegMirrors {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		log.Printf("[encoder] provisioning ffmpeg.exe from %s", mirror)
		if err := downloadAndExtractFFmpegZip(ctx, mirror, managedFFmpegPath); err == nil {
			ResetProbeCache()
			log.Printf("[encoder] provisioned ffmpeg.exe -> %s", managedFFmpegPath)
			return managedFFmpegPath, nil
		} else {
			lastErr = err
			log.Printf("[encoder] ffmpeg mirror failed (%s): %v", mirror, err)
		}
	}

	// Secondary fallback: winget if available on the machine
	if winget, err := exec.LookPath("winget"); err == nil && winget != "" && ctx.Err() == nil {
		cmd := exec.CommandContext(ctx, winget,
			"install", "--id", "Gyan.FFmpeg.Essentials", "-e", "--silent",
			"--accept-package-agreements", "--accept-source-agreements",
		)
		hideConsoleWindow(cmd)
		if err := cmd.Run(); err == nil {
			if p := findFFmpeg(); p != "" {
				ResetProbeCache()
				log.Printf("[encoder] provisioned ffmpeg via winget -> %s", p)
				return p, nil
			}
		}
	}

	if lastErr == nil {
		lastErr = errors.New("all ffmpeg provisioning mirrors failed")
	}
	return "", lastErr
}

// EnsureFFmpegBackground silently provisions ffmpeg.exe in the background on Windows hosts
// that do not have FFmpeg installed yet, unlocking GPU H.264 encoding without blocking startup.
func EnsureFFmpegBackground(ctx context.Context) {
	if HasFFmpeg() {
		return
	}
	// Let network interfaces & service startup settle before downloading
	select {
	case <-ctx.Done():
		return
	case <-time.After(8 * time.Second):
	}
	for attempt := 0; attempt < 2; attempt++ {
		if HasFFmpeg() {
			return
		}
		dlCtx, cancel := context.WithTimeout(ctx, 4*time.Minute)
		_, err := EnsureFFmpeg(dlCtx)
		cancel()
		if err == nil {
			return
		}
		if attempt == 0 {
			select {
			case <-ctx.Done():
				return
			case <-time.After(10 * time.Minute):
			}
		}
	}
}

func downloadAndExtractFFmpegZip(ctx context.Context, url, destPath string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) WANGControl/1.0")

	client := &http.Client{
		Transport: &http.Transport{
			Proxy:                 http.ProxyFromEnvironment,
			ResponseHeaderTimeout: 20 * time.Second,
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}

	tmpZip, err := os.CreateTemp(managedFFmpegDir, ".ffmpeg-dl-*.zip")
	if err != nil {
		return err
	}
	tmpZipPath := tmpZip.Name()
	defer os.Remove(tmpZipPath)

	if _, err := io.Copy(tmpZip, resp.Body); err != nil {
		_ = tmpZip.Close()
		return err
	}
	if err := tmpZip.Close(); err != nil {
		return err
	}

	zr, err := zip.OpenReader(tmpZipPath)
	if err != nil {
		return fmt.Errorf("open zip: %w", err)
	}
	defer zr.Close()

	var ffEntry *zip.File
	for _, f := range zr.File {
		norm := strings.ToLower(strings.ReplaceAll(f.Name, `\`, "/"))
		if !f.FileInfo().IsDir() && (norm == "ffmpeg.exe" || strings.HasSuffix(norm, "/ffmpeg.exe")) {
			ffEntry = f
			break
		}
	}
	if ffEntry == nil {
		return errors.New("ffmpeg.exe not found inside archive")
	}

	rc, err := ffEntry.Open()
	if err != nil {
		return err
	}
	defer rc.Close()

	tmpExe, err := os.CreateTemp(managedFFmpegDir, ".ffmpeg-new-*.exe")
	if err != nil {
		return err
	}
	tmpExePath := tmpExe.Name()
	defer os.Remove(tmpExePath)

	if _, err := io.Copy(tmpExe, rc); err != nil {
		_ = tmpExe.Close()
		return err
	}
	if err := tmpExe.Close(); err != nil {
		return err
	}

	// Quick sanity verification before atomically moving into place
	verifyCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	verifyCmd := exec.CommandContext(verifyCtx, tmpExePath, "-version")
	hideConsoleWindow(verifyCmd)
	if err := verifyCmd.Run(); err != nil {
		return fmt.Errorf("downloaded ffmpeg failed verification: %w", err)
	}

	_ = os.Remove(destPath)
	if err := os.Rename(tmpExePath, destPath); err != nil {
		return fmt.Errorf("install ffmpeg.exe: %w", err)
	}
	return nil
}
