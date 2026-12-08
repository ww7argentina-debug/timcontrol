package audio

import (
	"encoding/binary"
	"math"
	"testing"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

func TestAudioProtocolRoundTrip(t *testing.T) {
	in := &protocol.AudioPacket{
		Codec:       protocol.AudioCodecAAC,
		Channels:    2,
		SampleRate:  48000,
		Seq:         42,
		TimestampMs: 123456,
		Data:        []byte{0xDE, 0xAD, 0xBE, 0xEF, 0x01, 0x02},
	}
	wire := protocol.EncodeAudioFrame(in)
	if wire[0] != protocol.MsgAudioFrame {
		t.Fatalf("unexpected msg byte: 0x%x", wire[0])
	}
	out, err := protocol.DecodeAudioFrame(wire[1:])
	if err != nil {
		t.Fatalf("DecodeAudioFrame error: %v", err)
	}
	if out.Codec != in.Codec || out.Channels != in.Channels || out.SampleRate != in.SampleRate ||
		out.Seq != in.Seq || out.TimestampMs != in.TimestampMs || len(out.Data) != len(in.Data) {
		t.Fatalf("round-trip mismatch: got %+v want %+v", out, in)
	}
}

func TestPCMResampler44100To48000(t *testing.T) {
	rs := NewPCMResampler(44100, 2)
	src := make([]float32, 4410*2) // 100ms @ 44.1kHz -> ~4800 stereo samples -> 4 full 1024-sample frames
	for i := 0; i < 4410; i++ {
		v := float32(0.5 * math.Sin(2*math.Pi*440*float64(i)/44100))
		src[i*2] = v
		src[i*2+1] = -v
	}
	frames := 0
	if err := rs.PushFloat32(src, func(frame []byte) error {
		if len(frame) != FrameBytes {
			t.Fatalf("expected %d bytes, got %d", FrameBytes, len(frame))
		}
		frames++
		return nil
	}); err != nil {
		t.Fatalf("PushFloat32 error: %v", err)
	}
	if frames < 4 {
		t.Fatalf("expected at least 4 frames from 100ms audio, got %d", frames)
	}
}

func TestSilenceTracker(t *testing.T) {
	st := NewSilenceTracker()
	silent := make([]byte, FrameBytes)
	for i := 0; i < 12; i++ {
		if !st.ShouldEmit(silent) {
			t.Fatalf("expected reverb tail frame %d to emit", i)
		}
	}
	if st.ShouldEmit(silent) {
		t.Fatalf("expected frame 13 of silence to be suppressed")
	}
	loud := make([]byte, FrameBytes)
	binary.LittleEndian.PutUint16(loud[0:2], uint16(5000))
	if !st.ShouldEmit(loud) {
		t.Fatalf("expected non-silent frame to resume emission")
	}
}

func TestADTSParserStripsHeader(t *testing.T) {
	payload := []byte{0x21, 0x10, 0x05, 0x60, 0x77, 0x88}
	frameLen := 7 + len(payload)
	adts := []byte{
		0xFF, 0xF1, // sync + MPEG-4 + no CRC (7-byte header)
		0x4C,       // AAC-LC + 48kHz
		0x80 | byte((frameLen>>11)&0x03),
		byte((frameLen >> 3) & 0xFF),
		byte((frameLen&0x07)<<5) | 0x1F,
		0xFC,
	}
	adts = append(adts, payload...)

	// Prepend garbage bytes + split across two chunks to test resync & buffering
	stream := append([]byte{0x00, 0x12, 0x34}, adts...)
	var got [][]byte
	var parser ADTSParser
	_ = parser.Push(stream[:6], func(raw []byte) error {
		got = append(got, raw)
		return nil
	})
	_ = parser.Push(stream[6:], func(raw []byte) error {
		got = append(got, raw)
		return nil
	})
	if len(got) != 1 || len(got[0]) != len(payload) || got[0][0] != 0x21 || got[0][5] != 0x88 {
		t.Fatalf("unexpected ADTS parse result: %x", got)
	}
}

func TestIMAADPCMRoundTrip(t *testing.T) {
	pcm := make([]byte, FrameBytes)
	for i := 0; i < FrameSamples; i++ {
		s := int16(12000 * math.Sin(2*math.Pi*440*float64(i)/SampleRate))
		binary.LittleEndian.PutUint16(pcm[i*4:i*4+2], uint16(s))
		binary.LittleEndian.PutUint16(pcm[i*4+2:i*4+4], uint16(-s))
	}
	var enc IMAADPCMEncoder
	blk := enc.EncodeStereoBlock(pcm)
	if len(blk) != 8+(FrameSamples-1) {
		t.Fatalf("unexpected ADPCM block size: %d", len(blk))
	}
	dec := DecodeIMAADPCMStereoBlock(blk)
	if len(dec) != len(pcm) {
		t.Fatalf("decoded size mismatch: %d vs %d", len(dec), len(pcm))
	}
	// Verify waveform closely tracks original sine wave
	var errSum float64
	for i := 0; i < FrameSamples; i++ {
		orig := float64(int16(binary.LittleEndian.Uint16(pcm[i*4 : i*4+2])))
		rec := float64(int16(binary.LittleEndian.Uint16(dec[i*4 : i*4+2])))
		errSum += math.Abs(orig - rec)
	}
	avgErr := errSum / FrameSamples
	if avgErr > 800 {
		t.Fatalf("IMA-ADPCM reconstruction error too high: %.1f", avgErr)
	}
}
