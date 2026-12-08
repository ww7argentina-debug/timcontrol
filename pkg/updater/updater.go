package updater

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/wangcontrol/wangcontrol/pkg/config"
)

type ReleaseInfo struct {
	TagName string `json:"tag_name"`
	Name    string `json:"name"`
	HTMLURL string `json:"html_url"`
	Assets  []struct {
		ID                 int64  `json:"id"`
		Name               string `json:"name"`
		URL                string `json:"url"`
		BrowserDownloadURL string `json:"browser_download_url"`
		Size               int64  `json:"size"`
	} `json:"assets"`
}

type UpgradeResult struct {
	Updated        bool   `json:"updated"`
	CurrentVersion string `json:"current_version"`
	LatestVersion  string `json:"latest_version"`
	AssetName      string `json:"asset_name,omitempty"`
	Message        string `json:"message"`
}

func normalizeVer(v string) string {
	return strings.TrimPrefix(strings.TrimSpace(v), "v")
}

// ExpectedAssetName returns the exact GitHub Release binary asset name for component ("agent" or "relay").
func ExpectedAssetName(component string) string {
	ext := ""
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	return fmt.Sprintf("wangcontrol-%s-%s-%s%s", component, runtime.GOOS, runtime.GOARCH, ext)
}

// FetchLatestRelease queries GitHub Releases API (works for both private repos with token and public repos).
func FetchLatestRelease(repo, token string) (*ReleaseInfo, error) {
	if repo == "" {
		repo = config.DefaultGitHubRepo
	}
	client := &http.Client{Timeout: 20 * time.Second}
	url := fmt.Sprintf("https://api.github.com/repos/%s/releases/latest", repo)
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "WangControl/"+config.Version)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}

	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return nil, fmt.Errorf("未找到可用更新包，请检查网络后重试")
	}
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return nil, fmt.Errorf("更新服务返回异常 (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	var rel ReleaseInfo
	if err := json.NewDecoder(resp.Body).Decode(&rel); err != nil {
		return nil, err
	}
	return &rel, nil
}

// CleanOldBackups removes any leftover *.old* backup binaries left behind by previous Windows upgrades.
func CleanOldBackups(exePath string) {
	if exePath == "" {
		return
	}
	matches, _ := filepath.Glob(exePath + ".old*")
	for _, p := range matches {
		_ = os.Remove(p)
	}
}

// SelfUpgrade downloads the latest binary from GitHub Releases and replaces the running executable atomically.
func SelfUpgrade(component, repo, token string, force bool) (*UpgradeResult, error) {
	exePath, err := os.Executable()
	if err != nil {
		return nil, err
	}
	if resolved, err := filepath.EvalSymlinks(exePath); err == nil {
		exePath = resolved
	}
	return UpgradeExecutableAt(component, exePath, config.Version, repo, token, force)
}

// UpgradeExecutableAt downloads the latest release binary for component and replaces targetExe safely.
func UpgradeExecutableAt(component, targetExe, currentVer, repo, token string, force bool) (*UpgradeResult, error) {
	if repo == "" {
		repo = config.DefaultGitHubRepo
	}
	if token == "" {
		token = os.Getenv("GITHUB_TOKEN")
		if token == "" {
			token = os.Getenv("GH_TOKEN")
		}
	}

	rel, err := FetchLatestRelease(repo, token)
	if err != nil {
		return nil, err
	}

	curVer := normalizeVer(currentVer)
	latestVer := normalizeVer(rel.TagName)
	if !force && curVer != "" && curVer == latestVer {
		return &UpgradeResult{
			Updated:        false,
			CurrentVersion: curVer,
			LatestVersion:  latestVer,
			Message:        fmt.Sprintf("当前已是最新版本 v%s", curVer),
		}, nil
	}

	wantAsset := ExpectedAssetName(component)
	var downloadURL string
	for _, a := range rel.Assets {
		if a.Name == wantAsset {
			if token != "" {
				// GitHub API asset endpoint works seamlessly on Private repos with Bearer token
				downloadURL = a.URL
			} else {
				downloadURL = a.BrowserDownloadURL
			}
			break
		}
	}
	if downloadURL == "" {
		return nil, fmt.Errorf("版本 %s 中未找到匹配当前系统的安装包: %s", rel.TagName, wantAsset)
	}

	tmpPath := fmt.Sprintf("%s.new.%d", targetExe, time.Now().UnixNano())
	if err := downloadAsset(downloadURL, token, tmpPath); err != nil {
		_ = os.Remove(tmpPath)
		return nil, err
	}

	if err := replaceBinary(targetExe, tmpPath); err != nil {
		_ = os.Remove(tmpPath)
		return nil, err
	}

	msg := fmt.Sprintf("已升级到 v%s（%s）", latestVer, wantAsset)
	if curVer != "" {
		msg = fmt.Sprintf("已从 v%s 升级到 v%s（%s）", curVer, latestVer, wantAsset)
	}
	return &UpgradeResult{
		Updated:        true,
		CurrentVersion: curVer,
		LatestVersion:  latestVer,
		AssetName:      wantAsset,
		Message:        msg,
	}, nil
}

func downloadAsset(url, token, dstPath string) error {
	// For public GitHub release binaries (no private token), try direct download first with a 25s
	// budget (overseas VPSs finish 13MB in 1~3s). If mainland China broadband stalls or errors,
	// seamlessly switch to China mirror gh-proxy.com (~3~6s) with strict size/binary validation,
	// falling back to a full 4-minute direct attempt if the mirror is unavailable.
	if token == "" && strings.HasPrefix(url, "https://github.com/") {
		if err := downloadAssetOnce(url, "", dstPath, 25*time.Second); err == nil {
			return nil
		} else {
			log.Printf("[updater] direct download slow/failed (%v), switching to China accelerator mirror...", err)
		}
		mirrorURL := "https://gh-proxy.com/" + url
		if err := downloadAssetOnce(mirrorURL, "", dstPath, 2*time.Minute); err == nil {
			return nil
		} else {
			log.Printf("[updater] accelerator mirror failed (%v), retrying direct download...", err)
		}
		return downloadAssetOnce(url, "", dstPath, 4*time.Minute)
	}
	return downloadAssetOnce(url, token, dstPath, 5*time.Minute)
}

func downloadAssetOnce(url, token, dstPath string, timeout time.Duration) error {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	client := &http.Client{
		Transport: &http.Transport{
			Proxy:                 http.ProxyFromEnvironment,
			ResponseHeaderTimeout: 18 * time.Second,
		},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "WangControl/"+config.Version)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Accept", "application/octet-stream")
	}

	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("下载失败 HTTP %d", resp.StatusCode)
	}

	_ = os.Remove(dstPath)
	f, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0755)
	if err != nil {
		return err
	}
	written, copyErr := io.Copy(f, resp.Body)
	closeErr := f.Close()
	if copyErr != nil {
		_ = os.Remove(dstPath)
		return copyErr
	}
	if closeErr != nil {
		_ = os.Remove(dstPath)
		return closeErr
	}
	// Integrity guard: ensure full Content-Length received and binary is not a tiny HTML error page.
	if resp.ContentLength > 0 && written != resp.ContentLength {
		_ = os.Remove(dstPath)
		return fmt.Errorf("下载不完整 (%d/%d bytes)", written, resp.ContentLength)
	}
	if written < 1024*1024 {
		_ = os.Remove(dstPath)
		return fmt.Errorf("下载产物异常偏小 (%d bytes)", written)
	}
	return nil
}

func replaceBinary(exePath, tmpPath string) error {
	if runtime.GOOS == "windows" {
		// Sweep unlocked stale backups first, then rename to a UNIQUE timestamped .old.<ns> path!
		// Using a unique name guarantees os.Rename never fails with "Access is denied" even if an
		// earlier .old file is still locked by a slow-exiting worker or antivirus scanner.
		CleanOldBackups(exePath)
		if _, statErr := os.Stat(exePath); statErr == nil {
			oldPath := fmt.Sprintf("%s.old.%d", exePath, time.Now().UnixNano())
			if err := os.Rename(exePath, oldPath); err != nil {
				return fmt.Errorf("重命名旧程序失败（请使用管理员权限）: %w", err)
			}
			if err := os.Rename(tmpPath, exePath); err != nil {
				_ = os.Rename(oldPath, exePath)
				return fmt.Errorf("替换新程序失败: %w", err)
			}
			_ = os.Remove(oldPath)
			return nil
		}
		if err := os.Rename(tmpPath, exePath); err != nil {
			return fmt.Errorf("写入新程序失败: %w", err)
		}
		return nil
	}
	// On Unix/Linux, atomic rename replaces the inode cleanly while the old process keeps running.
	if err := os.Chmod(tmpPath, 0755); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, exePath); err != nil {
		return err
	}
	syncUnraidFlashBinary(exePath)
	return nil
}

// ScheduleServiceRestart restarts the OS service asynchronously so remote upgrade responses can flush first.
func ScheduleServiceRestart(component string) {
	go func() {
		time.Sleep(800 * time.Millisecond)
		if err := RestartServiceNow(component); err != nil {
			log.Printf("[updater] RestartServiceNow(%s) failed: %v — exiting with code 1 to trigger SCM auto-restart", component, err)
			// Fallback: non-zero exit lets Windows SCM Failure Actions / systemd Restart=always boot the new binary!
			os.Exit(1)
		}
		log.Printf("[updater] scheduled OS service restart helper for %s", component)
	}()
}
