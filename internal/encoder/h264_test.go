package encoder

import (
	"bytes"
	"image"
	"io"
	"strings"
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

func TestAnnexBAssemblerHEVCAndIdleFlush(t *testing.T) {
	// HEVC NAL header is 2 bytes: type = (b0 >> 1) & 0x3F
	// AUD=35 -> b0=0x46, VPS=32 -> b0=0x40, SPS=33 -> b0=0x42, PPS=34 -> b0=0x44
	// IDR_W_RADL=19 -> b0=0x26, TRAIL_R=1 -> b0=0x02
	hevcNAL := func(nalType byte, payload ...byte) []byte {
		b := []byte{0, 0, 0, 1, nalType << 1, 0x01}
		return append(b, payload...)
	}
	vps := hevcNAL(32, 0x0C, 0x01)
	sps := hevcNAL(33, 0x01, 0x01, 0x60)
	pps := hevcNAL(34, 0xC1, 0x73)

	var frame1 []byte
	frame1 = append(frame1, hevcNAL(35, 0x10)...) // AUD
	frame1 = append(frame1, vps...)
	frame1 = append(frame1, sps...)
	frame1 = append(frame1, pps...)
	frame1 = append(frame1, hevcNAL(19, 0x80, 0xAA)...) // IDR slice (first_slice=1)

	asm := annexBAssembler{hevc: true}
	var units []H264Unit
	emit := func(data []byte, key bool) {
		cp := make([]byte, len(data))
		copy(cp, data)
		units = append(units, H264Unit{Data: cp, Keyframe: key, HEVC: true})
	}

	// Feed frame 1 and flush via flushIdle (simulating static desktop with no frame 2!)
	asm.feed(frame1, emit)
	asm.flushIdle(emit)
	if len(units) != 1 || !units[0].Keyframe {
		t.Fatalf("expected 1 keyframe after flushIdle, got %d (units=%v)", len(units), units)
	}
	if bytes.Contains(units[0].Data, hevcNAL(35, 0x10)) {
		t.Fatalf("HEVC AUD should be stripped")
	}

	// Feed frame 2 (TRAIL_R P-frame) and frame 3 (headerless IDR)
	var rest []byte
	rest = append(rest, hevcNAL(35, 0x30)...)
	rest = append(rest, hevcNAL(1, 0x80, 0xBB)...)
	rest = append(rest, hevcNAL(35, 0x10)...)
	rest = append(rest, hevcNAL(19, 0x80, 0xCC)...)
	asm.feed(rest, emit)
	asm.flushIdle(emit)

	if len(units) != 3 {
		t.Fatalf("expected 3 total HEVC units, got %d", len(units))
	}
	if units[1].Keyframe {
		t.Fatalf("unit 1 should be delta")
	}
	if !units[2].Keyframe {
		t.Fatalf("unit 2 should be keyframe")
	}
	wantPrefix := append(append(append([]byte{}, vps...), sps...), pps...)
	if !bytes.HasPrefix(units[2].Data, wantPrefix) {
		t.Fatalf("headerless HEVC IDR missing injected VPS+SPS+PPS")
	}
}

func TestClampH264Level52AndMonitorHz(t *testing.T) {
	if got := NormalizeMonitorRefreshHz(59); got != 60 {
		t.Fatalf("NormalizeMonitorRefreshHz(59) = %d, want 60", got)
	}
	if got := NormalizeMonitorRefreshHz(119); got != 120 {
		t.Fatalf("NormalizeMonitorRefreshHz(119) = %d, want 120", got)
	}
	if got := NormalizeMonitorRefreshHz(144); got != 144 {
		t.Fatalf("NormalizeMonitorRefreshHz(144) = %d, want 144", got)
	}
	// 4K H.264 must clamp 120fps down to 60fps to stay strictly within Apple VideoToolbox Level 5.2
	if got := ClampH264Level52FPS(3840, 2160, 120); got != 60 {
		t.Fatalf("ClampH264Level52FPS(4K, 120) = %d, want 60", got)
	}
	// 1440p and 1080p easily fit 120fps inside H.264 Level 5.2
	if got := ClampH264Level52FPS(2560, 1440, 120); got != 120 {
		t.Fatalf("ClampH264Level52FPS(1440p, 120) = %d, want 120", got)
	}
	if got := ClampH264Level52FPS(1920, 1080, 144); got != 144 {
		t.Fatalf("ClampH264Level52FPS(1080p, 144) = %d, want 144", got)
	}
}

func TestProbeHEVCAndDDAGrab(t *testing.T) {
	hevcOK, hevcEnc := ProbeHEVC()
	ddaOK := ProbeDDAGrab()
	t.Logf("ProbeHEVC=(%v, %s) ProbeDDAGrab=%v", hevcOK, hevcEnc, ddaOK)
}

func TestReadAnnexBLoopIdleFlush(t *testing.T) {
	pr, pw := io.Pipe()
	defer pw.Close()
	outCh := make(chan H264Unit, 4)
	closeCh := make(chan struct{})
	defer close(closeCh)

	go readAnnexBLoop(pr, outCh, closeCh, false)

	// Write ONE single Access Unit and keep the pipe open — readAnnexBLoop must emit it via 3ms idleFlush!
	var pkt []byte
	pkt = append(pkt, nalUnit(0x09, 0x10)...)
	pkt = append(pkt, nalUnit(0x67, 0x64, 0x00, 0x33)...)
	pkt = append(pkt, nalUnit(0x68, 0xCE, 0x3C, 0x80)...)
	pkt = append(pkt, nalUnit(0x65, 0x88, 0x42, 0x43)...)
	t0 := time.Now()
	if _, err := pw.Write(pkt); err != nil {
		t.Fatalf("pipe write failed: %v", err)
	}
	select {
	case u := <-outCh:
		if !u.Keyframe || len(u.Data) == 0 {
			t.Fatalf("unexpected flushed unit: key=%v len=%d", u.Keyframe, len(u.Data))
		}
		if elapsed := time.Since(t0); elapsed > 200*time.Millisecond {
			t.Fatalf("idle flush too slow: %s", elapsed)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatalf("readAnnexBLoop did not idle-flush trailing frame")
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

func TestBuildX11GrabArgsAndEnv(t *testing.T) {
	join := func(s []string) string { return strings.Join(s, " ") }

	// 1. Native 1080p libx264 with 120fps requested -> clamped to 60fps for software libx264
	spec, err := buildX11GrabArgs(DirectX11Options{
		Display:     ":0",
		XAuth:       "/run/user/1000/gdm/Xauthority",
		SrcX:        0,
		SrcY:        0,
		SrcWidth:    1920,
		SrcHeight:   1080,
		FPS:         120,
		BitrateKbps: 12000,
	}, "libx264", false)
	if err != nil {
		t.Fatalf("buildX11GrabArgs libx264 native failed: %v", err)
	}
	if spec.FPS != 60 || spec.OutWidth != 1920 || spec.OutHeight != 1080 {
		t.Fatalf("unexpected libx264 spec: %+v", spec)
	}
	cmdStr := join(spec.Args)
	for _, want := range []string{
		"-f x11grab",
		"-draw_mouse 1",
		"-framerate 60",
		"-video_size 1920x1080",
		"-i :0+0,0",
		"-pix_fmt yuv420p",
		"-c:v libx264",
		"-threads 0",
		"sliced-threads=1",
		"-f h264 pipe:1",
	} {
		if !strings.Contains(cmdStr, want) {
			t.Fatalf("libx264 args missing %q:\n%s", want, cmdStr)
		}
	}

	// 2. Scaled 4K -> 1080p libx264 uses fast_bilinear scale filter in FFmpeg C/SIMD
	scaled, err := buildX11GrabArgs(DirectX11Options{
		Display:     ":1",
		SrcX:        1920,
		SrcY:        0,
		SrcWidth:    3840,
		SrcHeight:   2160,
		DstWidth:    1920,
		DstHeight:   1080,
		FPS:         60,
		BitrateKbps: 5000,
	}, "libx264", false)
	if err != nil {
		t.Fatalf("buildX11GrabArgs scaled failed: %v", err)
	}
	scaledStr := join(scaled.Args)
	if !strings.Contains(scaledStr, "-i :1+1920,0") ||
		!strings.Contains(scaledStr, "-vf scale=1920:1080:flags=fast_bilinear,format=yuv420p") {
		t.Fatalf("unexpected scaled args: %s", scaledStr)
	}

	// 3. Hardware VAAPI H.264 uses vaapi_device + format=nv12,hwupload
	vaapi, err := buildX11GrabArgs(DirectX11Options{
		Display:     ":0",
		SrcWidth:    2560,
		SrcHeight:   1440,
		FPS:         60,
		BitrateKbps: 15000,
	}, "h264_vaapi", false)
	if err != nil {
		t.Fatalf("buildX11GrabArgs vaapi failed: %v", err)
	}
	vaapiStr := join(vaapi.Args)
	if !strings.Contains(vaapiStr, "-vaapi_device /dev/dri/renderD128") ||
		!strings.Contains(vaapiStr, "-vf format=nv12,hwupload") {
		t.Fatalf("unexpected vaapi args: %s", vaapiStr)
	}

	// 4. Hardware HEVC NVENC keeps 4K@120fps (not clamped by H.264 Level 5.2)
	hevc, err := buildX11GrabArgs(DirectX11Options{
		Display:     ":0",
		SrcWidth:    3840,
		SrcHeight:   2160,
		FPS:         120,
		BitrateKbps: 25000,
		PreferHEVC:  true,
	}, "hevc_nvenc", true)
	if err != nil {
		t.Fatalf("buildX11GrabArgs hevc_nvenc failed: %v", err)
	}
	if hevc.FPS != 120 || !strings.Contains(join(hevc.Args), "-f hevc pipe:1") {
		t.Fatalf("unexpected hevc_nvenc spec: %+v", hevc)
	}

	// 5. mergeX11Env replaces DISPLAY/XAUTHORITY cleanly and drops empty XAUTHORITY
	env := mergeX11Env([]string{"PATH=/usr/bin", "DISPLAY=:99", "XAUTHORITY=/old"}, ":1", "/run/user/1000/xauth")
	envJoined := strings.Join(env, "\n")
	if strings.Contains(envJoined, ":99") || strings.Contains(envJoined, "/old") {
		t.Fatalf("mergeX11Env retained stale entries: %v", env)
	}
	if !strings.Contains(envJoined, "DISPLAY=:1") || !strings.Contains(envJoined, "XAUTHORITY=/run/user/1000/xauth") {
		t.Fatalf("mergeX11Env missing updated entries: %v", env)
	}
	envNoAuth := mergeX11Env([]string{"XAUTHORITY=/old"}, ":0", "")
	if strings.Contains(strings.Join(envNoAuth, "\n"), "XAUTHORITY=") {
		t.Fatalf("mergeX11Env should omit empty XAUTHORITY: %v", envNoAuth)
	}

	// 6. tailBuffer bounds stored stderr bytes cleanly
	tb := &tailBuffer{max: 8}
	_, _ = tb.Write([]byte("hello\r"))
	_, _ = tb.Write([]byte("world12345"))
	if got := tb.String(); got != "rld12345" {
		t.Fatalf("tailBuffer = %q, want %q", got, "rld12345")
	}
}
