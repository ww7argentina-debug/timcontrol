//go:build darwin

package audio

import (
	"encoding/binary"
	"math"
	"testing"
)

func TestDarwinAudioToolboxAACEncoder(t *testing.T) {
	// Generate 6 frames (~128ms) of 48kHz stereo 440Hz sine PCM16 and verify native Apple AudioToolbox AAC-LC encoding!
	pcm := make([]byte, FrameBytes*6)
	for i := 0; i < FrameSamples*6; i++ {
		s := int16(16000 * math.Sin(2*math.Pi*440.0*float64(i)/SampleRate))
		binary.LittleEndian.PutUint16(pcm[i*4:i*4+2], uint16(s))
		binary.LittleEndian.PutUint16(pcm[i*4+2:i*4+4], uint16(s))
	}
	emitted, totalBytes := testDarwinAACEncode(pcm)
	if emitted < 4 {
		t.Fatalf("AudioToolbox AAC encode failed or emitted too few frames: %d", emitted)
	}
	t.Logf("macOS AudioToolbox native AAC-LC OK: %d frames, avg %d bytes/frame", emitted, totalBytes/emitted)
}
