//go:build darwin

package audio

/*
#include "audio_darwin.h"
*/
import "C"

import (
	"encoding/binary"
	"math"
	"testing"
	"unsafe"
)

func TestDarwinAudioToolboxAACEncoder(t *testing.T) {
	// Generate 6 frames (~128ms) of 48kHz stereo 440Hz sine PCM16 and verify native Apple AudioToolbox AAC-LC encoding!
	pcm := make([]byte, FrameBytes*6)
	for i := 0; i < FrameSamples*6; i++ {
		s := int16(16000 * math.Sin(2*math.Pi*440.0*float64(i)/SampleRate))
		binary.LittleEndian.PutUint16(pcm[i*4:i*4+2], uint16(s))
		binary.LittleEndian.PutUint16(pcm[i*4+2:i*4+4], uint16(s))
	}
	var totalBytes C.int
	emitted := int(C.wc_darwin_test_aac_encode((*C.uint8_t)(unsafe.Pointer(&pcm[0])), C.int(len(pcm)), &totalBytes))
	if emitted < 4 {
		t.Fatalf("AudioToolbox AAC encode failed or emitted too few frames: %d", emitted)
	}
	t.Logf("macOS AudioToolbox native AAC-LC OK: %d frames, avg %d bytes/frame", emitted, int(totalBytes)/emitted)
}
