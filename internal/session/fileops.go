package session

import (
	"encoding/base64"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"sync"

	"github.com/timcontrol/timcontrol/pkg/protocol"
)

const fileChunkSize = 256 * 1024 // 256 KB per chunk

type fileManager struct {
	mu      sync.Mutex
	uploads map[string]*os.File
}

func newFileManager() *fileManager {
	return &fileManager{
		uploads: make(map[string]*os.File),
	}
}

func (fm *fileManager) closeAll() {
	fm.mu.Lock()
	defer fm.mu.Unlock()
	for id, f := range fm.uploads {
		_ = f.Close()
		delete(fm.uploads, id)
	}
}

func (fm *fileManager) handle(req protocol.FileReq, displays []protocol.DisplayInfo, send func(protocol.FileResp)) {
	replyErr := func(err error) {
		send(protocol.FileResp{
			ReqID: req.ReqID,
			Op:    req.Op,
			OK:    false,
			Error: err.Error(),
		})
	}

	switch req.Op {
	case "desktop_dir":
		send(protocol.FileResp{ReqID: req.ReqID, Op: "desktop_dir", OK: true, Path: activeDesktopDir(), TargetKind: "desktop"})

	case "drop_target":
		go func(r protocol.FileReq, disps []protocol.DisplayInfo) {
			nx := math.Max(0, math.Min(1, r.X))
			ny := math.Max(0, math.Min(1, r.Y))
			px, py := -1, -1
			if len(disps) > 0 {
				idx := r.DisplayIndex
				if idx < 0 || idx >= len(disps) {
					idx = 0
				}
				d := disps[idx]
				px = d.X + int(math.Round(nx*float64(d.Width)))
				py = d.Y + int(math.Round(ny*float64(d.Height)))
			}
			dir, kind := activeDesktopDir(), "desktop"
			if px >= 0 && py >= 0 {
				dir, kind = resolveDropTarget(px, py)
			}
			send(protocol.FileResp{
				ReqID:      r.ReqID,
				Op:         "drop_target",
				OK:         true,
				Path:       dir,
				TargetKind: kind,
			})
		}(req, displays)

	case "roots":
		var entries []protocol.FileEntry
		if runtime.GOOS == "windows" {
			for c := 'A'; c <= 'Z'; c++ {
				root := fmt.Sprintf("%c:\\", c)
				if info, err := os.Stat(root); err == nil && info.IsDir() {
					entries = append(entries, protocol.FileEntry{
						Name:  root,
						Path:  root,
						IsDir: true,
					})
				}
			}
		} else {
			for _, p := range []string{"/", "/root", "/home", "/tmp"} {
				if info, err := os.Stat(p); err == nil && info.IsDir() {
					entries = append(entries, protocol.FileEntry{
						Name:  p,
						Path:  p,
						IsDir: true,
					})
				}
			}
		}
		send(protocol.FileResp{ReqID: req.ReqID, Op: "roots", OK: true, Entries: entries})

	case "list":
		target := req.Path
		if target == "" {
			if runtime.GOOS == "windows" {
				target = `C:\`
			} else {
				target = "/"
			}
		}
		dirEntries, err := os.ReadDir(target)
		if err != nil {
			replyErr(err)
			return
		}
		entries := make([]protocol.FileEntry, 0, len(dirEntries))
		for _, de := range dirEntries {
			info, err := de.Info()
			var size, mod int64
			var mode string
			if err == nil {
				size = info.Size()
				mod = info.ModTime().Unix()
				mode = info.Mode().String()
			}
			entries = append(entries, protocol.FileEntry{
				Name:    de.Name(),
				Path:    filepath.Join(target, de.Name()),
				IsDir:   de.IsDir(),
				Size:    size,
				ModTime: mod,
				Mode:    mode,
			})
		}
		sort.Slice(entries, func(i, j int) bool {
			if entries[i].IsDir != entries[j].IsDir {
				return entries[i].IsDir
			}
			return entries[i].Name < entries[j].Name
		})
		send(protocol.FileResp{ReqID: req.ReqID, Op: "list", OK: true, Path: target, Entries: entries})

	case "mkdir":
		if err := os.MkdirAll(req.Path, 0755); err != nil {
			replyErr(err)
			return
		}
		send(protocol.FileResp{ReqID: req.ReqID, Op: "mkdir", OK: true, Path: req.Path})

	case "delete":
		if req.Path == "" || req.Path == "/" || req.Path == `C:\` {
			replyErr(fmt.Errorf("refusing to delete root directory"))
			return
		}
		if err := os.RemoveAll(req.Path); err != nil {
			replyErr(err)
			return
		}
		send(protocol.FileResp{ReqID: req.ReqID, Op: "delete", OK: true, Path: req.Path})

	case "rename":
		if err := os.Rename(req.Path, req.NewPath); err != nil {
			replyErr(err)
			return
		}
		send(protocol.FileResp{ReqID: req.ReqID, Op: "rename", OK: true, Path: req.NewPath})

	case "download":
		go fm.streamDownload(req, send)

	case "upload_start":
		dir := filepath.Dir(req.Path)
		if dir != "" {
			_ = os.MkdirAll(dir, 0755)
		}
		f, err := os.Create(req.Path)
		if err != nil {
			replyErr(err)
			return
		}
		fm.mu.Lock()
		if old := fm.uploads[req.TransferID]; old != nil {
			_ = old.Close()
		}
		fm.uploads[req.TransferID] = f
		fm.mu.Unlock()
		send(protocol.FileResp{ReqID: req.ReqID, Op: "upload_start", OK: true, TransferID: req.TransferID, Path: req.Path})

	case "upload_chunk":
		fm.mu.Lock()
		f := fm.uploads[req.TransferID]
		fm.mu.Unlock()
		if f == nil {
			replyErr(fmt.Errorf("unknown upload transfer %s", req.TransferID))
			return
		}
		raw, err := base64.StdEncoding.DecodeString(req.Data)
		if err != nil {
			replyErr(err)
			return
		}
		if _, err := f.Write(raw); err != nil {
			replyErr(err)
			return
		}
		send(protocol.FileResp{ReqID: req.ReqID, Op: "upload_chunk", OK: true, TransferID: req.TransferID})

	case "upload_end":
		fm.mu.Lock()
		f := fm.uploads[req.TransferID]
		delete(fm.uploads, req.TransferID)
		fm.mu.Unlock()
		if f != nil {
			_ = f.Close()
		}
		send(protocol.FileResp{ReqID: req.ReqID, Op: "upload_end", OK: true, TransferID: req.TransferID})

	default:
		replyErr(fmt.Errorf("unsupported file op: %s", req.Op))
	}
}

func (fm *fileManager) streamDownload(req protocol.FileReq, send func(protocol.FileResp)) {
	f, err := os.Open(req.Path)
	if err != nil {
		send(protocol.FileResp{ReqID: req.ReqID, Op: "download", OK: false, Error: err.Error(), TransferID: req.TransferID})
		return
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		send(protocol.FileResp{ReqID: req.ReqID, Op: "download", OK: false, Error: err.Error(), TransferID: req.TransferID})
		return
	}
	total := info.Size()
	buf := make([]byte, fileChunkSize)
	var offset int64

	if total == 0 {
		send(protocol.FileResp{
			ReqID:      req.ReqID,
			Op:         "download",
			OK:         true,
			Path:       req.Path,
			TransferID: req.TransferID,
			TotalSize:  0,
			EOF:        true,
		})
		return
	}

	for {
		n, err := f.Read(buf)
		eof := err == io.EOF || offset+int64(n) >= total
		if n > 0 {
			send(protocol.FileResp{
				ReqID:      req.ReqID,
				Op:         "download",
				OK:         true,
				Path:       req.Path,
				TransferID: req.TransferID,
				Data:       base64.StdEncoding.EncodeToString(buf[:n]),
				Offset:     offset,
				TotalSize:  total,
				EOF:        eof,
			})
			offset += int64(n)
		}
		if eof {
			return
		}
		if err != nil {
			send(protocol.FileResp{ReqID: req.ReqID, Op: "download", OK: false, Error: err.Error(), TransferID: req.TransferID})
			return
		}
	}
}
