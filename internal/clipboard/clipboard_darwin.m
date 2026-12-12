#import "clipboard_darwin.h"

#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <stdlib.h>
#import <string.h>

int wc_darwin_clipboard_read(uint8_t **out_data, int *out_len) {
    @autoreleasepool {
        if (!out_data || !out_len) return 0;
        *out_data = NULL;
        *out_len = 0;

        NSPasteboard *pb = [NSPasteboard generalPasteboard];
        if (!pb) return 0;

        // 0. Check copied file URLs first (Finder Cmd+C also sets filename text & icon image)
        NSDictionary *urlOpts = @{ NSPasteboardURLReadingFileURLsOnlyKey: @YES };
        NSArray *urls = [pb readObjectsForClasses:@[[NSURL class]] options:urlOpts];
        if (urls && urls.count > 0) {
            NSMutableArray<NSString *> *paths = [NSMutableArray arrayWithCapacity:urls.count];
            NSFileManager *fm = [NSFileManager defaultManager];
            for (id obj in urls) {
                if (![obj isKindOfClass:[NSURL class]]) continue;
                NSURL *u = (NSURL *)obj;
                if (!u.isFileURL) continue;
                NSString *p = u.path;
                if (p && p.length > 0 && [fm fileExistsAtPath:p]) {
                    [paths addObject:p];
                }
            }
            if (paths.count > 0) {
                NSString *joined = [paths componentsJoinedByString:@"\n"];
                NSData *utf8 = [joined dataUsingEncoding:NSUTF8StringEncoding];
                if (utf8 && utf8.length > 0 && utf8.length <= 4 * 1024 * 1024) {
                    uint8_t *buf = (uint8_t *)malloc(utf8.length);
                    if (!buf) return 0;
                    memcpy(buf, utf8.bytes, utf8.length);
                    *out_data = buf;
                    *out_len = (int)utf8.length;
                    return 3;
                }
            }
        }

        // 1. Prefer PNG image if present (or convert TIFF screenshot to PNG)
        NSData *pngData = [pb dataForType:NSPasteboardTypePNG];
        if (!pngData || pngData.length == 0) {
            NSData *tiffData = [pb dataForType:NSPasteboardTypeTIFF];
            if (tiffData && tiffData.length > 0) {
                NSBitmapImageRep *rep = [NSBitmapImageRep imageRepWithData:tiffData];
                if (rep) {
                    pngData = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
                }
            }
        }
        if (pngData && pngData.length > 0 && pngData.length <= 16 * 1024 * 1024) {
            uint8_t *buf = (uint8_t *)malloc(pngData.length);
            if (!buf) return 0;
            memcpy(buf, pngData.bytes, pngData.length);
            *out_data = buf;
            *out_len = (int)pngData.length;
            return 2;
        }

        // 2. UTF-8 text
        NSString *str = [pb stringForType:NSPasteboardTypeString];
        if (str && str.length > 0) {
            NSData *utf8 = [str dataUsingEncoding:NSUTF8StringEncoding];
            if (utf8 && utf8.length > 0 && utf8.length <= 4 * 1024 * 1024) {
                uint8_t *buf = (uint8_t *)malloc(utf8.length);
                if (!buf) return 0;
                memcpy(buf, utf8.bytes, utf8.length);
                *out_data = buf;
                *out_len = (int)utf8.length;
                return 1;
            }
        }
        return 0;
    }
}

int wc_darwin_clipboard_write_text(const char *utf8, int len) {
    @autoreleasepool {
        NSPasteboard *pb = [NSPasteboard generalPasteboard];
        if (!pb) return -1;
        NSString *str = @"";
        if (utf8 && len > 0) {
            str = [[NSString alloc] initWithBytes:utf8 length:(NSUInteger)len encoding:NSUTF8StringEncoding];
            if (!str) return -2;
        }
        [pb clearContents];
        return [pb setString:str forType:NSPasteboardTypeString] ? 0 : -3;
    }
}

int wc_darwin_clipboard_write_png(const uint8_t *png, int len) {
    @autoreleasepool {
        if (!png || len <= 0) return -1;
        NSPasteboard *pb = [NSPasteboard generalPasteboard];
        if (!pb) return -1;
        NSData *data = [NSData dataWithBytes:png length:(NSUInteger)len];
        if (!data) return -2;
        [pb clearContents];
        return [pb setData:data forType:NSPasteboardTypePNG] ? 0 : -3;
    }
}

int wc_darwin_clipboard_write_files(const char *utf8_lines, int len) {
    @autoreleasepool {
        if (!utf8_lines || len <= 0) return -1;
        NSPasteboard *pb = [NSPasteboard generalPasteboard];
        if (!pb) return -1;
        NSString *joined = [[NSString alloc] initWithBytes:utf8_lines length:(NSUInteger)len encoding:NSUTF8StringEncoding];
        if (!joined) return -2;
        NSArray<NSString *> *lines = [joined componentsSeparatedByString:@"\n"];
        NSMutableArray<NSURL *> *urls = [NSMutableArray arrayWithCapacity:lines.count];
        for (NSString *line in lines) {
            if (line.length == 0) continue;
            NSURL *u = [NSURL fileURLWithPath:line];
            if (u) [urls addObject:u];
        }
        if (urls.count == 0) return -3;
        [pb clearContents];
        return [pb writeObjects:urls] ? 0 : -4;
    }
}
