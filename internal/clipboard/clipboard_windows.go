//go:build windows

package clipboard

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"image"
	_ "image/jpeg"
	"image/png"
	"os"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"

	"github.com/wangcontrol/wangcontrol/internal/capture"
	"golang.org/x/sys/windows"
)

var (
	user32   = windows.NewLazySystemDLL("user32.dll")
	kernel32 = windows.NewLazySystemDLL("kernel32.dll")

	procOpenClipboard              = user32.NewProc("OpenClipboard")
	procCloseClipboard             = user32.NewProc("CloseClipboard")
	procEmptyClipboard             = user32.NewProc("EmptyClipboard")
	procGetClipboardData           = user32.NewProc("GetClipboardData")
	procSetClipboardData           = user32.NewProc("SetClipboardData")
	procIsClipboardFormatAvailable = user32.NewProc("IsClipboardFormatAvailable")
	procRegisterClipboardFormatW   = user32.NewProc("RegisterClipboardFormatW")

	procGlobalAlloc  = kernel32.NewProc("GlobalAlloc")
	procGlobalLock   = kernel32.NewProc("GlobalLock")
	procGlobalUnlock = kernel32.NewProc("GlobalUnlock")
	procGlobalFree   = kernel32.NewProc("GlobalFree")
	procGlobalSize   = kernel32.NewProc("GlobalSize")
)

const (
	cfDIB         = 8
	cfUnicodeText = 13
	cfHDrop       = 15
	gmemMoveable  = 0x0002
	biRGB         = 0
	biBitfields   = 3
	maxImageBytes = 12 * 1024 * 1024
	maxDropBytes  = 4 * 1024 * 1024
)

var (
	pngFmtOnce        sync.Once
	cfPNG             uintptr
	dropEffectFmtOnce sync.Once
	cfDropEffect      uintptr
)

func pngClipboardFormat() uintptr {
	pngFmtOnce.Do(func() {
		p, _ := windows.UTF16PtrFromString("PNG")
		r, _, _ := procRegisterClipboardFormatW.Call(uintptr(unsafe.Pointer(p)))
		cfPNG = r
	})
	return cfPNG
}

func preferredDropEffectFormat() uintptr {
	dropEffectFmtOnce.Do(func() {
		p, _ := windows.UTF16PtrFromString("Preferred DropEffect")
		r, _, _ := procRegisterClipboardFormatW.Call(uintptr(unsafe.Pointer(p)))
		cfDropEffect = r
	})
	return cfDropEffect
}

// decodeCF_HDROP parses a Windows DROPFILES memory block into file paths.
func decodeCF_HDROP(raw []byte) []string {
	if len(raw) < 20 {
		return nil
	}
	pFiles := int(binary.LittleEndian.Uint32(raw[0:4]))
	fWide := binary.LittleEndian.Uint32(raw[16:20]) != 0
	if pFiles < 20 || pFiles >= len(raw) {
		return nil
	}
	body := raw[pFiles:]
	var paths []string
	if fWide {
		n := len(body) / 2
		u16 := make([]uint16, n)
		for i := 0; i < n; i++ {
			u16[i] = binary.LittleEndian.Uint16(body[i*2 : i*2+2])
		}
		start := 0
		for i := 0; i < len(u16); i++ {
			if u16[i] == 0 {
				if i == start {
					break // double-null terminator
				}
				p := strings.TrimSpace(string(utf16.Decode(u16[start:i])))
				if p != "" {
					paths = append(paths, p)
				}
				start = i + 1
			}
		}
	} else {
		start := 0
		for i := 0; i < len(body); i++ {
			if body[i] == 0 {
				if i == start {
					break
				}
				p := strings.TrimSpace(string(body[start:i]))
				if p != "" {
					paths = append(paths, p)
				}
				start = i + 1
			}
		}
	}
	return paths
}

// encodeCF_HDROP builds a standard UTF-16LE DROPFILES block with double-null terminator.
func encodeCF_HDROP(paths []string) []byte {
	var u16 []uint16
	for _, rawPath := range paths {
		p := strings.TrimSpace(rawPath)
		if p == "" {
			continue
		}
		u16 = append(u16, utf16.Encode([]rune(p))...)
		u16 = append(u16, 0)
	}
	if len(u16) == 0 {
		return nil
	}
	u16 = append(u16, 0) // double-null terminator
	const hdrSize = 20
	out := make([]byte, hdrSize+len(u16)*2)
	binary.LittleEndian.PutUint32(out[0:4], hdrSize) // pFiles
	binary.LittleEndian.PutUint32(out[16:20], 1)     // fWide = TRUE
	for i, ch := range u16 {
		binary.LittleEndian.PutUint16(out[hdrSize+i*2:hdrSize+i*2+2], ch)
	}
	return out
}

func openClipboardRetry() error {
	var lastErr error
	for i := 0; i < 4; i++ {
		r, _, err := procOpenClipboard.Call(0)
		if r != 0 {
			return nil
		}
		lastErr = err
		time.Sleep(20 * time.Millisecond)
	}
	return fmt.Errorf("OpenClipboard: %v", lastErr)
}

func setGlobalClipboardData(format uintptr, data []byte) error {
	if len(data) == 0 {
		return nil
	}
	hMem, _, err := procGlobalAlloc.Call(gmemMoveable, uintptr(len(data)))
	if hMem == 0 {
		return fmt.Errorf("GlobalAlloc: %v", err)
	}
	ptr, _, err := procGlobalLock.Call(hMem)
	if ptr == 0 {
		procGlobalFree.Call(hMem)
		return fmt.Errorf("GlobalLock: %v", err)
	}
	dst := unsafe.Slice((*byte)(unsafe.Pointer(ptr)), len(data))
	copy(dst, data)
	procGlobalUnlock.Call(hMem)

	res, _, err := procSetClipboardData.Call(format, hMem)
	if res == 0 {
		procGlobalFree.Call(hMem)
		return fmt.Errorf("SetClipboardData(%d): %v", format, err)
	}
	return nil
}

func readGlobalClipboardBytes(format uintptr, maxSize int) ([]byte, bool) {
	h, _, _ := procGetClipboardData.Call(format)
	if h == 0 {
		return nil, false
	}
	sz, _, _ := procGlobalSize.Call(h)
	if sz == 0 || int(sz) > maxSize {
		return nil, false
	}
	ptr, _, _ := procGlobalLock.Call(h)
	if ptr == 0 {
		return nil, false
	}
	defer procGlobalUnlock.Call(h)
	src := unsafe.Slice((*byte)(unsafe.Pointer(ptr)), int(sz))
	out := make([]byte, len(src))
	copy(out, src)
	return out, true
}

func encodeImageToCF_DIB(img image.Image) []byte {
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= 0 || h <= 0 {
		return nil
	}
	const hdrSize = 40
	pixSize := w * h * 4
	out := make([]byte, hdrSize+pixSize)

	// Standard 40-byte BITMAPINFOHEADER, 32-bit bottom-up BGRA (universally supported by all Windows apps!)
	binary.LittleEndian.PutUint32(out[0:4], hdrSize)
	binary.LittleEndian.PutUint32(out[4:8], uint32(int32(w)))
	binary.LittleEndian.PutUint32(out[8:12], uint32(int32(h))) // positive = bottom-up DIB
	binary.LittleEndian.PutUint16(out[12:14], 1)               // biPlanes
	binary.LittleEndian.PutUint16(out[14:16], 32)              // biBitCount
	binary.LittleEndian.PutUint32(out[16:20], biRGB)           // biCompression = BI_RGB
	binary.LittleEndian.PutUint32(out[20:24], uint32(pixSize)) // biSizeImage

	stride := w * 4
	for y := 0; y < h; y++ {
		srcY := b.Min.Y + y
		dstRow := hdrSize + (h-1-y)*stride
		for x := 0; x < w; x++ {
			r16, g16, b16, a16 := img.At(b.Min.X+x, srcY).RGBA()
			off := dstRow + x*4
			out[off] = byte(b16 >> 8)
			out[off+1] = byte(g16 >> 8)
			out[off+2] = byte(r16 >> 8)
			out[off+3] = byte(a16 >> 8)
		}
	}
	return out
}

func decodeCF_DIBToPNG(dib []byte) ([]byte, error) {
	if len(dib) < 40 {
		return nil, fmt.Errorf("dib too small")
	}
	hdrSize := int(binary.LittleEndian.Uint32(dib[0:4]))
	w := int(int32(binary.LittleEndian.Uint32(dib[4:8])))
	rawH := int(int32(binary.LittleEndian.Uint32(dib[8:12])))
	bitCount := int(binary.LittleEndian.Uint16(dib[14:16]))
	compression := int(binary.LittleEndian.Uint32(dib[16:20]))
	clrUsed := int(binary.LittleEndian.Uint32(dib[32:36]))

	topDown := false
	h := rawH
	if h < 0 {
		topDown = true
		h = -h
	}
	if w <= 0 || h <= 0 || w > 8192 || h > 8192 {
		return nil, fmt.Errorf("invalid dib size %dx%d", w, h)
	}
	if bitCount != 24 && bitCount != 32 {
		return nil, fmt.Errorf("unsupported dib bpp=%d", bitCount)
	}

	pixOff := hdrSize
	if compression == biBitfields && hdrSize == 40 {
		pixOff += 12
	}
	if clrUsed > 0 {
		pixOff += clrUsed * 4
	}
	rowBytes := ((w*bitCount + 31) / 32) * 4
	if pixOff+rowBytes*h > len(dib) {
		return nil, fmt.Errorf("truncated dib pixel data")
	}

	rgba := image.NewRGBA(image.Rect(0, 0, w, h))
	bpp := bitCount / 8
	for y := 0; y < h; y++ {
		srcY := h - 1 - y
		if topDown {
			srcY = y
		}
		srcRow := pixOff + srcY*rowBytes
		dstRow := y * rgba.Stride
		for x := 0; x < w; x++ {
			s := srcRow + x*bpp
			d := dstRow + x*4
			rgba.Pix[d] = dib[s+2]
			rgba.Pix[d+1] = dib[s+1]
			rgba.Pix[d+2] = dib[s]
			rgba.Pix[d+3] = 255
		}
	}

	var buf bytes.Buffer
	if err := png.Encode(&buf, rgba); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func readContentPlatform() (Content, error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	capture.SwitchToInputDesktop()

	if err := openClipboardRetry(); err != nil {
		return Content{}, err
	}
	defer procCloseClipboard.Call()

	// 0. Check file drop list (CF_HDROP) first so copying files in Explorer is never shadowed by text/icons
	if ok, _, _ := procIsClipboardFormatAvailable.Call(cfHDrop); ok != 0 {
		if raw, found := readGlobalClipboardBytes(cfHDrop, maxDropBytes); found {
			candidates := decodeCF_HDROP(raw)
			if len(candidates) > 0 {
				existing := make([]string, 0, len(candidates))
				for _, p := range candidates {
					if _, err := os.Stat(p); err == nil {
						existing = append(existing, p)
					}
				}
				if len(existing) > 0 {
					return Content{FilePaths: existing}, nil
				}
			}
		}
	}

	// 1. Check UTF-16 text first (unless empty)
	if ok, _, _ := procIsClipboardFormatAvailable.Call(cfUnicodeText); ok != 0 {
		h, _, _ := procGetClipboardData.Call(cfUnicodeText)
		if h != 0 {
			if ptr, _, _ := procGlobalLock.Call(h); ptr != 0 {
				const maxChars = 1 << 20
				u16 := unsafe.Slice((*uint16)(unsafe.Pointer(ptr)), maxChars)
				n := 0
				for n < maxChars && u16[n] != 0 {
					n++
				}
				txt := string(utf16.Decode(u16[:n]))
				procGlobalUnlock.Call(h)
				if txt != "" {
					return Content{Text: txt}, nil
				}
			}
		}
	}

	// 2. Check native PNG clipboard format (Snipping Tool / Chromium / WeChat / Snipaste)
	if fmtPNG := pngClipboardFormat(); fmtPNG != 0 {
		if ok, _, _ := procIsClipboardFormatAvailable.Call(fmtPNG); ok != 0 {
			if raw, found := readGlobalClipboardBytes(fmtPNG, maxImageBytes); found && len(raw) > 8 {
				return Content{ImagePNG: raw}, nil
			}
		}
	}

	// 3. Fallback to standard CF_DIB bitmap
	if ok, _, _ := procIsClipboardFormatAvailable.Call(cfDIB); ok != 0 {
		if dib, found := readGlobalClipboardBytes(cfDIB, 64*1024*1024); found {
			if pngBytes, err := decodeCF_DIBToPNG(dib); err == nil && len(pngBytes) <= maxImageBytes {
				return Content{ImagePNG: pngBytes}, nil
			}
		}
	}

	return Content{}, nil
}

func writeContentPlatform(c Content) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	capture.SwitchToInputDesktop()

	if len(c.FilePaths) > 0 {
		dropBytes := encodeCF_HDROP(c.FilePaths)
		if len(dropBytes) == 0 {
			return nil
		}
		if err := openClipboardRetry(); err != nil {
			return err
		}
		defer procCloseClipboard.Call()
		_, _, _ = procEmptyClipboard.Call()
		if err := setGlobalClipboardData(cfHDrop, dropBytes); err != nil {
			return err
		}
		if fmtEff := preferredDropEffectFormat(); fmtEff != 0 {
			var eff [4]byte
			binary.LittleEndian.PutUint32(eff[:], 1) // DROPEFFECT_COPY
			_ = setGlobalClipboardData(fmtEff, eff[:])
		}
		return nil
	}

	if len(c.ImagePNG) > 0 {
		img, _, err := image.Decode(bytes.NewReader(c.ImagePNG))
		if err != nil {
			return fmt.Errorf("decode clipboard image: %w", err)
		}
		dib := encodeImageToCF_DIB(img)
		if len(dib) == 0 {
			return fmt.Errorf("empty clipboard image")
		}
		if err := openClipboardRetry(); err != nil {
			return err
		}
		defer procCloseClipboard.Call()
		_, _, _ = procEmptyClipboard.Call()

		// Write BOTH universal CF_DIB and modern "PNG" format so EVERY Windows app pastes cleanly!
		if err := setGlobalClipboardData(cfDIB, dib); err != nil {
			return err
		}
		if fmtPNG := pngClipboardFormat(); fmtPNG != 0 {
			_ = setGlobalClipboardData(fmtPNG, c.ImagePNG)
		}
		return nil
	}

	if c.Text == "" {
		return nil
	}
	encoded, err := syscall.UTF16FromString(c.Text)
	if err != nil {
		return err
	}
	raw := unsafe.Slice((*byte)(unsafe.Pointer(&encoded[0])), len(encoded)*2)
	if err := openClipboardRetry(); err != nil {
		return err
	}
	defer procCloseClipboard.Call()
	_, _, _ = procEmptyClipboard.Call()
	return setGlobalClipboardData(cfUnicodeText, raw)
}
