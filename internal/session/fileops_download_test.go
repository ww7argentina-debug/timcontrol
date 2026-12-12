package session

import (
	"bytes"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

func TestDownloadTreeAndBinaryFlowControl(t *testing.T) {
	tmp := t.TempDir()
	dir := filepath.Join(tmp, "ProjectDocs")
	sub := filepath.Join(dir, "nested")
	emptySub := filepath.Join(dir, "empty_folder")
	if err := os.MkdirAll(sub, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(emptySub, 0755); err != nil {
		t.Fatal(err)
	}
	// Create a 5.5 MB file (> maxDownloadInFlight * 512KB = 4MB) to exercise sliding-window ACK flow control!
	bigSize := 11*512*1024 + 1234
	bigData := make([]byte, bigSize)
	for i := range bigData {
		bigData[i] = byte((i * 31) % 253)
	}
	bigFile := filepath.Join(sub, "report.bin")
	if err := os.WriteFile(bigFile, bigData, 0644); err != nil {
		t.Fatal(err)
	}
	topFile := filepath.Join(tmp, "notes.txt")
	if err := os.WriteFile(topFile, []byte("hello wangcontrol"), 0644); err != nil {
		t.Fatal(err)
	}

	fm := newFileManager()
	defer fm.closeAll()

	// 1. download_tree returns folders (including empty_folder) + files with POSIX relative paths
	treeCh := make(chan protocol.FileResp, 1)
	fm.handle(protocol.FileReq{
		ReqID: "tree1",
		Op:    "download_tree",
		Paths: []string{dir, topFile},
	}, nil, nil, func(resp protocol.FileResp) {
		treeCh <- resp
	}, nil)

	select {
	case resp := <-treeCh:
		if !resp.OK {
			t.Fatalf("download_tree failed: %s", resp.Error)
		}
		if resp.TotalFiles != 2 {
			t.Fatalf("TotalFiles=%d, want 2", resp.TotalFiles)
		}
		if resp.TotalSize != int64(bigSize+len("hello wangcontrol")) {
			t.Fatalf("TotalSize=%d, want %d", resp.TotalSize, bigSize+len("hello wangcontrol"))
		}
		foundEmpty := false
		foundNested := false
		for _, e := range resp.TreeEntries {
			if e.IsDir && e.RelPath == "ProjectDocs/empty_folder" {
				foundEmpty = true
			}
			if !e.IsDir && e.RelPath == "ProjectDocs/nested/report.bin" {
				foundNested = true
			}
		}
		if !foundEmpty || !foundNested {
			t.Fatalf("missing expected tree entries: empty=%v nested=%v entries=%+v", foundEmpty, foundNested, resp.TreeEntries)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("download_tree timed out")
	}

	// 2. Binary download with sliding-window ACKs roundtrips all 5.5 MB byte-for-byte
	var recvMu sync.Mutex
	var received bytes.Buffer
	var chunkCount int
	eofCh := make(chan protocol.FileResp, 1)

	fm.handle(protocol.FileReq{
		ReqID:      "dl1",
		Op:         "download",
		Path:       bigFile,
		TransferID: "dl-big",
		Binary:     true,
	}, nil, nil, func(resp protocol.FileResp) {
		eofCh <- resp
	}, func(pkt []byte) error {
		if len(pkt) < 2 || pkt[0] != protocol.MsgFileDownloadBin {
			t.Errorf("unexpected bin msg type %d", pkt[0])
			return nil
		}
		seq, tid, data, ok := protocol.DecodeFileChunkBin(pkt[1:])
		if !ok || tid != "dl-big" {
			t.Errorf("failed to decode download bin chunk: ok=%v tid=%q", ok, tid)
			return nil
		}
		recvMu.Lock()
		received.Write(data)
		chunkCount++
		recvMu.Unlock()
		// Simulate client sending MsgFileChunkAck back to release flow-control window
		ack := protocol.EncodeFileChunkAck(seq, true, tid, "")
		fm.handleDownloadAck(ack[1:])
		return nil
	})

	select {
	case resp := <-eofCh:
		if !resp.OK || !resp.EOF {
			t.Fatalf("download failed: %+v", resp)
		}
		if resp.TotalSize != int64(bigSize) {
			t.Fatalf("resp TotalSize=%d, want %d", resp.TotalSize, bigSize)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("binary download timed out (flow-control deadlock?)")
	}

	if chunkCount != 12 {
		t.Fatalf("chunkCount=%d, want 12", chunkCount)
	}
	if !bytes.Equal(received.Bytes(), bigData) {
		t.Fatalf("downloaded content mismatch: got %d bytes, want %d bytes", received.Len(), len(bigData))
	}
}
