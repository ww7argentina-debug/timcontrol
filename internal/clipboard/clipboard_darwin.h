#ifndef WANGCONTROL_CLIPBOARD_DARWIN_H
#define WANGCONTROL_CLIPBOARD_DARWIN_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Reads clipboard file URLs, image (PNG), or UTF-8 text. Returns:
//   0 = empty, 1 = text (*out_data is UTF-8 bytes), 2 = PNG image (*out_data is PNG bytes),
//   3 = newline-separated UTF-8 file paths.
// Caller must free(*out_data).
int wc_darwin_clipboard_read(uint8_t **out_data, int *out_len);
int wc_darwin_clipboard_write_text(const char *utf8, int len);
int wc_darwin_clipboard_write_png(const uint8_t *png, int len);
int wc_darwin_clipboard_write_files(const char *utf8_lines, int len);

#ifdef __cplusplus
}
#endif

#endif // WANGCONTROL_CLIPBOARD_DARWIN_H
