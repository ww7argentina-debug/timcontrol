#ifndef WANGCONTROL_INPUT_DARWIN_H
#define WANGCONTROL_INPUT_DARWIN_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

void wc_darwin_mouse_move(double x, double y, int held_button, uint64_t mod_flags);
void wc_darwin_mouse_button(double x, double y, int button, int down, int click_state, uint64_t mod_flags);
void wc_darwin_mouse_wheel(int32_t dx_px, int32_t dy_px, uint64_t mod_flags);
void wc_darwin_key_event(uint16_t keycode, int down, uint64_t mod_flags);
void wc_darwin_type_unicode(const uint16_t *utf16, int count);
void wc_darwin_lock_screen(void);

#ifdef __cplusplus
}
#endif

#endif // WANGCONTROL_INPUT_DARWIN_H
