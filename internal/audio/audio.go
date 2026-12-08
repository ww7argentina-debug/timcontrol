package audio

import (
	"context"
	"encoding/binary"
	"math"
)

const (
	SampleRate   = 48000
	Channels     = 2
	FrameSamples = 1024 // 1024 samples/channel = 21.333ms @ 48kHz (exact AAC-LC frame size!)
	FrameBytes   = FrameSamples * Channels * 2
	BitrateBps   = 128000 // 128 kbps stereo AAC-LC (~16 KB/s)
)

// Capabilities describes system audio loopback capture & native AAC encoding on the current host.
type Capabilities struct {
	Available  bool   `json:"available"`
	Backend    string `json:"backend,omitempty"`
	AACOK      bool   `json:"aac_ok"`
	MuteRemote bool   `json:"mute_remote,omitempty"`
}

// StreamOptions configures one live system audio capture session.
type StreamOptions struct {
	PreferAAC         bool
	MuteRemoteSpeaker bool
}

// FrameCallback receives one encoded audio packet (AAC-LC raw frame, IMA-ADPCM block, or PCM16 frame).
type FrameCallback func(codec uint8, channels uint8, sampleRate uint32, data []byte) error

// StreamSystemAudio captures live remote system audio until ctx is cancelled.
// Implemented per-platform in capture_windows.go, capture_darwin.go, capture_linux.go, capture_other.go.
func StreamSystemAudio(ctx context.Context, opts StreamOptions, onFrame FrameCallback) error {
	return streamPlatformAudio(ctx, opts, onFrame)
}

// ProbeCapabilities checks whether system audio loopback & native AAC encoding are available on this host.
func ProbeCapabilities() Capabilities {
	return probePlatformCapabilities()
}

// SilenceTracker implements lightweight DTX (Discontinuous Transmission):
// after 12 consecutive near-silent frames (~256ms reverb tail), audio packets stop being sent
// so an idle remote desktop uses 0 KB/s audio bandwidth.
type SilenceTracker struct {
	silentFrames int
	tailLimit    int
}

func NewSilenceTracker() *SilenceTracker {
	return &SilenceTracker{tailLimit: 12}
}

// ShouldEmit returns true when the PCM16 stereo frame contains audible signal or is within the short reverb tail.
func (s *SilenceTracker) ShouldEmit(pcm16 []byte) bool {
	if isPCM16Silent(pcm16, 8) {
		s.silentFrames++
		return s.silentFrames <= s.tailLimit
	}
	s.silentFrames = 0
	return true
}

func isPCM16Silent(pcm16 []byte, threshold int16) bool {
	n := len(pcm16) &^ 1
	for i := 0; i < n; i += 2 {
		v := int16(binary.LittleEndian.Uint16(pcm16[i : i+2]))
		if v > threshold || v < -threshold {
			return false
		}
	}
	return true
}

// PCMResampler converts arbitrary OS mix formats (Float32 or Int16, 1..8 channels, any sample rate)
// into exact 48kHz stereo signed-16-bit little-endian 1024-sample frames (4096 bytes each).
type PCMResampler struct {
	srcRate     int
	srcChannels int
	step        float64
	frac        float64
	havePrev    bool
	prevL       float32
	prevR       float32
	outBuf      []byte
}

func NewPCMResampler(srcRate, srcChannels int) *PCMResampler {
	if srcRate <= 0 {
		srcRate = SampleRate
	}
	if srcChannels <= 0 {
		srcChannels = Channels
	}
	return &PCMResampler{
		srcRate:     srcRate,
		srcChannels: srcChannels,
		step:        float64(srcRate) / float64(SampleRate),
		outBuf:      make([]byte, 0, FrameBytes*4),
	}
}

func clampSampleToInt16(v float32) int16 {
	if v >= 1.0 {
		return 32767
	}
	if v <= -1.0 {
		return -32768
	}
	return int16(math.Round(float64(v * 32767.0)))
}

// PushFloat32 ingests interleaved float32 samples (normalized -1..+1) and invokes emitFrame for every complete 4096B chunk.
func (r *PCMResampler) PushFloat32(samples []float32, emitFrame func(frame []byte) error) error {
	ch := r.srcChannels
	if ch <= 0 || len(samples) < ch {
		return nil
	}
	numFrames := len(samples) / ch
	if r.srcRate == SampleRate && ch == 2 {
		for i := 0; i < numFrames; i++ {
			l := clampSampleToInt16(samples[i*2])
			rv := clampSampleToInt16(samples[i*2+1])
			r.appendStereo(l, rv)
		}
		return r.drainFrames(emitFrame)
	}
	for i := 0; i < numFrames; i++ {
		l, rv := downmixFloatFrame(samples[i*ch : (i+1)*ch])
		r.pushStereoFloat(l, rv)
	}
	return r.drainFrames(emitFrame)
}

// PushInt16 ingests interleaved int16 little-endian PCM bytes and invokes emitFrame for every complete 4096B chunk.
func (r *PCMResampler) PushInt16(raw []byte, emitFrame func(frame []byte) error) error {
	ch := r.srcChannels
	frameStride := ch * 2
	if frameStride <= 0 || len(raw) < frameStride {
		return nil
	}
	if r.srcRate == SampleRate && ch == 2 {
		n := len(raw) &^ 3
		r.outBuf = append(r.outBuf, raw[:n]...)
		return r.drainFrames(emitFrame)
	}
	numFrames := len(raw) / frameStride
	for i := 0; i < numFrames; i++ {
		base := i * frameStride
		l, rv := downmixInt16Frame(raw[base:base+frameStride], ch)
		r.pushStereoFloat(l, rv)
	}
	return r.drainFrames(emitFrame)
}

// PushSilentFrames injects `count` silent samples at the output 48kHz rate (used when WASAPI sets AUDCLNT_BUFFERFLAGS_SILENT).
func (r *PCMResampler) PushSilentFrames(count int, emitFrame func(frame []byte) error) error {
	if count <= 0 {
		return nil
	}
	outSamples := count
	if r.srcRate > 0 && r.srcRate != SampleRate {
		outSamples = int(math.Round(float64(count) * float64(SampleRate) / float64(r.srcRate)))
	}
	if outSamples <= 0 {
		return nil
	}
	zeros := make([]byte, outSamples*4)
	r.outBuf = append(r.outBuf, zeros...)
	return r.drainFrames(emitFrame)
}

func downmixFloatFrame(chans []float32) (float32, float32) {
	switch len(chans) {
	case 1:
		return chans[0], chans[0]
	case 2:
		return chans[0], chans[1]
	default:
		// Standard 5.1 / 7.1 surround order: FL, FR, FC, LFE, BL, BR, (SL, SR)
		l := chans[0]
		r := chans[1]
		if len(chans) >= 3 {
			c := chans[2] * 0.7071
			l += c
			r += c
		}
		if len(chans) >= 6 {
			l += chans[4] * 0.7071
			r += chans[5] * 0.7071
		}
		if len(chans) >= 8 {
			l += chans[6] * 0.7071
			r += chans[7] * 0.7071
		}
		return l * 0.7, r * 0.7
	}
}

func downmixInt16Frame(raw []byte, ch int) (float32, float32) {
	const inv = float32(1.0 / 32768.0)
	s0 := float32(int16(binary.LittleEndian.Uint16(raw[0:2]))) * inv
	if ch == 1 {
		return s0, s0
	}
	s1 := float32(int16(binary.LittleEndian.Uint16(raw[2:4]))) * inv
	if ch == 2 {
		return s0, s1
	}
	var tmp [8]float32
	n := ch
	if n > 8 {
		n = 8
	}
	for i := 0; i < n; i++ {
		tmp[i] = float32(int16(binary.LittleEndian.Uint16(raw[i*2 : i*2+2]))) * inv
	}
	return downmixFloatFrame(tmp[:n])
}

func (r *PCMResampler) pushStereoFloat(l, rv float32) {
	if !r.havePrev {
		r.prevL, r.prevR = l, rv
		r.havePrev = true
		r.frac = 0
		return
	}
	for r.frac < 1.0 {
		t := float32(r.frac)
		outL := r.prevL + (l-r.prevL)*t
		outR := r.prevR + (rv-r.prevR)*t
		r.appendStereo(clampSampleToInt16(outL), clampSampleToInt16(outR))
		r.frac += r.step
	}
	r.frac -= 1.0
	r.prevL, r.prevR = l, rv
}

func (r *PCMResampler) appendStereo(l, rv int16) {
	var b [4]byte
	binary.LittleEndian.PutUint16(b[0:2], uint16(l))
	binary.LittleEndian.PutUint16(b[2:4], uint16(rv))
	r.outBuf = append(r.outBuf, b[:]...)
}

func (r *PCMResampler) drainFrames(emitFrame func(frame []byte) error) error {
	for len(r.outBuf) >= FrameBytes {
		frame := make([]byte, FrameBytes)
		copy(frame, r.outBuf[:FrameBytes])
		remaining := len(r.outBuf) - FrameBytes
		copy(r.outBuf, r.outBuf[FrameBytes:])
		r.outBuf = r.outBuf[:remaining]
		if err := emitFrame(frame); err != nil {
			return err
		}
	}
	return nil
}

// ADTSParser parses a continuous ADTS AAC byte stream into individual raw AAC-LC frames
// (stripping the 7-byte or 9-byte ADTS header so every OS outputs identical raw AAC frames).
type ADTSParser struct {
	buf []byte
}

func (p *ADTSParser) Push(chunk []byte, onRawAAC func(rawAAC []byte) error) error {
	if len(chunk) == 0 {
		return nil
	}
	p.buf = append(p.buf, chunk...)
	for {
		// Find 12-bit ADTS syncword 0xFFF
		syncIdx := -1
		for i := 0; i+1 < len(p.buf); i++ {
			if p.buf[i] == 0xFF && (p.buf[i+1]&0xF0) == 0xF0 {
				syncIdx = i
				break
			}
		}
		if syncIdx < 0 {
			if len(p.buf) > 1 {
				p.buf = p.buf[len(p.buf)-1:]
			}
			return nil
		}
		if syncIdx > 0 {
			p.buf = p.buf[syncIdx:]
		}
		if len(p.buf) < 7 {
			return nil
		}
		protectionAbsent := (p.buf[1] & 0x01) != 0
		headerLen := 7
		if !protectionAbsent {
			headerLen = 9
		}
		frameLen := (int(p.buf[3]&0x03) << 11) | (int(p.buf[4]) << 3) | (int(p.buf[5]&0xE0) >> 5)
		if frameLen <= headerLen || frameLen > 16384 {
			// False syncword; advance 1 byte and resync
			p.buf = p.buf[1:]
			continue
		}
		if len(p.buf) < frameLen {
			return nil
		}
		raw := make([]byte, frameLen-headerLen)
		copy(raw, p.buf[headerLen:frameLen])
		rem := len(p.buf) - frameLen
		copy(p.buf, p.buf[frameLen:])
		p.buf = p.buf[:rem]
		if err := onRawAAC(raw); err != nil {
			return err
		}
	}
}

// IMA-ADPCM 4:1 stereo block encoder (zero-dependency fallback when AAC is unavailable).
// Block layout: [2B initL int16 LE][1B idxL][1B 0][2B initR int16 LE][1B idxR][1B 0][packed nibbles: L_nibble | (R_nibble<<4) per subsequent sample].
var imaIndexTable = [16]int{-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8}
var imaStepTable = [89]int{
	7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
	50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
	253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
	1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327,
	3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487,
	12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
}

type IMAADPCMEncoder struct {
	idxL int
	idxR int
}

func (e *IMAADPCMEncoder) EncodeStereoBlock(pcm16 []byte) []byte {
	numSamples := len(pcm16) / 4
	if numSamples <= 0 {
		return nil
	}
	out := make([]byte, 8+(numSamples-1))
	predL := int(int16(binary.LittleEndian.Uint16(pcm16[0:2])))
	predR := int(int16(binary.LittleEndian.Uint16(pcm16[2:4])))
	binary.LittleEndian.PutUint16(out[0:2], uint16(int16(predL)))
	out[2] = byte(e.idxL)
	out[3] = 0
	binary.LittleEndian.PutUint16(out[4:6], uint16(int16(predR)))
	out[6] = byte(e.idxR)
	out[7] = 0

	encodeOne := func(sample int, pred *int, idx *int) byte {
		step := imaStepTable[*idx]
		diff := sample - *pred
		var code byte
		if diff < 0 {
			code = 8
			diff = -diff
		}
		delta := step >> 3
		if diff >= step {
			code |= 4
			diff -= step
			delta += step
		}
		step >>= 1
		if diff >= step {
			code |= 2
			diff -= step
			delta += step
		}
		step >>= 1
		if diff >= step {
			code |= 1
			delta += step
		}
		if (code & 8) != 0 {
			*pred -= delta
		} else {
			*pred += delta
		}
		if *pred > 32767 {
			*pred = 32767
		} else if *pred < -32768 {
			*pred = -32768
		}
		*idx += imaIndexTable[code]
		if *idx < 0 {
			*idx = 0
		} else if *idx > 88 {
			*idx = 88
		}
		return code
	}

	for i := 1; i < numSamples; i++ {
		sL := int(int16(binary.LittleEndian.Uint16(pcm16[i*4 : i*4+2])))
		sR := int(int16(binary.LittleEndian.Uint16(pcm16[i*4+2 : i*4+4])))
		nL := encodeOne(sL, &predL, &e.idxL)
		nR := encodeOne(sR, &predR, &e.idxR)
		out[8+(i-1)] = (nL & 0x0F) | ((nR & 0x0F) << 4)
	}
	return out
}

// DecodeIMAADPCMStereoBlock decodes a block produced by EncodeStereoBlock (used in unit tests).
func DecodeIMAADPCMStereoBlock(block []byte) []byte {
	if len(block) < 8 {
		return nil
	}
	numSamples := 1 + (len(block) - 8)
	out := make([]byte, numSamples*4)
	predL := int(int16(binary.LittleEndian.Uint16(block[0:2])))
	idxL := int(block[2])
	if idxL > 88 {
		idxL = 88
	}
	predR := int(int16(binary.LittleEndian.Uint16(block[4:6])))
	idxR := int(block[6])
	if idxR > 88 {
		idxR = 88
	}
	binary.LittleEndian.PutUint16(out[0:2], uint16(int16(predL)))
	binary.LittleEndian.PutUint16(out[2:4], uint16(int16(predR)))

	decodeOne := func(code byte, pred *int, idx *int) int16 {
		step := imaStepTable[*idx]
		delta := step >> 3
		if (code & 4) != 0 {
			delta += step
		}
		if (code & 2) != 0 {
			delta += step >> 1
		}
		if (code & 1) != 0 {
			delta += step >> 2
		}
		if (code & 8) != 0 {
			*pred -= delta
		} else {
			*pred += delta
		}
		if *pred > 32767 {
			*pred = 32767
		} else if *pred < -32768 {
			*pred = -32768
		}
		*idx += imaIndexTable[code&0x0F]
		if *idx < 0 {
			*idx = 0
		} else if *idx > 88 {
			*idx = 88
		}
		return int16(*pred)
	}

	for i := 1; i < numSamples; i++ {
		b := block[8+(i-1)]
		l := decodeOne(b&0x0F, &predL, &idxL)
		r := decodeOne((b>>4)&0x0F, &predR, &idxR)
		binary.LittleEndian.PutUint16(out[i*4:i*4+2], uint16(l))
		binary.LittleEndian.PutUint16(out[i*4+2:i*4+4], uint16(r))
	}
	return out
}
