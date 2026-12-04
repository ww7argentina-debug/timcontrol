package session

import (
	"path/filepath"
	"testing"

	"github.com/timcontrol/timcontrol/pkg/config"
)

func TestActiveDesktopDir(t *testing.T) {
	dir := activeDesktopDir()
	if dir == "" {
		t.Fatal("activeDesktopDir returned empty string")
	}
	t.Logf("Resolved activeDesktopDir: %s", dir)
}

func TestResolveDropTargetFallback(t *testing.T) {
	dir, kind := resolveDropTarget(0, 0)
	if dir == "" {
		t.Fatal("resolveDropTarget returned empty path")
	}
	if kind != "folder" && kind != "desktop" {
		t.Fatalf("unexpected kind %q", kind)
	}
	t.Logf("resolveDropTarget(0,0) -> kind=%s path=%s", kind, dir)
}

func TestAgentConfigRotateAndSave(t *testing.T) {
	tmp := t.TempDir()
	cfgPath := filepath.Join(tmp, "agent.json")
	cfg, err := config.LoadOrCreateAgentConfig(cfgPath)
	if err != nil {
		t.Fatalf("LoadOrCreateAgentConfig: %v", err)
	}
	orig := cfg.GetAccessSecret()
	if orig == "" {
		t.Fatal("expected non-empty initial access secret")
	}

	next := config.RandomHex(8)
	cfg.SetAccessSecret(next)
	if got := cfg.GetAccessSecret(); got != next {
		t.Fatalf("GetAccessSecret = %q, want %q", got, next)
	}
	if err := cfg.Save(); err != nil {
		t.Fatalf("Save: %v", err)
	}

	reloaded, err := config.LoadOrCreateAgentConfig(cfgPath)
	if err != nil {
		t.Fatalf("reload LoadOrCreateAgentConfig: %v", err)
	}
	if got := reloaded.GetAccessSecret(); got != next {
		t.Fatalf("reloaded AccessSecret = %q, want %q", got, next)
	}
}
