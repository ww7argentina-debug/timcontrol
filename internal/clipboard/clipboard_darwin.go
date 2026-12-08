//go:build darwin && cgo

package clipboard

/*
#cgo CFLAGS: -x objective-c -fobjc-arc -mmacosx-version-min=13.0
#cgo LDFLAGS: -framework AppKit -framework Foundation -mmacosx-version-min=13.0
#include "clipboard_darwin.h"
#include <stdlib.h>
*/
import "C"

import (
	"fmt"
	"unsafe"
)

func readContentPlatform() (Content, error) {
	var ptr *C.uint8_t
	var length C.int
	kind := int(C.wc_darwin_clipboard_read(&ptr, &length))
	if ptr != nil {
		defer C.free(unsafe.Pointer(ptr))
	}
	if length <= 0 || ptr == nil {
		return Content{}, nil
	}
	raw := C.GoBytes(unsafe.Pointer(ptr), length)
	switch kind {
	case 2:
		return Content{ImagePNG: raw}, nil
	case 1:
		return Content{Text: string(raw)}, nil
	default:
		return Content{}, nil
	}
}

func writeContentPlatform(c Content) error {
	if len(c.ImagePNG) > 0 {
		rc := C.wc_darwin_clipboard_write_png((*C.uint8_t)(&c.ImagePNG[0]), C.int(len(c.ImagePNG)))
		if rc != 0 {
			return fmt.Errorf("macOS NSPasteboard write PNG failed (%d)", int(rc))
		}
		return nil
	}
	if len(c.Text) == 0 {
		rc := C.wc_darwin_clipboard_write_text(nil, 0)
		if rc != 0 {
			return fmt.Errorf("macOS NSPasteboard clear failed (%d)", int(rc))
		}
		return nil
	}
	b := []byte(c.Text)
	rc := C.wc_darwin_clipboard_write_text((*C.char)(unsafe.Pointer(&b[0])), C.int(len(b)))
	if rc != 0 {
		return fmt.Errorf("macOS NSPasteboard write text failed (%d)", int(rc))
	}
	return nil
}
