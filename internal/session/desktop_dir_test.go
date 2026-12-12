package session

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/wangcontrol/wangcontrol/pkg/config"
	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

func TestGetWindowsDisplayScale(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("windows only")
	}
	info, err := GetWindowsDisplayScale(0)
	if err != nil {
		t.Fatalf("GetWindowsDisplayScale(0) failed: %v", err)
	}
	if info.Current < 100 || len(info.Available) == 0 {
		t.Fatalf("unexpected DPI info: %+v", info)
	}
	t.Logf("LIVE Windows 11 Display 0 DPI -> dev=%s current=%d%% recommended=%d%% available=%v",
		info.DeviceName, info.Current, info.Recommended, info.Available)
}

func TestActiveDesktopDir(t *testing.T) {
	dir := activeDesktopDir()
	if dir == "" {
		t.Fatal("activeDesktopDir returned empty string")
	}
	t.Logf("Resolved activeDesktopDir: %s", dir)
}

func TestResolveDropTargetFallback(t *testing.T) {
	dir, kind := resolveDropTarget(0, 0, WindowAtPointInfo{})
	if dir == "" {
		t.Fatal("resolveDropTarget returned empty path")
	}
	if kind != "folder" && kind != "desktop" {
		t.Fatalf("unexpected kind %q", kind)
	}
	t.Logf("resolveDropTarget(0,0) -> kind=%s path=%s", kind, dir)
}

func TestBinaryFileChunkUploadRoundtrip(t *testing.T) {
	tmp := t.TempDir()
	dst := filepath.Join(tmp, "gigabit_test.bin")
	fm := newFileManager()
	defer fm.closeAll()

	var startOK bool
	fm.handle(protocol.FileReq{ReqID: "s1", Op: "upload_start", Path: dst, TransferID: "t1"}, nil, nil, func(resp protocol.FileResp) {
		startOK = resp.OK
	}, nil)
	if !startOK {
		t.Fatal("upload_start failed")
	}

	// Write 8 x 512 KB = 4 MB via binary chunks
	chunk := make([]byte, 512*1024)
	for i := range chunk {
		chunk[i] = byte(i % 251)
	}
	tidBytes := []byte("t1")
	for seq := uint32(1); seq <= 8; seq++ {
		pkt := make([]byte, 5+len(tidBytes)+len(chunk))
		pkt[0] = byte(seq >> 24)
		pkt[1] = byte(seq >> 16)
		pkt[2] = byte(seq >> 8)
		pkt[3] = byte(seq)
		pkt[4] = byte(len(tidBytes))
		copy(pkt[5:], tidBytes)
		copy(pkt[5+len(tidBytes):], chunk)

		var ackOK bool
		fm.handleBinaryChunk(pkt, func(gotSeq uint32, ok bool, tid string, errMsg string) {
			if gotSeq != seq || tid != "t1" || !ok {
				t.Fatalf("bad ack seq=%d ok=%v err=%s", gotSeq, ok, errMsg)
			}
			ackOK = ok
		})
		if !ackOK {
			t.Fatalf("missing ack for seq %d", seq)
		}
	}

	var endOK bool
	fm.handle(protocol.FileReq{ReqID: "e1", Op: "upload_end", TransferID: "t1"}, nil, nil, func(resp protocol.FileResp) {
		endOK = resp.OK
	}, nil)
	if !endOK {
		t.Fatal("upload_end failed")
	}

	info, err := os.Stat(dst)
	if err != nil {
		t.Fatalf("stat dst: %v", err)
	}
	if info.Size() != 8*512*1024 {
		t.Fatalf("dst size = %d, want %d", info.Size(), 8*512*1024)
	}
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
