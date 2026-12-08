//go:build darwin

#import <Foundation/Foundation.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <CoreMedia/CoreMedia.h>
#import <AudioToolbox/AudioToolbox.h>
#import <CoreAudio/CoreAudio.h>
#import <CoreGraphics/CoreGraphics.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include "audio_darwin.h"

#define WC_AUDIO_SAMPLE_RATE 48000
#define WC_AUDIO_CHANNELS 2
#define WC_AUDIO_FRAME_SAMPLES 1024
#define WC_AUDIO_FRAME_BYTES (WC_AUDIO_FRAME_SAMPLES * WC_AUDIO_CHANNELS * 2)
#define WC_AUDIO_BITRATE 128000
#define WC_AUDIO_SILENCE_TAIL 12

static void audio_write_err(char *buf, int len, NSString *msg) {
    if (!buf || len <= 0) return;
    const char *utf8 = msg ? [msg UTF8String] : "unknown audio error";
    if (!utf8) utf8 = "unknown audio error";
    snprintf(buf, (size_t)len, "%s", utf8);
}

static AudioDeviceID wc_get_default_output_device(void) {
    AudioObjectPropertyAddress addr = {
        kAudioHardwarePropertyDefaultOutputDevice,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    AudioDeviceID devID = kAudioObjectUnknown;
    UInt32 size = sizeof(devID);
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, 0, NULL, &size, &devID) != noErr) {
        return kAudioObjectUnknown;
    }
    return devID;
}

static int wc_output_device_supports_mute(AudioDeviceID devID) {
    if (devID == kAudioObjectUnknown) return 0;
    AudioObjectPropertyAddress addr = {
        kAudioDevicePropertyMute,
        kAudioDevicePropertyScopeOutput,
        kAudioObjectPropertyElementMain
    };
    if (!AudioObjectHasProperty(devID, &addr)) return 0;
    Boolean settable = false;
    if (AudioObjectIsPropertySettable(devID, &addr, &settable) != noErr) return 0;
    return settable ? 1 : 0;
}

static int wc_get_output_mute(AudioDeviceID devID, UInt32 *outMuted) {
    AudioObjectPropertyAddress addr = {
        kAudioDevicePropertyMute,
        kAudioDevicePropertyScopeOutput,
        kAudioObjectPropertyElementMain
    };
    UInt32 size = sizeof(UInt32);
    UInt32 val = 0;
    if (AudioObjectGetPropertyData(devID, &addr, 0, NULL, &size, &val) != noErr) {
        return 0;
    }
    if (outMuted) *outMuted = val;
    return 1;
}

static int wc_set_output_mute(AudioDeviceID devID, UInt32 muted) {
    AudioObjectPropertyAddress addr = {
        kAudioDevicePropertyMute,
        kAudioDevicePropertyScopeOutput,
        kAudioObjectPropertyElementMain
    };
    UInt32 val = muted ? 1 : 0;
    return AudioObjectSetPropertyData(devID, &addr, 0, NULL, sizeof(val), &val) == noErr ? 1 : 0;
}

static OSStatus wc_create_aac_converter(AudioConverterRef *outConv) {
    AudioStreamBasicDescription inDesc;
    memset(&inDesc, 0, sizeof(inDesc));
    inDesc.mSampleRate = (Float64)WC_AUDIO_SAMPLE_RATE;
    inDesc.mFormatID = kAudioFormatLinearPCM;
    inDesc.mFormatFlags = kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked;
    inDesc.mBytesPerPacket = WC_AUDIO_CHANNELS * 2;
    inDesc.mFramesPerPacket = 1;
    inDesc.mBytesPerFrame = WC_AUDIO_CHANNELS * 2;
    inDesc.mChannelsPerFrame = WC_AUDIO_CHANNELS;
    inDesc.mBitsPerChannel = 16;

    AudioStreamBasicDescription outDesc;
    memset(&outDesc, 0, sizeof(outDesc));
    outDesc.mSampleRate = (Float64)WC_AUDIO_SAMPLE_RATE;
    outDesc.mFormatID = kAudioFormatMPEG4AAC;
    outDesc.mFormatFlags = kMPEG4Object_AAC_LC;
    outDesc.mFramesPerPacket = WC_AUDIO_FRAME_SAMPLES;
    outDesc.mChannelsPerFrame = WC_AUDIO_CHANNELS;

    AudioConverterRef conv = NULL;
    OSStatus st = AudioConverterNew(&inDesc, &outDesc, &conv);
    if (st != noErr || !conv) {
        return st != noErr ? st : -1;
    }

    UInt32 bitrate = WC_AUDIO_BITRATE;
    AudioConverterSetProperty(conv, kAudioConverterEncodeBitRate, sizeof(bitrate), &bitrate);

    UInt32 quality = kAudioConverterQuality_Medium;
    AudioConverterSetProperty(conv, kAudioConverterCodecQuality, sizeof(quality), &quality);

    *outConv = conv;
    return noErr;
}

typedef struct {
    const uint8_t *pcm;
    int pcm_len;
    int consumed;
} wc_aac_feed_t;

static OSStatus wc_aac_input_proc(
    AudioConverterRef inAudioConverter,
    UInt32 *ioNumberDataPackets,
    AudioBufferList *ioData,
    AudioStreamPacketDescription **outDataPacketDescription,
    void *inUserData
) {
    (void)inAudioConverter;
    (void)outDataPacketDescription;
    wc_aac_feed_t *feed = (wc_aac_feed_t *)inUserData;
    if (!feed || feed->consumed || !feed->pcm || feed->pcm_len <= 0) {
        *ioNumberDataPackets = 0;
        ioData->mBuffers[0].mData = NULL;
        ioData->mBuffers[0].mDataByteSize = 0;
        return 1; // No more data in this single-frame call
    }
    UInt32 availPackets = (UInt32)(feed->pcm_len / (WC_AUDIO_CHANNELS * 2));
    if (*ioNumberDataPackets > availPackets) {
        *ioNumberDataPackets = availPackets;
    }
    ioData->mNumberBuffers = 1;
    ioData->mBuffers[0].mNumberChannels = WC_AUDIO_CHANNELS;
    ioData->mBuffers[0].mData = (void *)feed->pcm;
    ioData->mBuffers[0].mDataByteSize = (*ioNumberDataPackets) * (WC_AUDIO_CHANNELS * 2);
    feed->consumed = 1;
    return noErr;
}

static int wc_pcm16_is_silent(const int16_t *samples, int total_samples) {
    for (int i = 0; i < total_samples; i++) {
        int16_t v = samples[i];
        if (v > 8 || v < -8) return 0;
    }
    return 1;
}

static inline int16_t wc_float_to_s16(float v) {
    if (v >= 1.0f) return 32767;
    if (v <= -1.0f) return -32768;
    return (int16_t)lrintf(v * 32767.0f);
}

typedef struct {
    uint64_t handle;
    int prefer_aac;
    volatile int stopped;
    AudioConverterRef converter;
    void *objc_holder;

    // Staging buffer collecting exact 1024-sample stereo s16le frames (4096B)
    uint8_t stage[WC_AUDIO_FRAME_BYTES * 8];
    int stage_len;
    int silent_frames;

    // Remote speaker mute restoration state
    AudioDeviceID muted_dev;
    UInt32 prev_muted;
    int restore_mute;
} wc_audio_ctx_t;

static void wc_audio_process_frame(wc_audio_ctx_t *ctx, const uint8_t *pcm4096) {
    if (!ctx || ctx->stopped) return;

    if (wc_pcm16_is_silent((const int16_t *)pcm4096, WC_AUDIO_FRAME_SAMPLES * WC_AUDIO_CHANNELS)) {
        ctx->silent_frames++;
        if (ctx->silent_frames > WC_AUDIO_SILENCE_TAIL) {
            return;
        }
    } else {
        ctx->silent_frames = 0;
    }

    if (ctx->prefer_aac && ctx->converter) {
        uint8_t outBuf[4096];
        AudioBufferList abl;
        abl.mNumberBuffers = 1;
        abl.mBuffers[0].mNumberChannels = WC_AUDIO_CHANNELS;
        abl.mBuffers[0].mDataByteSize = sizeof(outBuf);
        abl.mBuffers[0].mData = outBuf;

        UInt32 outPackets = 1;
        AudioStreamPacketDescription pktDesc;
        memset(&pktDesc, 0, sizeof(pktDesc));

        wc_aac_feed_t feed = { pcm4096, WC_AUDIO_FRAME_BYTES, 0 };
        OSStatus st = AudioConverterFillComplexBuffer(
            ctx->converter,
            wc_aac_input_proc,
            &feed,
            &outPackets,
            &abl,
            &pktDesc
        );
        if ((st == noErr || st == 1) && outPackets > 0 && pktDesc.mDataByteSize > 0) {
            wcDarwinOnAudioFrame(ctx->handle, 1 /* AudioCodecAAC */, (void *)(outBuf + pktDesc.mStartOffset), (int)pktDesc.mDataByteSize);
        }
        return;
    }

    // Fallback: emit raw 48kHz stereo PCM16 (Go side encodes IMA-ADPCM or forwards PCM)
    wcDarwinOnAudioFrame(ctx->handle, 0 /* AudioCodecPCM16 */, (void *)pcm4096, WC_AUDIO_FRAME_BYTES);
}

static void wc_audio_append_s16(wc_audio_ctx_t *ctx, const int16_t *stereo, int num_frames) {
    int byteLen = num_frames * 4;
    int offset = 0;
    const uint8_t *src = (const uint8_t *)stereo;
    while (offset < byteLen && !ctx->stopped) {
        int space = (int)sizeof(ctx->stage) - ctx->stage_len;
        int take = byteLen - offset;
        if (take > space) take = space;
        memcpy(ctx->stage + ctx->stage_len, src + offset, (size_t)take);
        ctx->stage_len += take;
        offset += take;

        while (ctx->stage_len >= WC_AUDIO_FRAME_BYTES && !ctx->stopped) {
            wc_audio_process_frame(ctx, ctx->stage);
            int rem = ctx->stage_len - WC_AUDIO_FRAME_BYTES;
            if (rem > 0) {
                memmove(ctx->stage, ctx->stage + WC_AUDIO_FRAME_BYTES, (size_t)rem);
            }
            ctx->stage_len = rem;
        }
    }
}

@interface WCAudioStreamHolder : NSObject <SCStreamOutput, SCStreamDelegate>
@property (nonatomic, strong) SCStream *stream;
@property (nonatomic, strong) dispatch_queue_t audioQueue;
@property (nonatomic, assign) wc_audio_ctx_t *ctx;
@end

@implementation WCAudioStreamHolder

- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer ofType:(SCStreamOutputType)type {
    (void)stream;
    wc_audio_ctx_t *ctx = self.ctx;
    if (!ctx || ctx->stopped || type != SCStreamOutputTypeAudio || !sampleBuffer) return;
    if (!CMSampleBufferIsValid(sampleBuffer) || !CMSampleBufferDataIsReady(sampleBuffer)) return;

    CMFormatDescriptionRef fmt = CMSampleBufferGetFormatDescription(sampleBuffer);
    if (!fmt) return;
    const AudioStreamBasicDescription *asbd = CMAudioFormatDescriptionGetStreamBasicDescription(fmt);
    if (!asbd) return;

    CMItemCount numSamples = CMSampleBufferGetNumSamples(sampleBuffer);
    if (numSamples <= 0) return;

    size_t ablSize = 0;
    CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
        sampleBuffer, &ablSize, NULL, 0, NULL, NULL, 0, NULL
    );
    if (ablSize < sizeof(AudioBufferList) || ablSize > 65536) return;

    AudioBufferList *abl = (AudioBufferList *)malloc(ablSize);
    if (!abl) return;
    CMBlockBufferRef blockBuf = NULL;
    OSStatus st = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
        sampleBuffer,
        NULL,
        abl,
        ablSize,
        kCFAllocatorDefault,
        kCFAllocatorDefault,
        kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,
        &blockBuf
    );
    if (st != noErr) {
        free(abl);
        return;
    }

    int frames = (int)numSamples;
    int16_t *tmp = (int16_t *)malloc((size_t)frames * 4);
    if (tmp) {
        int isFloat = (asbd->mFormatFlags & kAudioFormatFlagIsFloat) != 0;
        int isNonInterleaved = (asbd->mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0;

        if (isFloat && asbd->mBitsPerChannel == 32) {
            if (isNonInterleaved && abl->mNumberBuffers >= 2 && abl->mBuffers[0].mData && abl->mBuffers[1].mData) {
                const float *left = (const float *)abl->mBuffers[0].mData;
                const float *right = (const float *)abl->mBuffers[1].mData;
                int maxL = (int)(abl->mBuffers[0].mDataByteSize / sizeof(float));
                int maxR = (int)(abl->mBuffers[1].mDataByteSize / sizeof(float));
                if (frames > maxL) frames = maxL;
                if (frames > maxR) frames = maxR;
                for (int i = 0; i < frames; i++) {
                    tmp[i * 2]     = wc_float_to_s16(left[i]);
                    tmp[i * 2 + 1] = wc_float_to_s16(right[i]);
                }
                wc_audio_append_s16(ctx, tmp, frames);
            } else if (abl->mNumberBuffers >= 1 && abl->mBuffers[0].mData) {
                int ch = (int)asbd->mChannelsPerFrame;
                if (ch <= 0) ch = 1;
                const float *src = (const float *)abl->mBuffers[0].mData;
                int maxF = (int)(abl->mBuffers[0].mDataByteSize / (sizeof(float) * (size_t)ch));
                if (frames > maxF) frames = maxF;
                for (int i = 0; i < frames; i++) {
                    float l = src[i * ch];
                    float r = (ch >= 2) ? src[i * ch + 1] : l;
                    tmp[i * 2]     = wc_float_to_s16(l);
                    tmp[i * 2 + 1] = wc_float_to_s16(r);
                }
                wc_audio_append_s16(ctx, tmp, frames);
            }
        } else if (!isFloat && asbd->mBitsPerChannel == 16 && abl->mNumberBuffers >= 1 && abl->mBuffers[0].mData) {
            int ch = (int)asbd->mChannelsPerFrame;
            if (ch <= 0) ch = 1;
            const int16_t *src = (const int16_t *)abl->mBuffers[0].mData;
            int maxF = (int)(abl->mBuffers[0].mDataByteSize / (sizeof(int16_t) * (size_t)ch));
            if (frames > maxF) frames = maxF;
            for (int i = 0; i < frames; i++) {
                int16_t l = src[i * ch];
                int16_t r = (ch >= 2) ? src[i * ch + 1] : l;
                tmp[i * 2]     = l;
                tmp[i * 2 + 1] = r;
            }
            wc_audio_append_s16(ctx, tmp, frames);
        }
        free(tmp);
    }

    if (blockBuf) CFRelease(blockBuf);
    free(abl);
}

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    (void)stream;
    (void)error;
}

@end

int wc_darwin_audio_probe(void) {
    @autoreleasepool {
        int flags = 0;
        // ScreenCaptureKit audio requires macOS 13.0+
        if (@available(macOS 13.0, *)) {
            flags |= 1; // capture available
        }
        AudioConverterRef conv = NULL;
        if (wc_create_aac_converter(&conv) == noErr && conv) {
            flags |= 2; // native AudioToolbox AAC-LC available
            AudioConverterDispose(conv);
        }
        AudioDeviceID devID = wc_get_default_output_device();
        if (wc_output_device_supports_mute(devID)) {
            flags |= 4; // remote speaker mute available (ScreenCaptureKit taps pre-HAL!)
        }
        return flags;
    }
}

void *wc_darwin_audio_start(
    uint64_t handle,
    int prefer_aac,
    int mute_remote,
    char *err_buf,
    int err_len
) {
    @autoreleasepool {
        if (@available(macOS 13.0, *)) {
            // supported
        } else {
            audio_write_err(err_buf, err_len, @"ScreenCaptureKit audio requires macOS 13.0+");
            return NULL;
        }

        __block SCShareableContent *content = nil;
        __block NSError *contentErr = nil;
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        [SCShareableContent getShareableContentExcludingDesktopWindows:NO
                                                   onScreenWindowsOnly:NO
                                                     completionHandler:^(SCShareableContent *c, NSError *e) {
            content = c;
            contentErr = e;
            dispatch_semaphore_signal(sem);
        }];
        if (dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC)) != 0 || contentErr || !content) {
            audio_write_err(err_buf, err_len, contentErr ? [contentErr localizedDescription] : @"SCShareableContent timed out");
            return NULL;
        }
        SCDisplay *scDisp = content.displays.firstObject;
        if (!scDisp) {
            audio_write_err(err_buf, err_len, @"no active display available for ScreenCaptureKit audio");
            return NULL;
        }

        wc_audio_ctx_t *ctx = (wc_audio_ctx_t *)calloc(1, sizeof(wc_audio_ctx_t));
        if (!ctx) {
            audio_write_err(err_buf, err_len, @"out of memory");
            return NULL;
        }
        ctx->handle = handle;
        ctx->prefer_aac = prefer_aac ? 1 : 0;
        ctx->muted_dev = kAudioObjectUnknown;

        if (ctx->prefer_aac) {
            if (wc_create_aac_converter(&ctx->converter) != noErr) {
                ctx->converter = NULL;
                ctx->prefer_aac = 0;
            }
        }

        // Optional remote speaker mute (ScreenCaptureKit taps pre-HAL so muting speakers keeps full captured volume!)
        if (mute_remote) {
            AudioDeviceID devID = wc_get_default_output_device();
            if (wc_output_device_supports_mute(devID)) {
                UInt32 prev = 0;
                if (wc_get_output_mute(devID, &prev) && prev == 0) {
                    if (wc_set_output_mute(devID, 1)) {
                        ctx->muted_dev = devID;
                        ctx->prev_muted = prev;
                        ctx->restore_mute = 1;
                    }
                }
            }
        }

        SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:scDisp excludingWindows:@[]];
        SCStreamConfiguration *cfg = [[SCStreamConfiguration alloc] init];
        cfg.width = 64;
        cfg.height = 64;
        cfg.minimumFrameInterval = CMTimeMake(1, 1);
        cfg.showsCursor = NO;
        cfg.queueDepth = 2;
        if (@available(macOS 13.0, *)) {
            cfg.capturesAudio = YES;
            cfg.sampleRate = WC_AUDIO_SAMPLE_RATE;
            cfg.channelCount = WC_AUDIO_CHANNELS;
            cfg.excludesCurrentProcessAudio = YES;
        }

        WCAudioStreamHolder *holder = [[WCAudioStreamHolder alloc] init];
        holder.ctx = ctx;
        holder.audioQueue = dispatch_queue_create("com.wangcontrol.agent.scaudio", DISPATCH_QUEUE_SERIAL);
        SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:cfg delegate:holder];
        holder.stream = stream;

        NSError *addErr = nil;
        if (![stream addStreamOutput:holder type:SCStreamOutputTypeAudio sampleHandlerQueue:holder.audioQueue error:&addErr]) {
            if (ctx->restore_mute && ctx->muted_dev != kAudioObjectUnknown) {
                wc_set_output_mute(ctx->muted_dev, ctx->prev_muted);
            }
            if (ctx->converter) AudioConverterDispose(ctx->converter);
            free(ctx);
            audio_write_err(err_buf, err_len, addErr ? [addErr localizedDescription] : @"addStreamOutput(Audio) failed");
            return NULL;
        }

        dispatch_semaphore_t startSem = dispatch_semaphore_create(0);
        __block NSError *startErr = nil;
        [stream startCaptureWithCompletionHandler:^(NSError *err) {
            startErr = err;
            dispatch_semaphore_signal(startSem);
        }];
        if (dispatch_semaphore_wait(startSem, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC)) != 0 || startErr) {
            if (ctx->restore_mute && ctx->muted_dev != kAudioObjectUnknown) {
                wc_set_output_mute(ctx->muted_dev, ctx->prev_muted);
            }
            if (ctx->converter) AudioConverterDispose(ctx->converter);
            free(ctx);
            audio_write_err(err_buf, err_len, startErr ? [startErr localizedDescription] : @"SCStream audio start timed out");
            return NULL;
        }

        ctx->objc_holder = (__bridge_retained void *)holder;
        return (void *)ctx;
    }
}

void wc_darwin_audio_stop(void *stream_ptr) {
    if (!stream_ptr) return;
    @autoreleasepool {
        wc_audio_ctx_t *ctx = (wc_audio_ctx_t *)stream_ptr;
        ctx->stopped = 1;

        if (ctx->objc_holder) {
            WCAudioStreamHolder *holder = (__bridge_transfer WCAudioStreamHolder *)ctx->objc_holder;
            ctx->objc_holder = NULL;
            if (holder.stream) {
                dispatch_semaphore_t stopSem = dispatch_semaphore_create(0);
                [holder.stream stopCaptureWithCompletionHandler:^(NSError *err) {
                    (void)err;
                    dispatch_semaphore_signal(stopSem);
                }];
                dispatch_semaphore_wait(stopSem, dispatch_time(DISPATCH_TIME_NOW, 1500 * NSEC_PER_MSEC));
            }
            holder.ctx = NULL;
        }
        if (ctx->restore_mute && ctx->muted_dev != kAudioObjectUnknown) {
            wc_set_output_mute(ctx->muted_dev, ctx->prev_muted);
            ctx->restore_mute = 0;
        }
        if (ctx->converter) {
            AudioConverterDispose(ctx->converter);
            ctx->converter = NULL;
        }
        free(ctx);
    }
}

int wc_darwin_test_aac_encode(const uint8_t *pcm16, int pcm_len, int *total_out_bytes) {
    AudioConverterRef conv = NULL;
    OSStatus st = wc_create_aac_converter(&conv);
    if (st != noErr || !conv) {
        return -(int)(st ? st : 1);
    }
    int emitted = 0;
    int bytesSum = 0;
    int offset = 0;
    while (offset + WC_AUDIO_FRAME_BYTES <= pcm_len) {
        uint8_t outBuf[4096];
        AudioBufferList abl;
        abl.mNumberBuffers = 1;
        abl.mBuffers[0].mNumberChannels = WC_AUDIO_CHANNELS;
        abl.mBuffers[0].mDataByteSize = sizeof(outBuf);
        abl.mBuffers[0].mData = outBuf;

        UInt32 outPackets = 1;
        AudioStreamPacketDescription pktDesc;
        memset(&pktDesc, 0, sizeof(pktDesc));
        wc_aac_feed_t feed = { pcm16 + offset, WC_AUDIO_FRAME_BYTES, 0 };
        OSStatus cst = AudioConverterFillComplexBuffer(conv, wc_aac_input_proc, &feed, &outPackets, &abl, &pktDesc);
        if ((cst == noErr || cst == 1) && outPackets > 0 && pktDesc.mDataByteSize > 0) {
            emitted++;
            bytesSum += (int)pktDesc.mDataByteSize;
        }
        offset += WC_AUDIO_FRAME_BYTES;
    }
    AudioConverterDispose(conv);
    if (total_out_bytes) *total_out_bytes = bytesSum;
    return emitted;
}
