package session

import (
	"bufio"
	"context"
	"encoding/base64"
	"fmt"
	"io"
	"io/fs"
	"math"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

const fileChunkSize = 512 * 1024       // 512 KB per download chunk
const uploadBufSize = 1024 * 1024      // 1 MB buffered disk writer for full-speed Gigabit NVMe/SSD writes
const maxDownloadInFlight = 8          // 8 x 512KB = 4MB sliding window caps renderer memory while saturating 1Gbps LAN
const maxDownloadTreeEntries = 50000   // safety cap for giant directory trees

type uploadEntry struct {
	mu   sync.Mutex
	file *os.File
	buf  *bufio.Writer
}

type downloadEntry struct {
	cancel context.CancelFunc
	ackSeq atomic.Uint32
	ackCh  chan struct{}
}

type fileManager struct {
	mu        sync.Mutex
	uploads   map[string]*uploadEntry
	downloads map[string]*downloadEntry
}

func newFileManager() *fileManager {
	return &fileManager{
		uploads:   make(map[string]*uploadEntry),
		downloads: make(map[string]*downloadEntry),
	}
}

func (fm *fileManager) closeAll() {
	fm.mu.Lock()
	defer fm.mu.Unlock()
	for id, u := range fm.uploads {
		u.mu.Lock()
		_ = u.buf.Flush()
		_ = u.file.Close()
		u.mu.Unlock()
		delete(fm.uploads, id)
	}
	for id, d := range fm.downloads {
		d.cancel()
		delete(fm.downloads, id)
	}
}

func (fm *fileManager) handleDownloadAck(payload []byte) {
	seq, okFlag, tid, _, ok := protocol.DecodeFileChunkAck(payload)
	if !ok || tid == "" {
		return
	}
	fm.mu.Lock()
	d := fm.downloads[tid]
	fm.mu.Unlock()
	if d == nil {
		return
	}
	if !okFlag {
		d.cancel()
		return
	}
	for {
		cur := d.ackSeq.Load()
		if seq <= cur {
			break
		}
		if d.ackSeq.CompareAndSwap(cur, seq) {
			break
		}
	}
	select {
	case d.ackCh <- struct{}{}:
	default:
	}
}

func (fm *fileManager) cancelDownload(tid string) {
	if tid == "" {
		return
	}
	fm.mu.Lock()
	d := fm.downloads[tid]
	fm.mu.Unlock()
	if d != nil {
		d.cancel()
	}
}

func (fm *fileManager) handleBinaryChunk(payload []byte, sendAck func(seq uint32, ok bool, tid string, errMsg string)) {
	seq, tid, data, ok := protocol.DecodeFileChunkBin(payload)
	if !ok {
		return
	}
	fm.mu.Lock()
	u := fm.uploads[tid]
	fm.mu.Unlock()
	if u == nil {
		sendAck(seq, false, tid, "unknown upload transfer "+tid)
		return
	}
	u.mu.Lock()
	_, err := u.buf.Write(data)
	u.mu.Unlock()
	if err != nil {
		sendAck(seq, false, tid, err.Error())
		return
	}
	sendAck(seq, true, tid, "")
}

func (fm *fileManager) handle(req protocol.FileReq, displays []protocol.DisplayInfo, inspector WindowInspector, send func(protocol.FileResp), sendBin func([]byte) error) {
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
		go func(r protocol.FileReq, disps []protocol.DisplayInfo, insp WindowInspector) {
			nx := math.Max(0, math.Min(1, r.X))
			ny := math.Max(0, math.Min(1, r.Y))
			px, py := 0, 0
			hasPoint := len(disps) > 0
			if hasPoint {
				idx := r.DisplayIndex
				if idx < 0 || idx >= len(disps) {
					idx = 0
				}
				d := disps[idx]
				px = d.X + int(math.Round(nx*float64(d.Width)))
				py = d.Y + int(math.Round(ny*float64(d.Height)))
			}
			dir, kind := activeDesktopDir(), "desktop"
			if hasPoint {
				var winInfo WindowAtPointInfo
				if insp != nil {
					winInfo, _ = insp.WindowAtPoint(px, py)
				}
				dir, kind = resolveDropTarget(px, py, winInfo)
			}
			send(protocol.FileResp{
				ReqID:      r.ReqID,
				Op:         "drop_target",
				OK:         true,
				Path:       dir,
				TargetKind: kind,
			})
		}(req, displays, inspector)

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
		go fm.streamDownload(req, send, sendBin)

	case "download_cancel":
		fm.cancelDownload(req.TransferID)
		send(protocol.FileResp{ReqID: req.ReqID, Op: "download_cancel", OK: true, TransferID: req.TransferID})

	case "download_tree":
		go fm.buildDownloadTree(req, send)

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
			old.mu.Lock()
			_ = old.buf.Flush()
			_ = old.file.Close()
			old.mu.Unlock()
		}
		fm.uploads[req.TransferID] = &uploadEntry{
			file: f,
			buf:  bufio.NewWriterSize(f, uploadBufSize),
		}
		fm.mu.Unlock()
		send(protocol.FileResp{ReqID: req.ReqID, Op: "upload_start", OK: true, TransferID: req.TransferID, Path: req.Path})

	case "upload_chunk":
		fm.mu.Lock()
		u := fm.uploads[req.TransferID]
		fm.mu.Unlock()
		if u == nil {
			replyErr(fmt.Errorf("unknown upload transfer %s", req.TransferID))
			return
		}
		raw, err := base64.StdEncoding.DecodeString(req.Data)
		if err != nil {
			replyErr(err)
			return
		}
		u.mu.Lock()
		_, err = u.buf.Write(raw)
		u.mu.Unlock()
		if err != nil {
			replyErr(err)
			return
		}
		send(protocol.FileResp{ReqID: req.ReqID, Op: "upload_chunk", OK: true, TransferID: req.TransferID})

	case "upload_end":
		fm.mu.Lock()
		u := fm.uploads[req.TransferID]
		delete(fm.uploads, req.TransferID)
		fm.mu.Unlock()
		if u != nil {
			u.mu.Lock()
			flushErr := u.buf.Flush()
			closeErr := u.file.Close()
			u.mu.Unlock()
			if flushErr != nil {
				replyErr(flushErr)
				return
			}
			if closeErr != nil {
				replyErr(closeErr)
				return
			}
		}
		send(protocol.FileResp{ReqID: req.ReqID, Op: "upload_end", OK: true, TransferID: req.TransferID})

	default:
		replyErr(fmt.Errorf("unsupported file op: %s", req.Op))
	}
}

func uniqueTopRelName(used map[string]int, rawName string) string {
	name := strings.TrimSpace(rawName)
	if name == "" || name == "." || name == ".." {
		name = "untitled"
	}
	key := strings.ToLower(name)
	n := used[key]
	used[key] = n + 1
	if n == 0 {
		return name
	}
	ext := path.Ext(name)
	stem := strings.TrimSuffix(name, ext)
	return fmt.Sprintf("%s (%d)%s", stem, n+1, ext)
}

func (fm *fileManager) buildDownloadTree(req protocol.FileReq, send func(protocol.FileResp)) {
	sources := req.Paths
	if len(sources) == 0 && req.Path != "" {
		sources = []string{req.Path}
	}
	if len(sources) == 0 {
		send(protocol.FileResp{ReqID: req.ReqID, Op: "download_tree", OK: false, Error: "no source paths provided"})
		return
	}

	var entries []protocol.FileTreeEntry
	var totalBytes int64
	var totalFiles int
	usedTop := make(map[string]int)

	for _, rawSrc := range sources {
		src := strings.TrimSpace(rawSrc)
		if src == "" {
			continue
		}
		info, err := os.Stat(src)
		if err != nil {
			continue
		}
		topName := uniqueTopRelName(usedTop, filepath.Base(src))
		if !info.IsDir() {
			entries = append(entries, protocol.FileTreeEntry{
				RelPath: topName,
				Path:    src,
				Size:    info.Size(),
				IsDir:   false,
			})
			totalBytes += info.Size()
			totalFiles++
			continue
		}

		// Record top-level folder explicitly so empty folders are preserved too
		entries = append(entries, protocol.FileTreeEntry{
			RelPath: topName,
			Path:    src,
			IsDir:   true,
		})
		_ = filepath.WalkDir(src, func(curPath string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil || curPath == src {
				return nil
			}
			if len(entries) >= maxDownloadTreeEntries {
				return fs.SkipAll
			}
			relOS, err := filepath.Rel(src, curPath)
			if err != nil || relOS == "." {
				return nil
			}
			relPosix := topName + "/" + filepath.ToSlash(relOS)
			if d.IsDir() {
				entries = append(entries, protocol.FileTreeEntry{
					RelPath: relPosix,
					Path:    curPath,
					IsDir:   true,
				})
				return nil
			}
			fi, err := d.Info()
			if err != nil {
				return nil
			}
			entries = append(entries, protocol.FileTreeEntry{
				RelPath: relPosix,
				Path:    curPath,
				Size:    fi.Size(),
				IsDir:   false,
			})
			totalBytes += fi.Size()
			totalFiles++
			return nil
		})
	}

	send(protocol.FileResp{
		ReqID:       req.ReqID,
		Op:          "download_tree",
		OK:          true,
		TreeEntries: entries,
		TotalSize:   totalBytes,
		TotalFiles:  totalFiles,
	})
}

func (fm *fileManager) streamDownload(req protocol.FileReq, send func(protocol.FileResp), sendBin func([]byte) error) {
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
	if info.IsDir() {
		send(protocol.FileResp{ReqID: req.ReqID, Op: "download", OK: false, Error: "cannot download directory directly; use download_tree", TransferID: req.TransferID})
		return
	}
	total := info.Size()

	ctx, cancel := context.WithCancel(context.Background())
	dl := &downloadEntry{
		cancel: cancel,
		ackCh:  make(chan struct{}, 16),
	}
	if req.TransferID != "" {
		fm.mu.Lock()
		if prev := fm.downloads[req.TransferID]; prev != nil {
			prev.cancel()
		}
		fm.downloads[req.TransferID] = dl
		fm.mu.Unlock()
		defer func() {
			cancel()
			fm.mu.Lock()
			if fm.downloads[req.TransferID] == dl {
				delete(fm.downloads, req.TransferID)
			}
			fm.mu.Unlock()
		}()
	} else {
		defer cancel()
	}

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

	buf := make([]byte, fileChunkSize)

	// High-speed flow-controlled binary download path (v1.6.4+, zero base64 overhead, <=4MB in flight)
	if req.Binary && sendBin != nil && req.TransferID != "" {
		var seq uint32
		for {
			select {
			case <-ctx.Done():
				send(protocol.FileResp{ReqID: req.ReqID, Op: "download", OK: false, Error: "cancelled", TransferID: req.TransferID})
				return
			default:
			}
			n, rerr := f.Read(buf)
			if n > 0 {
				seq++
				// Wait for sliding-window credit before pushing chunk `seq`
				for seq > maxDownloadInFlight && seq-dl.ackSeq.Load() > maxDownloadInFlight {
					timer := time.NewTimer(30 * time.Second)
					select {
					case <-dl.ackCh:
						timer.Stop()
					case <-ctx.Done():
						timer.Stop()
						send(protocol.FileResp{ReqID: req.ReqID, Op: "download", OK: false, Error: "cancelled", TransferID: req.TransferID})
						return
					case <-timer.C:
						send(protocol.FileResp{ReqID: req.ReqID, Op: "download", OK: false, Error: "download flow-control timeout", TransferID: req.TransferID})
						return
					}
				}
				pkt := protocol.EncodeFileDownloadBin(seq, req.TransferID, buf[:n])
				if werr := sendBin(pkt); werr != nil {
					return
				}
			}
			if rerr == io.EOF {
				send(protocol.FileResp{
					ReqID:      req.ReqID,
					Op:         "download",
					OK:         true,
					Path:       req.Path,
					TransferID: req.TransferID,
					TotalSize:  total,
					EOF:        true,
				})
				return
			}
			if rerr != nil {
				send(protocol.FileResp{ReqID: req.ReqID, Op: "download", OK: false, Error: rerr.Error(), TransferID: req.TransferID})
				return
			}
		}
	}

	// Legacy base64 JSON download path for older controllers (< v1.6.4)
	var offset int64
	for {
		select {
		case <-ctx.Done():
			send(protocol.FileResp{ReqID: req.ReqID, Op: "download", OK: false, Error: "cancelled", TransferID: req.TransferID})
			return
		default:
		}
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
