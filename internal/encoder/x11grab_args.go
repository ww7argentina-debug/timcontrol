package encoder

import (
	"fmt"
	"strconv"
	"strings"
)

// DirectX11Options configures a Linux FFmpeg x11grab (X11 MIT-SHM shared-memory) direct capture
// + encode pipeline, bypassing Go XGetImage Unix-socket copies and raw RGBA stdin pipes.
type DirectX11Options struct {
	Display          string
	XAuth            string
	SrcX             int
	SrcY             int
	SrcWidth         int
	SrcHeight        int
	DstWidth         int
	DstHeight        int
	MonitorRefreshHz int
	FPS              int
	BitrateKbps      int
	PreferHEVC       bool
}

type x11GrabSpec struct {
	Args        []string
	OutWidth    int
	OutHeight   int
	FPS         int
	BitrateKbps int
}

func buildX11GrabArgs(opts DirectX11Options, enc string, useHEVC bool) (x11GrabSpec, error) {
	display := strings.TrimSpace(opts.Display)
	if display == "" {
		return x11GrabSpec{}, fmt.Errorf("missing X11 DISPLAY")
	}
	if opts.SrcWidth < 64 || opts.SrcHeight < 64 {
		return x11GrabSpec{}, fmt.Errorf("invalid X11 capture size %dx%d", opts.SrcWidth, opts.SrcHeight)
	}
	if enc == "" {
		return x11GrabSpec{}, fmt.Errorf("missing video encoder")
	}

	outW := opts.DstWidth
	outH := opts.DstHeight
	if outW <= 0 || outH <= 0 {
		outW = opts.SrcWidth
		outH = opts.SrcHeight
	}
	outW &= ^1
	outH &= ^1
	if outW < 64 || outH < 64 {
		return x11GrabSpec{}, fmt.Errorf("invalid output size %dx%d", outW, outH)
	}
	needScale := outW != opts.SrcWidth || outH != opts.SrcHeight

	fps := opts.FPS
	if fps <= 0 {
		fps = 60
	}
	if fps > 144 {
		fps = 144
	}
	if monHz := NormalizeMonitorRefreshHz(opts.MonitorRefreshHz); monHz >= 30 && fps > monHz {
		fps = monHz
	}
	// Software libx264 on GPU-less VMs shouldn't attempt 120fps bursts on standard 60Hz virtual displays.
	if enc == "libx264" && fps > 60 {
		fps = 60
	}
	if !useHEVC {
		fps = ClampH264Level52FPS(outW, outH, fps)
	}

	bitrate := opts.BitrateKbps
	if bitrate <= 0 {
		bitrate = 10000
	}
	bufSize := bitrate / 2
	if bufSize < 1000 {
		bufSize = bitrate
	}

	srcX := opts.SrcX
	if srcX < 0 {
		srcX = 0
	}
	srcY := opts.SrcY
	if srcY < 0 {
		srcY = 0
	}
	inputSpec := fmt.Sprintf("%s+%d,%d", display, srcX, srcY)

	args := []string{"-hide_banner", "-loglevel", "error"}
	if enc == "h264_vaapi" || enc == "hevc_vaapi" {
		args = append(args, "-vaapi_device", "/dev/dri/renderD128")
	}
	args = append(args,
		"-fflags", "nobuffer",
		"-f", "x11grab",
		"-draw_mouse", "1",
		"-framerate", strconv.Itoa(fps),
		"-video_size", fmt.Sprintf("%dx%d", opts.SrcWidth, opts.SrcHeight),
		"-i", inputSpec,
		"-an",
	)

	switch enc {
	case "h264_vaapi", "hevc_vaapi":
		if needScale {
			args = append(args, "-vf", fmt.Sprintf("scale=%d:%d:flags=fast_bilinear,format=nv12,hwupload", outW, outH))
		} else {
			args = append(args, "-vf", "format=nv12,hwupload")
		}
	case "h264_nvenc", "hevc_nvenc", "h264_qsv", "hevc_qsv":
		if needScale {
			args = append(args, "-vf", fmt.Sprintf("scale=%d:%d:flags=fast_bilinear,format=nv12", outW, outH))
		} else {
			args = append(args, "-pix_fmt", "nv12")
		}
	default:
		// libx264 (or any software fallback): SIMD libswscale BGR0 -> YUV420p directly inside FFmpeg!
		if needScale {
			args = append(args, "-vf", fmt.Sprintf("scale=%d:%d:flags=fast_bilinear,format=yuv420p", outW, outH))
		} else {
			args = append(args, "-pix_fmt", "yuv420p")
		}
	}

	args = append(args,
		"-c:v", enc,
		"-colorspace", "bt709",
		"-color_primaries", "bt709",
		"-color_trc", "bt709",
		"-g", strconv.Itoa(fps*2),
		"-bf", "0",
		"-b:v", fmt.Sprintf("%dk", bitrate),
		"-maxrate", fmt.Sprintf("%dk", bitrate*4/3),
		"-bufsize", fmt.Sprintf("%dk", bufSize),
	)
	if enc == "h264_nvenc" {
		args = append(args, "-level:v", "5.2")
	}
	if enc == "libx264" {
		args = append(args, "-threads", "0")
	}
	args = append(args, encoderExtraArgs(enc)...)
	outFmt := "h264"
	if useHEVC {
		outFmt = "hevc"
	}
	args = append(args, "-flush_packets", "1", "-f", outFmt, "pipe:1")

	return x11GrabSpec{
		Args:        args,
		OutWidth:    outW,
		OutHeight:   outH,
		FPS:         fps,
		BitrateKbps: bitrate,
	}, nil
}

// mergeX11Env returns a copy of base environment variables with DISPLAY and XAUTHORITY
// cleanly replaced (omitting XAUTHORITY if empty so libxcb uses default auth lookup).
func mergeX11Env(base []string, display, xauth string) []string {
	out := make([]string, 0, len(base)+2)
	for _, kv := range base {
		if strings.HasPrefix(kv, "DISPLAY=") || strings.HasPrefix(kv, "XAUTHORITY=") {
			continue
		}
		out = append(out, kv)
	}
	if d := strings.TrimSpace(display); d != "" {
		out = append(out, "DISPLAY="+d)
	}
	if a := strings.TrimSpace(xauth); a != "" {
		out = append(out, "XAUTHORITY="+a)
	}
	return out
}
