#ifndef WANGCONTROL_AUDIO_DARWIN_H
#define WANGCONTROL_AUDIO_DARWIN_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Probes whether macOS ScreenCaptureKit audio capture & AudioToolbox AAC-LC encoder are available.
// Returns bitmask: bit0 = capture available, bit1 = native AAC encoder available, bit2 = speaker mute available.
int wc_darwin_audio_probe(void);

// Starts an independent low-overhead ScreenCaptureKit system audio stream + AudioToolbox AAC-LC encoder.
// prefer_aac: 1 = encode raw AAC-LC 128kbps (codec=1), 0 = emit raw 48kHz stereo PCM16 (codec=0) for Go fallback.
// mute_remote: 1 = mute physical default output device while streaming (auto-restored on stop).
void *wc_darwin_audio_start(
    uint64_t handle,
    int prefer_aac,
    int mute_remote,
    char *err_buf,
    int err_len
);

// Stops the ScreenCaptureKit audio stream, flushes AudioToolbox converter, and restores speaker mute state.
void wc_darwin_audio_stop(void *stream_ptr);

// Unit-test helper: encodes `num_frames` 1024-sample stereo PCM16 frames through native AudioToolbox AAC-LC.
// Returns total raw AAC packets emitted, or negative OSStatus on failure.
int wc_darwin_test_aac_encode(const uint8_t *pcm16, int pcm_len, int *total_out_bytes);

// Implemented in Go via //export wcDarwinOnAudioFrame
extern void wcDarwinOnAudioFrame(
    uint64_t handle,
    uint8_t codec,
    const uint8_t *data,
    int data_len
);

#ifdef __cplusplus
}
#endif

#endif // WANGCONTROL_AUDIO_DARWIN_H
