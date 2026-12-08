#ifndef WANGCONTROL_SCREEN_DARWIN_H
#define WANGCONTROL_SCREEN_DARWIN_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    uint32_t display_id;
    int32_t  x;           // logical points origin X
    int32_t  y;           // logical points origin Y
    int32_t  width_pt;    // logical points width (CGEvent coordinate space)
    int32_t  height_pt;   // logical points height (CGEvent coordinate space)
    int32_t  width_px;    // physical pixel width (backing Retina resolution)
    int32_t  height_px;   // physical pixel height
    int32_t  refresh_hz;  // integer refresh rate (e.g. 60, 120)
    int32_t  is_primary;
    int32_t  is_virtual;
    char     name[96];
} wc_darwin_display_t;

// Permission helpers (TCC Screen Recording & Accessibility)
int wc_darwin_has_screen_permission(void);
int wc_darwin_request_screen_permission(void);
int wc_darwin_has_accessibility_permission(void);
int wc_darwin_request_accessibility_permission(void);

// Power / display wake helpers (crucial for headless Mac mini & sleeping displays)
void wc_darwin_wake_display(void);
void wc_darwin_set_prevent_sleep(int active);

// Virtual display management for headless Apple Silicon Mac mini (via CGVirtualDisplay runtime)
// Returns active virtual CGDirectDisplayID (>0) or 0 on failure/disabled.
uint32_t wc_darwin_set_virtual_display(int width, int height, int hidpi);
void     wc_darwin_destroy_virtual_display(void);
uint32_t wc_darwin_get_virtual_display_id(void);

// Enumerate active displays (physical + virtual). Returns count written (up to max_count).
int wc_darwin_list_displays(wc_darwin_display_t *out, int max_count);

// Capture a single RGBA frame of target display_id using ScreenCaptureKit (for JPEG/tile fallback).
// Caller must free(*out_rgba) with free(). Returns 0 on success, non-zero on error.
int wc_darwin_capture_rgba(uint32_t display_id, uint8_t **out_rgba, int *out_w, int *out_h, char *err_buf, int err_len);

// Start continuous ScreenCaptureKit -> VideoToolbox hardware H.264/HEVC Annex-B push stream.
// Returns opaque stream pointer or NULL on failure.
void *wc_darwin_stream_start(
    uint64_t handle,
    uint32_t display_id,
    int dst_w,
    int dst_h,
    int fps,
    int bitrate_kbps,
    int use_hevc,
    char *err_buf,
    int err_len
);

void wc_darwin_stream_force_keyframe(void *stream_ptr);
void wc_darwin_stream_stop(void *stream_ptr);

// Exported from Go (capture_darwin.go)
extern void wcDarwinOnVideoPacket(uint64_t handle, void *data, int length, int is_keyframe, int is_hevc);
extern void wcDarwinOnStreamError(uint64_t handle, char *msg);

#ifdef __cplusplus
}
#endif

#endif // WANGCONTROL_SCREEN_DARWIN_H
