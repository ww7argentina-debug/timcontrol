//go:build darwin

package audio

/*
#cgo CFLAGS: -x objective-c -fobjc-arc -mmacosx-version-min=13.0
#cgo LDFLAGS: -framework ScreenCaptureKit -framework CoreMedia -framework AudioToolbox -framework CoreAudio -framework Foundation -framework CoreGraphics
#include "audio_darwin.h"
*/
import "C"

import (
	"context"
	"fmt"
	"sync"
	"sync/atomic"
	"unsafe"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

type darwinAudioSink struct {
	preferAAC bool
	adpcm     IMAADPCMEncoder
	onFrame   FrameCallback
	cancel    context.CancelFunc
	errOnce   sync.Once
	err       error
}

var (
	darwinAudioMu      sync.RWMutex
	darwinAudioNextID  atomic.Uint64
	darwinAudioSinks   = make(map[uint64]*darwinAudioSink)
)

//export wcDarwinOnAudioFrame
func wcDarwinOnAudioFrame(handle C.uint64_t, codec C.uint8_t, data *C.uint8_t, dataLen C.int) {
	if data == nil || dataLen <= 0 {
		return
	}
	darwinAudioMu.RLock()
	sink := darwinAudioSinks[uint64(handle)]
	darwinAudioMu.RUnlock()
	if sink == nil {
		return
	}

	raw := C.GoBytes(unsafe.Pointer(data), dataLen)
	var err error
	if uint8(codec) == protocol.AudioCodecAAC {
		err = sink.onFrame(protocol.AudioCodecAAC, Channels, SampleRate, raw)
	} else {
		// Fallback PCM16 -> IMA-ADPCM 4:1 when client requested non-AAC
		blk := sink.adpcm.EncodeStereoBlock(raw)
		err = sink.onFrame(protocol.AudioCodecADPCM, Channels, SampleRate, blk)
	}
	if err != nil {
		sink.errOnce.Do(func() {
			sink.err = err
			sink.cancel()
		})
	}
}

func probePlatformCapabilities() Capabilities {
	mask := int(C.wc_darwin_audio_probe())
	avail := (mask & 1) != 0
	aacOK := (mask & 2) != 0
	muteOK := (mask & 4) != 0
	if !avail {
		return Capabilities{}
	}
	backend := "screencapturekit-adpcm"
	if aacOK {
		backend = "screencapturekit-aac"
	}
	return Capabilities{
		Available:  true,
		Backend:    backend,
		AACOK:      aacOK,
		MuteRemote: muteOK,
	}
}

func streamPlatformAudio(ctx context.Context, opts StreamOptions, onFrame FrameCallback) error {
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	id := darwinAudioNextID.Add(1)
	sink := &darwinAudioSink{
		preferAAC: opts.PreferAAC,
		onFrame:   onFrame,
		cancel:    cancel,
	}
	darwinAudioMu.Lock()
	darwinAudioSinks[id] = sink
	darwinAudioMu.Unlock()
	defer func() {
		darwinAudioMu.Lock()
		delete(darwinAudioSinks, id)
		darwinAudioMu.Unlock()
	}()

	preferAAC := C.int(0)
	if opts.PreferAAC {
		preferAAC = 1
	}
	muteRemote := C.int(0)
	if opts.MuteRemoteSpeaker {
		muteRemote = 1
	}

	var errBuf [256]C.char
	ptr := C.wc_darwin_audio_start(C.uint64_t(id), preferAAC, muteRemote, &errBuf[0], C.int(len(errBuf)))
	if ptr == nil {
		return fmt.Errorf("ScreenCaptureKit audio failed: %s", C.GoString(&errBuf[0]))
	}
	defer C.wc_darwin_audio_stop(ptr)

	<-runCtx.Done()
	if sink.err != nil {
		return sink.err
	}
	return ctx.Err()
}

func testDarwinAACEncode(pcm []byte) (emitted int, totalBytes int) {
	if len(pcm) == 0 {
		return 0, 0
	}
	var outBytes C.int
	n := int(C.wc_darwin_test_aac_encode((*C.uint8_t)(unsafe.Pointer(&pcm[0])), C.int(len(pcm)), &outBytes))
	return n, int(outBytes)
}
