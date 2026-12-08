#import "screen_darwin.h"

#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <Foundation/Foundation.h>
#import <IOKit/pwr_mgt/IOPMLib.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <VideoToolbox/VideoToolbox.h>
#import <math.h>
#import <stdlib.h>
#import <string.h>

// Forward protocols for dynamic runtime access to CoreGraphics CGVirtualDisplay
// (no private SDK headers required; resolved at runtime via NSClassFromString).
@protocol WCVirtualDisplayModeProto <NSObject>
- (instancetype)initWithWidth:(unsigned int)width height:(unsigned int)height refreshRate:(double)refreshRate;
@end

@protocol WCVirtualDisplaySettingsProto <NSObject>
@property (nonatomic) unsigned int hiDPI;
@property (nonatomic, strong) NSArray *modes;
@end

@protocol WCVirtualDisplayDescriptorProto <NSObject>
@property (nonatomic, strong) NSString *name;
@property (nonatomic) unsigned int maxPixelsWide;
@property (nonatomic) unsigned int maxPixelsHigh;
@property (nonatomic) CGSize sizeInMillimeters;
@property (nonatomic) unsigned int productID;
@property (nonatomic) unsigned int vendorID;
@property (nonatomic) unsigned int serialNum;
@property (nonatomic) CGPoint whitePoint;
@property (nonatomic) CGPoint redPrimary;
@property (nonatomic) CGPoint greenPrimary;
@property (nonatomic) CGPoint bluePrimary;
@property (nonatomic, strong) dispatch_queue_t dispatchQueue;
@property (nonatomic, copy) void (^terminationHandler)(id, id);
@end

@protocol WCVirtualDisplayProto <NSObject>
@property (nonatomic, readonly) CGDirectDisplayID displayID;
- (instancetype)initWithDescriptor:(id)descriptor;
- (BOOL)applySettings:(id)settings;
@end

static id gVirtualDisplay = nil;
static uint32_t gVirtualDisplayID = 0;
static int gVirtualW = 0;
static int gVirtualH = 0;
static int gVirtualHiDPI = 0;
static dispatch_queue_t gVirtualQueue = nil;

static IOPMAssertionID gSleepAssertionID = 0;
static int gSleepAssertionHeld = 0;

static void write_err(char *buf, int len, NSString *msg) {
    if (!buf || len <= 0) return;
    const char *utf8 = msg ? [msg UTF8String] : "unknown error";
    if (!utf8) utf8 = "unknown error";
    snprintf(buf, (size_t)len, "%s", utf8);
}

int wc_darwin_has_screen_permission(void) {
    return CGPreflightScreenCaptureAccess() ? 1 : 0;
}

int wc_darwin_request_screen_permission(void) {
    return CGRequestScreenCaptureAccess() ? 1 : 0;
}

int wc_darwin_has_accessibility_permission(void) {
    return AXIsProcessTrusted() ? 1 : 0;
}

int wc_darwin_request_accessibility_permission(void) {
    @autoreleasepool {
        NSDictionary *opts = @{ (__bridge id)kAXTrustedCheckOptionPrompt : @YES };
        return AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)opts) ? 1 : 0;
    }
}

void wc_darwin_wake_display(void) {
    IOPMAssertionID aid = 0;
    IOPMAssertionDeclareUserActivity(CFSTR("WANG Control remote session wake"), kIOPMUserActiveLocal, &aid);
}

void wc_darwin_set_prevent_sleep(int active) {
    if (active) {
        if (!gSleepAssertionHeld) {
            IOReturn r = IOPMAssertionCreateWithName(
                kIOPMAssertionTypePreventUserIdleDisplaySleep,
                kIOPMAssertionLevelOn,
                CFSTR("WANG Control active remote desktop session"),
                &gSleepAssertionID
            );
            if (r == kIOReturnSuccess) {
                gSleepAssertionHeld = 1;
            }
        }
    } else {
        if (gSleepAssertionHeld) {
            IOPMAssertionRelease(gSleepAssertionID);
            gSleepAssertionID = 0;
            gSleepAssertionHeld = 0;
        }
    }
}

uint32_t wc_darwin_get_virtual_display_id(void) {
    return gVirtualDisplayID;
}

void wc_darwin_destroy_virtual_display(void) {
    @autoreleasepool {
        gVirtualDisplay = nil;
        gVirtualDisplayID = 0;
        gVirtualW = 0;
        gVirtualH = 0;
        gVirtualHiDPI = 0;
    }
}

uint32_t wc_darwin_set_virtual_display(int width, int height, int hidpi) {
    @autoreleasepool {
        if (width < 640 || height < 480) {
            wc_darwin_destroy_virtual_display();
            return 0;
        }
        if (gVirtualDisplay != nil && gVirtualDisplayID != 0 &&
            gVirtualW == width && gVirtualH == height && gVirtualHiDPI == hidpi) {
            return gVirtualDisplayID;
        }

        Class descCls = NSClassFromString(@"CGVirtualDisplayDescriptor");
        Class dispCls = NSClassFromString(@"CGVirtualDisplay");
        Class settingsCls = NSClassFromString(@"CGVirtualDisplaySettings");
        Class modeCls = NSClassFromString(@"CGVirtualDisplayMode");
        if (!descCls || !dispCls || !settingsCls || !modeCls) {
            return 0;
        }

        // Tear down any previous virtual display cleanly before creating a new geometry
        wc_darwin_destroy_virtual_display();

        if (!gVirtualQueue) {
            gVirtualQueue = dispatch_queue_create("com.wangcontrol.agent.vdisplay", DISPATCH_QUEUE_SERIAL);
        }

        unsigned int scale = hidpi ? 2u : 1u;
        unsigned int maxPxW = (unsigned int)width * scale;
        unsigned int maxPxH = (unsigned int)height * scale;

        id<WCVirtualDisplayDescriptorProto> desc = [[descCls alloc] init];
        if (!desc) return 0;

        if ([desc respondsToSelector:@selector(setName:)]) desc.name = @"WANG Control Virtual";
        if ([desc respondsToSelector:@selector(setMaxPixelsWide:)]) desc.maxPixelsWide = maxPxW;
        if ([desc respondsToSelector:@selector(setMaxPixelsHigh:)]) desc.maxPixelsHigh = maxPxH;
        if ([desc respondsToSelector:@selector(setSizeInMillimeters:)]) desc.sizeInMillimeters = CGSizeMake(597.0, 336.0);
        if ([desc respondsToSelector:@selector(setVendorID:)]) desc.vendorID = 0x1337;
        if ([desc respondsToSelector:@selector(setProductID:)]) desc.productID = 0x5743;
        if ([desc respondsToSelector:@selector(setSerialNum:)]) desc.serialNum = 0x0001;
        if ([desc respondsToSelector:@selector(setWhitePoint:)]) desc.whitePoint = CGPointMake(0.3127, 0.3290);
        if ([desc respondsToSelector:@selector(setRedPrimary:)]) desc.redPrimary = CGPointMake(0.64, 0.33);
        if ([desc respondsToSelector:@selector(setGreenPrimary:)]) desc.greenPrimary = CGPointMake(0.30, 0.60);
        if ([desc respondsToSelector:@selector(setBluePrimary:)]) desc.bluePrimary = CGPointMake(0.15, 0.06);
        if ([desc respondsToSelector:@selector(setDispatchQueue:)]) desc.dispatchQueue = gVirtualQueue;
        if ([desc respondsToSelector:@selector(setTerminationHandler:)]) {
            desc.terminationHandler = ^(id d, id err) {
                (void)d; (void)err;
                gVirtualDisplayID = 0;
            };
        }

        id<WCVirtualDisplayProto> vd = [[dispCls alloc] initWithDescriptor:desc];
        if (!vd) {
            return 0;
        }

        id<WCVirtualDisplaySettingsProto> settings = [[settingsCls alloc] init];
        if ([settings respondsToSelector:@selector(setHiDPI:)]) {
            settings.hiDPI = hidpi ? 1u : 0u;
        }
        NSMutableArray *modes = [NSMutableArray array];
        id<WCVirtualDisplayModeProto> primaryMode = [[modeCls alloc] initWithWidth:(unsigned int)width height:(unsigned int)height refreshRate:60.0];
        if (primaryMode) [modes addObject:primaryMode];
        if (width != 1920 || height != 1080) {
            id<WCVirtualDisplayModeProto> m1080 = [[modeCls alloc] initWithWidth:1920 height:1080 refreshRate:60.0];
            if (m1080) [modes addObject:m1080];
        }
        if ([settings respondsToSelector:@selector(setModes:)]) {
            settings.modes = modes;
        }
        if ([vd respondsToSelector:@selector(applySettings:)]) {
            [vd applySettings:settings];
        }

        CGDirectDisplayID did = 0;
        if ([vd respondsToSelector:@selector(displayID)]) {
            did = vd.displayID;
        }
        if (did == 0) {
            return 0;
        }

        gVirtualDisplay = vd;
        gVirtualDisplayID = (uint32_t)did;
        gVirtualW = width;
        gVirtualH = height;
        gVirtualHiDPI = hidpi;
        return gVirtualDisplayID;
    }
}

int wc_darwin_list_displays(wc_darwin_display_t *out, int max_count) {
    @autoreleasepool {
        if (!out || max_count <= 0) return 0;

        CGDirectDisplayID ids[16];
        uint32_t count = 0;
        CGError err = CGGetActiveDisplayList(16, ids, &count);
        if (err != kCGErrorSuccess || count == 0) {
            return 0;
        }

        CGDirectDisplayID mainID = CGMainDisplayID();
        int written = 0;

        // Place main display first so Display 0 is always the primary desktop
        for (int pass = 0; pass < 2 && written < max_count; pass++) {
            for (uint32_t i = 0; i < count && written < max_count; i++) {
                CGDirectDisplayID did = ids[i];
                int isPrimary = (did == mainID) ? 1 : 0;
                if ((pass == 0 && !isPrimary) || (pass == 1 && isPrimary)) {
                    continue;
                }
                CGRect bounds = CGDisplayBounds(did);
                if (bounds.size.width < 64 || bounds.size.height < 64) {
                    continue;
                }

                int32_t pxW = (int32_t)llround(bounds.size.width);
                int32_t pxH = (int32_t)llround(bounds.size.height);
                int32_t hz = 60;

                CGDisplayModeRef mode = CGDisplayCopyDisplayMode(did);
                if (mode) {
                    size_t mw = CGDisplayModeGetPixelWidth(mode);
                    size_t mh = CGDisplayModeGetPixelHeight(mode);
                    if (mw >= 64 && mh >= 64) {
                        pxW = (int32_t)mw;
                        pxH = (int32_t)mh;
                    }
                    double r = CGDisplayModeGetRefreshRate(mode);
                    if (r >= 24.0 && r <= 360.0) {
                        hz = (int32_t)llround(r);
                    }
                    CGDisplayModeRelease(mode);
                }

                wc_darwin_display_t *d = &out[written];
                memset(d, 0, sizeof(*d));
                d->display_id = (uint32_t)did;
                d->x = (int32_t)llround(bounds.origin.x);
                d->y = (int32_t)llround(bounds.origin.y);
                d->width_pt = (int32_t)llround(bounds.size.width);
                d->height_pt = (int32_t)llround(bounds.size.height);
                d->width_px = pxW;
                d->height_px = pxH;
                d->refresh_hz = hz;
                d->is_primary = isPrimary;
                d->is_virtual = (gVirtualDisplayID != 0 && did == gVirtualDisplayID) ? 1 : 0;
                if (d->is_virtual) {
                    snprintf(d->name, sizeof(d->name), "Virtual Display %d (%dx%d)", written + 1, pxW, pxH);
                } else {
                    snprintf(d->name, sizeof(d->name), "Display %d (%dx%d)", written + 1, pxW, pxH);
                }
                written++;
            }
        }
        return written;
    }
}

// --- Annex-B Conversion & VideoToolbox Output Callback ---

static void append_start_code(NSMutableData *buf) {
    static const uint8_t sc[4] = {0x00, 0x00, 0x00, 0x01};
    [buf appendBytes:sc length:4];
}

typedef struct {
    uint64_t handle;
    int      use_hevc;
    int      stopped;
    int      force_keyframe;
    VTCompressionSessionRef vt_session;
    void    *objc_stream; // retained WCStreamHolder*
} wc_stream_ctx_t;

static void wc_vt_output_callback(
    void *outputCallbackRefCon,
    void *sourceFrameRefCon,
    OSStatus status,
    VTEncodeInfoFlags infoFlags,
    CMSampleBufferRef sampleBuffer
) {
    (void)sourceFrameRefCon;
    (void)infoFlags;
    wc_stream_ctx_t *ctx = (wc_stream_ctx_t *)outputCallbackRefCon;
    if (!ctx || ctx->stopped || status != noErr || !sampleBuffer) {
        return;
    }
    if (!CMSampleBufferDataIsReady(sampleBuffer)) {
        return;
    }

    @autoreleasepool {
        BOOL isKey = YES;
        CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, false);
        if (attachments && CFArrayGetCount(attachments) > 0) {
            CFDictionaryRef dict = (CFDictionaryRef)CFArrayGetValueAtIndex(attachments, 0);
            if (dict && CFDictionaryContainsKey(dict, kCMSampleAttachmentKey_NotSync)) {
                CFBooleanRef notSync = (CFBooleanRef)CFDictionaryGetValue(dict, kCMSampleAttachmentKey_NotSync);
                if (notSync == kCFBooleanTrue) {
                    isKey = NO;
                }
            }
        }

        CMVideoFormatDescriptionRef fmt = CMSampleBufferGetFormatDescription(sampleBuffer);
        int nalLenSize = 4;
        NSMutableData *annexB = [NSMutableData dataWithCapacity:32768];

        if (isKey && fmt) {
            if (ctx->use_hevc) {
                size_t paramCount = 0;
                if (CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(fmt, 0, NULL, NULL, &paramCount, &nalLenSize) == noErr) {
                    for (size_t i = 0; i < paramCount; i++) {
                        const uint8_t *ps = NULL;
                        size_t psLen = 0;
                        if (CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(fmt, i, &ps, &psLen, NULL, NULL) == noErr && ps && psLen > 0) {
                            append_start_code(annexB);
                            [annexB appendBytes:ps length:psLen];
                        }
                    }
                }
            } else {
                size_t paramCount = 0;
                if (CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, 0, NULL, NULL, &paramCount, &nalLenSize) == noErr) {
                    for (size_t i = 0; i < paramCount; i++) {
                        const uint8_t *ps = NULL;
                        size_t psLen = 0;
                        if (CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, i, &ps, &psLen, NULL, NULL) == noErr && ps && psLen > 0) {
                            append_start_code(annexB);
                            [annexB appendBytes:ps length:psLen];
                        }
                    }
                }
            }
        } else if (fmt) {
            if (ctx->use_hevc) {
                CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(fmt, 0, NULL, NULL, NULL, &nalLenSize);
            } else {
                CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, 0, NULL, NULL, NULL, &nalLenSize);
            }
        }
        if (nalLenSize <= 0 || nalLenSize > 4) {
            nalLenSize = 4;
        }

        CMBlockBufferRef blockBuf = CMSampleBufferGetDataBuffer(sampleBuffer);
        if (!blockBuf) return;

        size_t totalLen = CMBlockBufferGetDataLength(blockBuf);
        if (totalLen == 0) return;

        uint8_t *heapCopy = NULL;
        const uint8_t *src = NULL;
        if (CMBlockBufferIsRangeContiguous(blockBuf, 0, totalLen)) {
            char *rawPtr = NULL;
            if (CMBlockBufferGetDataPointer(blockBuf, 0, NULL, NULL, &rawPtr) != kCMBlockBufferNoErr || !rawPtr) {
                return;
            }
            src = (const uint8_t *)rawPtr;
        } else {
            heapCopy = (uint8_t *)malloc(totalLen);
            if (!heapCopy) return;
            if (CMBlockBufferCopyDataBytes(blockBuf, 0, totalLen, heapCopy) != kCMBlockBufferNoErr) {
                free(heapCopy);
                return;
            }
            src = heapCopy;
        }

        size_t offset = 0;
        while (offset + (size_t)nalLenSize <= totalLen) {
            uint32_t nalLen = 0;
            for (int b = 0; b < nalLenSize; b++) {
                nalLen = (nalLen << 8) | src[offset + (size_t)b];
            }
            offset += (size_t)nalLenSize;
            if (nalLen == 0 || offset + nalLen > totalLen) {
                break;
            }
            append_start_code(annexB);
            [annexB appendBytes:(src + offset) length:nalLen];
            offset += nalLen;
        }
        if (heapCopy) {
            free(heapCopy);
        }

        if (annexB.length > 0 && !ctx->stopped) {
            wcDarwinOnVideoPacket(
                ctx->handle,
                (void *)annexB.bytes,
                (int)annexB.length,
                isKey ? 1 : 0,
                ctx->use_hevc ? 1 : 0
            );
        }
    }
}

// --- ScreenCaptureKit Stream Delegate ---

@interface WCStreamHolder : NSObject <SCStreamOutput, SCStreamDelegate>
@property (nonatomic, strong) SCStream *stream;
@property (nonatomic, strong) dispatch_queue_t sampleQueue;
@property (nonatomic, assign) wc_stream_ctx_t *ctx;
@property (nonatomic, assign) int64_t frameCount;
@end

@implementation WCStreamHolder

- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer ofType:(SCStreamOutputType)type {
    (void)stream;
    if (type != SCStreamOutputTypeScreen || !sampleBuffer || !self.ctx || self.ctx->stopped) {
        return;
    }
    CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, false);
    if (attachments && CFArrayGetCount(attachments) > 0) {
        NSDictionary *dict = (__bridge NSDictionary *)CFArrayGetValueAtIndex(attachments, 0);
        NSNumber *statusNum = dict[SCStreamFrameInfoStatus];
        if (statusNum && [statusNum integerValue] != SCFrameStatusComplete) {
            return;
        }
    }
    CVImageBufferRef imgBuf = CMSampleBufferGetImageBuffer(sampleBuffer);
    if (!imgBuf) {
        return;
    }

    CMTime pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer);
    if (!CMTIME_IS_VALID(pts)) {
        pts = CMTimeMake(self.frameCount, 60);
    }
    self.frameCount++;

    NSDictionary *frameProps = nil;
    if (self.frameCount == 1 || __sync_lock_test_and_set(&self.ctx->force_keyframe, 0) != 0) {
        frameProps = @{ (__bridge NSString *)kVTEncodeFrameOptionKey_ForceKeyFrame : @YES };
    }

    VTCompressionSessionEncodeFrame(
        self.ctx->vt_session,
        imgBuf,
        pts,
        kCMTimeInvalid,
        (__bridge CFDictionaryRef)frameProps,
        NULL,
        NULL
    );
}

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    (void)stream;
    if (!self.ctx || self.ctx->stopped) return;
    NSString *msg = error ? [error localizedDescription] : @"ScreenCaptureKit stream stopped";
    const char *utf8 = [msg UTF8String];
    if (!utf8) utf8 = "ScreenCaptureKit stream stopped";
    char *copy = strdup(utf8);
    if (copy) {
        wcDarwinOnStreamError(self.ctx->handle, copy);
        free(copy);
    }
}

@end

static SCDisplay *find_sc_display(uint32_t display_id, NSString **outErr) {
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    __block SCShareableContent *content = nil;
    __block NSError *scErr = nil;

    [SCShareableContent getShareableContentExcludingDesktopWindows:NO
                                               onScreenWindowsOnly:YES
                                                 completionHandler:^(SCShareableContent *c, NSError *err) {
        content = c;
        scErr = err;
        dispatch_semaphore_signal(sem);
    }];

    if (dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC)) != 0) {
        if (outErr) *outErr = @"ScreenCaptureKit content query timed out";
        return nil;
    }
    if (scErr || !content) {
        if (outErr) *outErr = scErr ? [scErr localizedDescription] : @"ScreenCaptureKit unavailable (check Screen Recording permission)";
        return nil;
    }
    SCDisplay *found = nil;
    for (SCDisplay *d in content.displays) {
        if ((uint32_t)d.displayID == display_id) {
            found = d;
            break;
        }
    }
    if (!found && content.displays.count > 0) {
        found = content.displays.firstObject;
    }
    if (!found && outErr) {
        *outErr = @"No capturable macOS display found";
    }
    return found;
}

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
) {
    @autoreleasepool {
        if (!wc_darwin_has_screen_permission()) {
            write_err(err_buf, err_len, @"missing macOS Screen Recording permission");
            return NULL;
        }
        wc_darwin_wake_display();

        NSString *findErr = nil;
        SCDisplay *scDisp = find_sc_display(display_id, &findErr);
        if (!scDisp) {
            write_err(err_buf, err_len, findErr ?: @"display lookup failed");
            return NULL;
        }

        if (dst_w <= 0 || dst_h <= 0) {
            dst_w = (int)scDisp.width;
            dst_h = (int)scDisp.height;
        }
        dst_w &= ~1;
        dst_h &= ~1;
        if (dst_w < 64 || dst_h < 64) {
            write_err(err_buf, err_len, @"invalid target stream size");
            return NULL;
        }
        if (fps <= 0) fps = 60;
        if (fps > 120) fps = 120;
        if (bitrate_kbps <= 0) bitrate_kbps = 12000;

        wc_stream_ctx_t *ctx = (wc_stream_ctx_t *)calloc(1, sizeof(wc_stream_ctx_t));
        if (!ctx) {
            write_err(err_buf, err_len, @"out of memory");
            return NULL;
        }
        ctx->handle = handle;
        ctx->use_hevc = use_hevc ? 1 : 0;

        CMVideoCodecType codecType = use_hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264;
        NSDictionary *encSpec = @{
            (__bridge NSString *)kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder : @YES
        };
        NSDictionary *srcAttrs = @{
            (__bridge NSString *)kCVPixelBufferPixelFormatTypeKey : @(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
            (__bridge NSString *)kCVPixelBufferIOSurfacePropertiesKey : @{}
        };

        OSStatus vtStatus = VTCompressionSessionCreate(
            kCFAllocatorDefault,
            dst_w,
            dst_h,
            codecType,
            (__bridge CFDictionaryRef)encSpec,
            (__bridge CFDictionaryRef)srcAttrs,
            kCFAllocatorDefault,
            wc_vt_output_callback,
            ctx,
            &ctx->vt_session
        );
        if (vtStatus != noErr || !ctx->vt_session) {
            free(ctx);
            write_err(err_buf, err_len, [NSString stringWithFormat:@"VTCompressionSessionCreate failed (%d)", (int)vtStatus]);
            return NULL;
        }

        VTSessionSetProperty(ctx->vt_session, kVTCompressionPropertyKey_RealTime, kCFBooleanTrue);
        VTSessionSetProperty(ctx->vt_session, kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse);
        VTSessionSetProperty(ctx->vt_session, kVTCompressionPropertyKey_ExpectedFrameRate, (__bridge CFTypeRef)@(fps));
        VTSessionSetProperty(ctx->vt_session, kVTCompressionPropertyKey_MaxKeyFrameInterval, (__bridge CFTypeRef)@(fps * 2));
        VTSessionSetProperty(ctx->vt_session, kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, (__bridge CFTypeRef)@(2.0));

        int64_t avgBitrate = (int64_t)bitrate_kbps * 1000;
        VTSessionSetProperty(ctx->vt_session, kVTCompressionPropertyKey_AverageBitRate, (__bridge CFTypeRef)@(avgBitrate));
        int64_t limitBytesPerSec = (avgBitrate * 4 / 3) / 8;
        if (limitBytesPerSec < 128000) limitBytesPerSec = 128000;
        NSArray *rateLimits = @[ @(limitBytesPerSec), @(1.0) ];
        VTSessionSetProperty(ctx->vt_session, kVTCompressionPropertyKey_DataRateLimits, (__bridge CFArrayRef)rateLimits);

        if (use_hevc) {
            VTSessionSetProperty(ctx->vt_session, kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_HEVC_Main_AutoLevel);
        } else {
            VTSessionSetProperty(ctx->vt_session, kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_H264_High_5_2);
        }
        VTSessionSetProperty(ctx->vt_session, kVTCompressionPropertyKey_ColorPrimaries, kCVImageBufferColorPrimaries_ITU_R_709_2);
        VTSessionSetProperty(ctx->vt_session, kVTCompressionPropertyKey_TransferFunction, kCVImageBufferTransferFunction_ITU_R_709_2);
        VTSessionSetProperty(ctx->vt_session, kVTCompressionPropertyKey_YCbCrMatrix, kCVImageBufferYCbCrMatrix_ITU_R_709_2);
        VTCompressionSessionPrepareToEncodeFrames(ctx->vt_session);

        SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:scDisp excludingWindows:@[]];
        SCStreamConfiguration *cfg = [[SCStreamConfiguration alloc] init];
        cfg.width = (size_t)dst_w;
        cfg.height = (size_t)dst_h;
        cfg.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
        cfg.minimumFrameInterval = CMTimeMake(1, fps);
        cfg.showsCursor = YES;
        cfg.queueDepth = 3;
        cfg.colorSpaceName = kCGColorSpaceITUR_709;

        WCStreamHolder *holder = [[WCStreamHolder alloc] init];
        holder.ctx = ctx;
        holder.sampleQueue = dispatch_queue_create("com.wangcontrol.agent.scstream", DISPATCH_QUEUE_SERIAL);
        SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:cfg delegate:holder];
        holder.stream = stream;

        NSError *addErr = nil;
        if (![stream addStreamOutput:holder type:SCStreamOutputTypeScreen sampleHandlerQueue:holder.sampleQueue error:&addErr]) {
            VTCompressionSessionInvalidate(ctx->vt_session);
            CFRelease(ctx->vt_session);
            free(ctx);
            write_err(err_buf, err_len, addErr ? [addErr localizedDescription] : @"addStreamOutput failed");
            return NULL;
        }

        dispatch_semaphore_t startSem = dispatch_semaphore_create(0);
        __block NSError *startErr = nil;
        [stream startCaptureWithCompletionHandler:^(NSError *err) {
            startErr = err;
            dispatch_semaphore_signal(startSem);
        }];
        if (dispatch_semaphore_wait(startSem, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC)) != 0 || startErr) {
            VTCompressionSessionInvalidate(ctx->vt_session);
            CFRelease(ctx->vt_session);
            free(ctx);
            write_err(err_buf, err_len, startErr ? [startErr localizedDescription] : @"SCStream startCapture timed out");
            return NULL;
        }

        ctx->objc_stream = (__bridge_retained void *)holder;
        wc_darwin_set_prevent_sleep(1);
        return (void *)ctx;
    }
}

void wc_darwin_stream_force_keyframe(void *stream_ptr) {
    if (!stream_ptr) return;
    wc_stream_ctx_t *ctx = (wc_stream_ctx_t *)stream_ptr;
    __sync_lock_test_and_set(&ctx->force_keyframe, 1);
}

void wc_darwin_stream_stop(void *stream_ptr) {
    if (!stream_ptr) return;
    @autoreleasepool {
        wc_stream_ctx_t *ctx = (wc_stream_ctx_t *)stream_ptr;
        ctx->stopped = 1;
        wc_darwin_set_prevent_sleep(0);

        if (ctx->objc_stream) {
            WCStreamHolder *holder = (__bridge_transfer WCStreamHolder *)ctx->objc_stream;
            ctx->objc_stream = NULL;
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
        if (ctx->vt_session) {
            VTCompressionSessionInvalidate(ctx->vt_session);
            CFRelease(ctx->vt_session);
            ctx->vt_session = NULL;
        }
        free(ctx);
    }
}

// --- Single-frame ScreenCaptureKit RGBA snapshot (JPEG / tile fallback) ---

@interface WCOneShotCapture : NSObject <SCStreamOutput>
@property (nonatomic, strong) dispatch_semaphore_t sem;
@property (nonatomic, assign) int captured;
@property (nonatomic, assign) uint8_t *rgba;
@property (nonatomic, assign) int width;
@property (nonatomic, assign) int height;
@end

@implementation WCOneShotCapture
- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer ofType:(SCStreamOutputType)type {
    (void)stream;
    if (type != SCStreamOutputTypeScreen || self.captured || !sampleBuffer) return;
    CVImageBufferRef imgBuf = CMSampleBufferGetImageBuffer(sampleBuffer);
    if (!imgBuf) return;
    CVPixelBufferLockBaseAddress(imgBuf, kCVPixelBufferLock_ReadOnly);
    size_t w = CVPixelBufferGetWidth(imgBuf);
    size_t h = CVPixelBufferGetHeight(imgBuf);
    size_t bpr = CVPixelBufferGetBytesPerRow(imgBuf);
    const uint8_t *base = (const uint8_t *)CVPixelBufferGetBaseAddress(imgBuf);
    if (base && w >= 64 && h >= 64) {
        uint8_t *out = (uint8_t *)malloc(w * h * 4);
        if (out) {
            for (size_t y = 0; y < h; y++) {
                const uint8_t *srow = base + y * bpr;
                uint8_t *drow = out + y * w * 4;
                for (size_t x = 0; x < w; x++) {
                    // BGRA -> RGBA
                    drow[x * 4 + 0] = srow[x * 4 + 2];
                    drow[x * 4 + 1] = srow[x * 4 + 1];
                    drow[x * 4 + 2] = srow[x * 4 + 0];
                    drow[x * 4 + 3] = 255;
                }
            }
            self.rgba = out;
            self.width = (int)w;
            self.height = (int)h;
            self.captured = 1;
        }
    }
    CVPixelBufferUnlockBaseAddress(imgBuf, kCVPixelBufferLock_ReadOnly);
    if (self.captured && self.sem) {
        dispatch_semaphore_signal(self.sem);
    }
}
@end

int wc_darwin_capture_rgba(uint32_t display_id, uint8_t **out_rgba, int *out_w, int *out_h, char *err_buf, int err_len) {
    @autoreleasepool {
        if (!out_rgba || !out_w || !out_h) return -1;
        *out_rgba = NULL;
        *out_w = 0;
        *out_h = 0;

        if (!wc_darwin_has_screen_permission()) {
            write_err(err_buf, err_len, @"missing macOS Screen Recording permission");
            return -2;
        }

        NSString *findErr = nil;
        SCDisplay *scDisp = find_sc_display(display_id, &findErr);
        if (!scDisp) {
            write_err(err_buf, err_len, findErr ?: @"no display");
            return -3;
        }

        SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:scDisp excludingWindows:@[]];
        SCStreamConfiguration *cfg = [[SCStreamConfiguration alloc] init];
        cfg.width = scDisp.width;
        cfg.height = scDisp.height;
        cfg.pixelFormat = kCVPixelFormatType_32BGRA;
        cfg.showsCursor = YES;

        if (@available(macOS 14.0, *)) {
            dispatch_semaphore_t sem = dispatch_semaphore_create(0);
            __block CGImageRef cgImg = NULL;
            __block NSError *capErr = nil;
            [SCScreenshotManager captureImageWithFilter:filter
                                          configuration:cfg
                                      completionHandler:^(CGImageRef image, NSError *error) {
                if (image) cgImg = CGImageRetain(image);
                capErr = error;
                dispatch_semaphore_signal(sem);
            }];
            if (dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC)) == 0 && cgImg) {
                size_t w = CGImageGetWidth(cgImg);
                size_t h = CGImageGetHeight(cgImg);
                uint8_t *rgba = (uint8_t *)calloc(w * h * 4, 1);
                if (rgba) {
                    CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
                    CGContextRef gctx = CGBitmapContextCreate(
                        rgba, w, h, 8, w * 4, cs,
                        kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big
                    );
                    if (gctx) {
                        CGContextDrawImage(gctx, CGRectMake(0, 0, (CGFloat)w, (CGFloat)h), cgImg);
                        CGContextRelease(gctx);
                        CGColorSpaceRelease(cs);
                        CGImageRelease(cgImg);
                        *out_rgba = rgba;
                        *out_w = (int)w;
                        *out_h = (int)h;
                        return 0;
                    }
                    CGColorSpaceRelease(cs);
                    free(rgba);
                }
                CGImageRelease(cgImg);
            }
            if (capErr) {
                write_err(err_buf, err_len, [capErr localizedDescription]);
            }
        }

        // macOS 12.3~13.x fallback: single-frame SCStream capture
        WCOneShotCapture *oneshot = [[WCOneShotCapture alloc] init];
        oneshot.sem = dispatch_semaphore_create(0);
        dispatch_queue_t q = dispatch_queue_create("com.wangcontrol.agent.oneshot", DISPATCH_QUEUE_SERIAL);
        SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:cfg delegate:nil];
        NSError *addErr = nil;
        if (![stream addStreamOutput:oneshot type:SCStreamOutputTypeScreen sampleHandlerQueue:q error:&addErr]) {
            write_err(err_buf, err_len, addErr ? [addErr localizedDescription] : @"oneshot addStreamOutput failed");
            return -4;
        }
        [stream startCaptureWithCompletionHandler:^(NSError *err) { (void)err; }];
        dispatch_semaphore_wait(oneshot.sem, dispatch_time(DISPATCH_TIME_NOW, 1500 * NSEC_PER_MSEC));
        dispatch_semaphore_t stopSem = dispatch_semaphore_create(0);
        [stream stopCaptureWithCompletionHandler:^(NSError *err) { (void)err; dispatch_semaphore_signal(stopSem); }];
        dispatch_semaphore_wait(stopSem, dispatch_time(DISPATCH_TIME_NOW, 1 * NSEC_PER_SEC));

        if (oneshot.captured && oneshot.rgba) {
            *out_rgba = oneshot.rgba;
            *out_w = oneshot.width;
            *out_h = oneshot.height;
            return 0;
        }
        write_err(err_buf, err_len, @"single-frame capture timed out");
        return -5;
    }
}
