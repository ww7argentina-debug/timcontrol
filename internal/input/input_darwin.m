#import "input_darwin.h"

#import <ApplicationServices/ApplicationServices.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <dlfcn.h>

static CGEventSourceRef wc_event_source(void) {
    static CGEventSourceRef src = NULL;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        src = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
    });
    return src;
}

void wc_darwin_mouse_move(double x, double y, int held_button, uint64_t mod_flags) {
    CGPoint pt = CGPointMake((CGFloat)x, (CGFloat)y);
    CGEventType evType = kCGEventMouseMoved;
    CGMouseButton btn = kCGMouseButtonLeft;
    if (held_button == 0) {
        evType = kCGEventLeftMouseDragged;
        btn = kCGMouseButtonLeft;
    } else if (held_button == 2) {
        evType = kCGEventRightMouseDragged;
        btn = kCGMouseButtonRight;
    } else if (held_button == 1) {
        evType = kCGEventOtherMouseDragged;
        btn = kCGMouseButtonCenter;
    }
    CGEventRef ev = CGEventCreateMouseEvent(wc_event_source(), evType, pt, btn);
    if (!ev) return;
    if (mod_flags != 0) {
        CGEventSetFlags(ev, (CGEventFlags)mod_flags);
    }
    CGEventPost(kCGHIDEventTap, ev);
    CFRelease(ev);
}

void wc_darwin_mouse_button(double x, double y, int button, int down, int click_state, uint64_t mod_flags) {
    CGPoint pt = CGPointMake((CGFloat)x, (CGFloat)y);
    CGEventType evType;
    CGMouseButton btn;
    switch (button) {
        case 0:
            evType = down ? kCGEventLeftMouseDown : kCGEventLeftMouseUp;
            btn = kCGMouseButtonLeft;
            break;
        case 1:
            evType = down ? kCGEventOtherMouseDown : kCGEventOtherMouseUp;
            btn = kCGMouseButtonCenter;
            break;
        case 2:
            evType = down ? kCGEventRightMouseDown : kCGEventRightMouseUp;
            btn = kCGMouseButtonRight;
            break;
        default:
            return;
    }
    CGEventRef ev = CGEventCreateMouseEvent(wc_event_source(), evType, pt, btn);
    if (!ev) return;
    if (click_state > 1) {
        CGEventSetIntegerValueField(ev, kCGMouseEventClickState, (int64_t)click_state);
    }
    if (mod_flags != 0) {
        CGEventSetFlags(ev, (CGEventFlags)mod_flags);
    }
    CGEventPost(kCGHIDEventTap, ev);
    CFRelease(ev);
}

void wc_darwin_mouse_wheel(int32_t dx_px, int32_t dy_px, uint64_t mod_flags) {
    CGEventRef ev = CGEventCreateScrollWheelEvent2(
        wc_event_source(),
        kCGScrollEventUnitPixel,
        2,
        dy_px,
        dx_px,
        0
    );
    if (!ev) return;
    if (mod_flags != 0) {
        CGEventSetFlags(ev, (CGEventFlags)mod_flags);
    }
    CGEventPost(kCGHIDEventTap, ev);
    CFRelease(ev);
}

void wc_darwin_key_event(uint16_t keycode, int down, uint64_t mod_flags) {
    CGEventRef ev = CGEventCreateKeyboardEvent(wc_event_source(), (CGKeyCode)keycode, down ? true : false);
    if (!ev) return;
    CGEventSetFlags(ev, (CGEventFlags)mod_flags);
    CGEventPost(kCGHIDEventTap, ev);
    CFRelease(ev);
}

void wc_darwin_type_unicode(const uint16_t *utf16, int count) {
    if (!utf16 || count <= 0) return;
    // CoreGraphics limits CGEventKeyboardSetUnicodeString to 20 UTF-16 code units per event
    const int chunkMax = 20;
    for (int offset = 0; offset < count; offset += chunkMax) {
        int n = count - offset;
        if (n > chunkMax) n = chunkMax;
        CGEventRef down = CGEventCreateKeyboardEvent(wc_event_source(), 0, true);
        if (down) {
            CGEventKeyboardSetUnicodeString(down, (UniCharCount)n, (const UniChar *)(utf16 + offset));
            CGEventPost(kCGHIDEventTap, down);
            CFRelease(down);
        }
        CGEventRef up = CGEventCreateKeyboardEvent(wc_event_source(), 0, false);
        if (up) {
            CGEventKeyboardSetUnicodeString(up, (UniCharCount)n, (const UniChar *)(utf16 + offset));
            CGEventPost(kCGHIDEventTap, up);
            CFRelease(up);
        }
    }
}

void wc_darwin_lock_screen(void) {
    typedef void (*sac_lock_fn)(void);
    void *handle = dlopen("/System/Library/PrivateFrameworks/login.framework/login", RTLD_LAZY);
    if (handle) {
        sac_lock_fn fn = (sac_lock_fn)dlsym(handle, "SACLockScreenImmediate");
        if (fn) {
            fn();
            dlclose(handle);
            return;
        }
        dlclose(handle);
    }
    // Fallback: Control + Command + Q
    uint64_t flags = (uint64_t)(kCGEventFlagMaskControl | kCGEventFlagMaskCommand);
    wc_darwin_key_event(0x0C, 1, flags);
    wc_darwin_key_event(0x0C, 0, flags);
}
