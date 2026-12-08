package encoder

import (
	"bytes"
	"image"
	"testing"
	"time"
)

func nalUnit(hdr byte, payload ...byte) []byte {
	b := []byte{0, 0, 0, 1, hdr}
	return append(b, payload...)
}

func TestAnnexBAssemblerMergesMultiSliceFrames(t *testing.T) {
	// Simulate libx264 -tune zerolatency (4 sliced-threads per picture) with AUDs:
	// Frame 1 (IDR keyframe): AUD + SPS + PPS + 4 IDR slices (only slice 1 has first_mb_in_slice==0 -> MSB 1)
	// Frame 2 (P delta):      AUD + 4 P slices (only slice 1 has first_mb_in_slice==0 -> MSB 1)
	// Frame 3 (P delta no AUD): 2 P slices delimited strictly by first_mb_in_slice==0
	var stream []byte
	// Frame 1
	stream = append(stream, nalUnit(0x09, 0x10)...)             // AUD
	stream = append(stream, nalUnit(0x67, 0x42, 0xC0, 0x28)...) // SPS
	stream = append(stream, nalUnit(0x68, 0xCE, 0x3C, 0x80)...) // PPS
	stream = append(stream, nalUnit(0x65, 0x88, 0x11)...)       // IDR slice 1 (first_mb=0 -> 0x88 has MSB 1)
	stream = append(stream, nalUnit(0x65, 0x22, 0x12)...)       // IDR slice 2 (first_mb>0 -> 0x22 has MSB 0)
	stream = append(stream, nalUnit(0x65, 0x13, 0x13)...)       // IDR slice 3
	stream = append(stream, nalUnit(0x65, 0x04, 0x14)...)       // IDR slice 4
	// Frame 2
	stream = append(stream, nalUnit(0x09, 0x30)...)       // AUD
	stream = append(stream, nalUnit(0x41, 0x9A, 0x21)...) // P slice 1 (first_mb=0 -> MSB 1)
	stream = append(stream, nalUnit(0x41, 0x31, 0x22)...) // P slice 2 (first_mb>0 -> MSB 0)
	stream = append(stream, nalUnit(0x41, 0x21, 0x23)...) // P slice 3
	stream = append(stream, nalUnit(0x41, 0x11, 0x24)...) // P slice 4
	// Frame 3 (no AUD — must split via first_mb_in_slice==0)
	stream = append(stream, nalUnit(0x41, 0x9E, 0x31)...) // P slice 1 (first_mb=0 -> MSB 1)
	stream = append(stream, nalUnit(0x41, 0x40, 0x32)...) // P slice 2 (first_mb>0 -> MSB 0)

	var asm annexBAssembler
	var units []H264Unit
	emit := func(data []byte, key bool) {
		cp := make([]byte, len(data))
		copy(cp, data)
		units = append(units, H264Unit{Data: cp, Keyframe: key})
	}

	// Feed in tiny 7-byte chunks to verify arbitrary TCP/pipe boundary handling
	for off := 0; off < len(stream); off += 7 {
		end := off + 7
		if end > len(stream) {
			end = len(stream)
		}
		asm.feed(stream[off:end], emit)
	}
	asm.flushEOF(emit)

	if len(units) != 3 {
		t.Fatalf("expected 3 complete Access Units, got %d", len(units))
	}
	if !units[0].Keyframe {
		t.Fatalf("unit 0 should be keyframe")
	}
	if units[1].Keyframe || units[2].Keyframe {
		t.Fatalf("units 1 and 2 should be delta frames")
	}
	// Unit 0 must contain SPS, PPS, and ALL 4 IDR slices (and no AUD)
	for _, want := range [][]byte{
		{0, 0, 0, 1, 0x67, 0x42, 0xC0, 0x28},
		{0, 0, 0, 1, 0x68, 0xCE, 0x3C, 0x80},
		{0, 0, 0, 1, 0x65, 0x88, 0x11},
		{0, 0, 0, 1, 0x65, 0x22, 0x12},
		{0, 0, 0, 1, 0x65, 0x13, 0x13},
		{0, 0, 0, 1, 0x65, 0x04, 0x14},
	} {
		if !bytes.Contains(units[0].Data, want) {
			t.Fatalf("unit 0 missing expected NAL %x", want)
		}
	}
	if bytes.Contains(units[0].Data, []byte{0, 0, 0, 1, 0x09}) {
		t.Fatalf("unit 0 should have AUD stripped cleanly")
	}
	// Unit 1 must contain ALL 4 P slices
	for _, want := range [][]byte{
		{0, 0, 0, 1, 0x41, 0x9A, 0x21},
		{0, 0, 0, 1, 0x41, 0x31, 0x22},
		{0, 0, 0, 1, 0x41, 0x21, 0x23},
		{0, 0, 0, 1, 0x41, 0x11, 0x24},
	} {
		if !bytes.Contains(units[1].Data, want) {
			t.Fatalf("unit 1 missing expected NAL %x", want)
		}
	}
	// Unit 2 must contain BOTH P slices
	for _, want := range [][]byte{
		{0, 0, 0, 1, 0x41, 0x9E, 0x31},
		{0, 0, 0, 1, 0x41, 0x40, 0x32},
	} {
		if !bytes.Contains(units[2].Data, want) {
			t.Fatalf("unit 2 missing expected NAL %x", want)
		}
	}
}

func TestAnnexBAssemblerInjectsSPSPPSToSubsequentIDR(t *testing.T) {
	var stream []byte
	sps := nalUnit(0x67, 0x42, 0xC0, 0x28)
	pps := nalUnit(0x68, 0xCE, 0x3C, 0x80)
	// Frame 1: SPS + PPS + IDR
	stream = append(stream, nalUnit(0x09, 0x10)...)
	stream = append(stream, sps...)
	stream = append(stream, pps...)
	stream = append(stream, nalUnit(0x65, 0x88, 0xAA)...)
	// Frame 2: P frame
	stream = append(stream, nalUnit(0x09, 0x30)...)
	stream = append(stream, nalUnit(0x41, 0x9A, 0xBB)...)
	// Frame 3: Headerless IDR (like NVENC/AMF without repeat-headers)
	stream = append(stream, nalUnit(0x09, 0x10)...)
	stream = append(stream, nalUnit(0x65, 0x88, 0xCC)...)

	var asm annexBAssembler
	var units []H264Unit
	emit := func(data []byte, key bool) {
		cp := make([]byte, len(data))
		copy(cp, data)
		units = append(units, H264Unit{Data: cp, Keyframe: key})
	}
	asm.feed(stream, emit)
	asm.flushEOF(emit)

	if len(units) != 3 {
		t.Fatalf("expected 3 units, got %d", len(units))
	}
	if !units[2].Keyframe {
		t.Fatalf("unit 2 should be keyframe")
	}
	if !bytes.HasPrefix(units[2].Data, append(append([]byte{}, sps...), pps...)) {
		t.Fatalf("subsequent headerless IDR was not prepended with cached SPS+PPS: %x", units[2].Data)
	}
}

func TestLiveH264StreamIfAvailable(t *testing.T) {
	ok, encName := ProbeH264()
	if !ok {
		t.Skip("ffmpeg H.264 encoder not installed on this host")
	}
	t.Logf("Detected live H.264 encoder: %s", encName)

	stream, err := NewH264Stream(256, 256, 30, 1200)
	if err != nil {
		t.Fatalf("NewH264Stream(%s) failed: %v", encName, err)
	}
	defer stream.Close()

	img := image.NewRGBA(image.Rect(0, 0, 256, 256))
	for i := 0; i < 4; i++ {
		img.Pix[i*4] = byte(40 + i*50)
		if err := stream.PushFrame(img); err != nil {
			t.Fatalf("PushFrame %d failed: %v", i, err)
		}
	}

	select {
	case unit := <-stream.Frames():
		if len(unit.Data) < 8 {
			t.Fatalf("encoded frame too short: %d bytes", len(unit.Data))
		}
		t.Logf("Live %s produced first H.264 frame: %d bytes (keyframe=%v)", encName, len(unit.Data), unit.Keyframe)
	case <-time.After(4 * time.Second):
		t.Fatalf("timed out waiting for first H.264 frame from %s", encName)
	}
}
