//go:build windows

package encoder

import (
	"strings"
	"testing"
)

func TestBuildDirectVideoArgsAMDAndNVIDIA(t *testing.T) {
	join := func(s []string) string { return strings.Join(s, " ") }

	// 1. AMD RDNA/RDNA4 (h264_amf) with vsrc_amf+vpp_amf: pure AMD GPU VRAM zero-copy
	amdH264 := buildDirectVideoArgs(DirectVideoOptions{
		AdapterIdx:       0,
		OutputIdx:        0,
		SrcWidth:         1920,
		SrcHeight:        1200,
		MonitorRefreshHz: 60,
		FPS:              60,
		BitrateKbps:      15000,
	}, "h264_amf", false, true)
	if !amdH264.UsesAMFCapture {
		t.Fatalf("expected AMD h264_amf with vsrc_amf to set UsesAMFCapture=true")
	}
	cmd := join(amdH264.Args)
	for _, want := range []string{
		"-init_hw_device amf=amf",
		"-filter_hw_device amf",
		"vsrc_amf=monitor_index=0:framerate=60:capture_mode=keep_framerate,vpp_amf=format=nv12",
		"-c:v h264_amf",
		"-g 120",
		"-b:v 15000k",
		"-maxrate 16500k",
		"-bufsize 3000k",
		"-profile:v high",
		"-level:v 5.2",
		"-header_spacing 60",
		"-force_key_frames expr:gte(t,n_forced*1)",
		"-preanalysis 0",
		"-forced_idr 1",
		"-async_depth 1",
		"-f h264 pipe:1",
	} {
		if !strings.Contains(cmd, want) {
			t.Fatalf("AMD h264_amf args missing %q:\n%s", want, cmd)
		}
	}

	// 2. AMD scaled resolution uses vpp_amf hardware GPU scaling (zero CPU readback!)
	amdScaled := buildDirectVideoArgs(DirectVideoOptions{
		OutputIdx:   1,
		SrcWidth:    3840,
		SrcHeight:   2160,
		DstWidth:    1920,
		DstHeight:   1080,
		FPS:         60,
		BitrateKbps: 10000,
	}, "hevc_amf", true, true)
	scaledCmd := join(amdScaled.Args)
	for _, want := range []string{
		"vsrc_amf=monitor_index=1:framerate=60:capture_mode=keep_framerate,vpp_amf=w=1920:h=1080:format=nv12",
		"-c:v hevc_amf",
		"-profile:v main",
		"-force_key_frames expr:gte(t,n_forced*1)",
		"-forced_idr 1",
		"-f hevc pipe:1",
	} {
		if !strings.Contains(scaledCmd, want) {
			t.Fatalf("AMD hevc_amf scaled args missing %q:\n%s", want, scaledCmd)
		}
	}
	if strings.Contains(scaledCmd, "-bf 0") || strings.Contains(scaledCmd, "-header_insertion_mode") {
		t.Fatalf("AMD hevc_amf must omit -bf and -header_insertion_mode (causes AMF error 5):\n%s", scaledCmd)
	}

	// 3. AMD fallback without vsrc_amf (or DisableAMFCapture=true) MUST convert to nv12 (never raw D3D11 BGRA!)
	amdFallback := buildDirectVideoArgs(DirectVideoOptions{
		AdapterIdx:        0,
		OutputIdx:         0,
		SrcWidth:          1920,
		SrcHeight:         1200,
		FPS:               60,
		BitrateKbps:       15000,
		DisableAMFCapture: true,
	}, "h264_amf", false, true)
	if amdFallback.UsesAMFCapture {
		t.Fatalf("expected DisableAMFCapture=true to set UsesAMFCapture=false")
	}
	fbCmd := join(amdFallback.Args)
	if !strings.Contains(fbCmd, "-init_hw_device d3d11va=d3d:0") ||
		!strings.Contains(fbCmd, "hwdownload,format=bgra,format=nv12") {
		t.Fatalf("AMD fallback must use ddagrab->hwdownload->nv12 to avoid AMF error 18:\n%s", fbCmd)
	}

	// 4. NVIDIA NVENC native stays on pure D3D11 ddagrab zero-copy (no hwdownload)
	nvNative := buildDirectVideoArgs(DirectVideoOptions{
		AdapterIdx:       0,
		OutputIdx:        0,
		SrcWidth:         3840,
		SrcHeight:        2160,
		MonitorRefreshHz: 60,
		FPS:              60,
		BitrateKbps:      25000,
	}, "h264_nvenc", false, true)
	if nvNative.UsesAMFCapture {
		t.Fatalf("NVIDIA must not use vsrc_amf")
	}
	nvCmd := join(nvNative.Args)
	if strings.Contains(nvCmd, "hwdownload") || !strings.Contains(nvCmd, "-init_hw_device d3d11va=d3d:0") {
		t.Fatalf("NVIDIA native should remain pure D3D11 zero-copy:\n%s", nvCmd)
	}
}
