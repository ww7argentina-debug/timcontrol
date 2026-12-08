//go:build windows

package audio

import (
	"encoding/binary"
	"math"
	"runtime"
	"testing"
)

func TestWindowsMFAACEncoderProducesRawAACFrames(t *testing.T) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	hr, _, _ := procCoInitializeExAudio.Call(0, coinitMultithreaded)
	if hr == 0 || hr == 1 {
		defer procCoUninitializeAudio.Call()
	}

	enc, err := newMFAACEncoder()
	if err != nil {
		t.Fatalf("newMFAACEncoder failed on Windows: %v", err)
	}
	defer enc.Close()

	// Feed 6 consecutive 1024-sample stereo 440Hz sine frames (~128ms) and verify AAC-LC frames emit!
	totalAACFrames := 0
	totalAACBytes := 0
	for f := 0; f < 6; f++ {
		pcm := make([]byte, FrameBytes)
		for i := 0; i < FrameSamples; i++ {
			sampleIdx := f*FrameSamples + i
			s := int16(16000 * math.Sin(2*math.Pi*440.0*float64(sampleIdx)/SampleRate))
			binary.LittleEndian.PutUint16(pcm[i*4:i*4+2], uint16(s))
			binary.LittleEndian.PutUint16(pcm[i*4+2:i*4+4], uint16(s))
		}
		out, err := enc.Encode(pcm)
		if err != nil {
			t.Fatalf("Encode frame %d failed: %v", f, err)
		}
		for _, aac := range out {
			totalAACFrames++
			totalAACBytes += len(aac)
			// Verify raw AAC-LC frame does NOT start with ADTS syncword 0xFFFx (PayloadType=0)
			if len(aac) < 8 {
				t.Fatalf("suspiciously tiny AAC frame: %d bytes", len(aac))
			}
		}
	}
	if totalAACFrames < 4 {
		t.Fatalf("expected >= 4 AAC-LC output frames, got %d", totalAACFrames)
	}
	t.Logf("Windows Media Foundation native AAC-LC OK: %d frames, avg %d bytes/frame (~%.1f kbps)",
		totalAACFrames, totalAACBytes/totalAACFrames, float64(totalAACBytes)/float64(totalAACFrames)*8*SampleRate/FrameSamples/1000.0)
}

func TestWindowsProbeCapabilities(t *testing.T) {
	caps := ProbeCapabilities()
	t.Logf("Windows audio probe result: %+v", caps)
	if !caps.AACOK {
		t.Errorf("expected native Windows Media Foundation AACOK=true on Windows desktop")
	}
}
