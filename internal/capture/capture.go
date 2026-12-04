package capture

import (
	"bytes"
	"image"
	"image/color"
	"image/jpeg"
	"sync"
	"time"

	"github.com/timcontrol/timcontrol/pkg/protocol"
)

const (
	tileSize           = 64
	retinaRefineDelay  = 350 * time.Millisecond
	retinaRefineQual   = 90
)

// Capturer abstracts OS-specific screen capture (Windows Win32/Winlogon, Linux X11/SHM).
type Capturer interface {
	Displays() []protocol.DisplayInfo
	Capture(displayIdx int) (*image.RGBA, protocol.DisplayInfo, error)
	DesktopStatus() string
	Close() error
}

// Differ tracks the previous frame and produces compact dirty-rect JPEG packets,
// plus automatic OpenUU-style Retina crisp still-frame refinement after motion stops.
type Differ struct {
	mu           sync.Mutex
	prev         *image.RGBA
	prevW        int
	prevH        int
	prevIdx      int
	seq          uint32
	lastMotionAt time.Time
	needsRefine  bool
	bufPool      sync.Pool
}

func NewDiffer() *Differ {
	return &Differ{
		bufPool: sync.Pool{
			New: func() any { return bytes.NewBuffer(make([]byte, 0, 64*1024)) },
		},
	}
}

func (d *Differ) Reset() {
	d.mu.Lock()
	d.prev = nil
	d.prevW = 0
	d.prevH = 0
	d.mu.Unlock()
}

// EncodeDiff compares cur against the previous frame and builds a FramePacket.
// Returns nil if nothing changed and forceKeyframe is false.
func (d *Differ) EncodeDiff(cur *image.RGBA, displayIdx int, quality int, scale float64, forceKeyframe bool) (*protocol.FramePacket, error) {
	if cur == nil {
		return nil, nil
	}
	if quality < 25 {
		quality = 25
	}
	if quality > 95 {
		quality = 95
	}
	if scale <= 0 || scale > 1.0 {
		scale = 1.0
	}
	if scale < 0.25 {
		scale = 0.25
	}

	frame := cur
	if scale < 0.99 {
		frame = downscaleRGBA(cur, scale)
	}

	b := frame.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= 0 || h <= 0 {
		return nil, nil
	}

	d.mu.Lock()
	defer d.mu.Unlock()

	fullFrame := forceKeyframe || d.prev == nil || d.prevW != w || d.prevH != h || d.prevIdx != displayIdx
	var rects []image.Rectangle
	encodeQuality := quality

	if fullFrame {
		rects = []image.Rectangle{image.Rect(0, 0, w, h)}
		d.lastMotionAt = time.Now()
		d.needsRefine = quality < retinaRefineQual-5
	} else {
		rects = computeDirtyRects(d.prev, frame, w, h)
		if len(rects) == 0 {
			// Still-frame Retina crisp refinement: once motion stops for 350ms, send one razor-sharp frame!
			if d.needsRefine && time.Since(d.lastMotionAt) >= retinaRefineDelay {
				d.needsRefine = false
				fullFrame = true
				rects = []image.Rectangle{image.Rect(0, 0, w, h)}
				encodeQuality = retinaRefineQual
			} else {
				return nil, nil
			}
		} else {
			d.lastMotionAt = time.Now()
			d.needsRefine = quality < retinaRefineQual-5
			// If dirty area exceeds ~55% of screen, send one whole keyframe instead of many tiles.
			dirtyPixels := 0
			for _, r := range rects {
				dirtyPixels += r.Dx() * r.Dy()
			}
			if dirtyPixels*100 > w*h*55 || len(rects) > 24 {
				fullFrame = true
				rects = []image.Rectangle{image.Rect(0, 0, w, h)}
			}
		}
	}

	// Save a copy of the current frame as prev for next diff.
	if d.prev == nil || d.prevW != w || d.prevH != h {
		d.prev = image.NewRGBA(image.Rect(0, 0, w, h))
		d.prevW = w
		d.prevH = h
	}
	copy(d.prev.Pix, frame.Pix)
	d.prevIdx = displayIdx

	d.seq++
	pkt := &protocol.FramePacket{
		Seq:        d.seq,
		Width:      uint16(w),
		Height:     uint16(h),
		DisplayIdx: uint8(displayIdx),
		Rects:      make([]protocol.FrameRect, 0, len(rects)),
	}
	if fullFrame {
		pkt.Flags |= protocol.FrameFlagKeyframe
	}

	opts := &jpeg.Options{Quality: encodeQuality}
	for _, r := range rects {
		sub := frame.SubImage(r).(*image.RGBA)
		buf := d.bufPool.Get().(*bytes.Buffer)
		buf.Reset()
		if err := jpeg.Encode(buf, sub, opts); err != nil {
			d.bufPool.Put(buf)
			return nil, err
		}
		encoded := make([]byte, buf.Len())
		copy(encoded, buf.Bytes())
		d.bufPool.Put(buf)

		pkt.Rects = append(pkt.Rects, protocol.FrameRect{
			X:     uint16(r.Min.X),
			Y:     uint16(r.Min.Y),
			W:     uint16(r.Dx()),
			H:     uint16(r.Dy()),
			Codec: protocol.CodecJPEG,
			Data:  encoded,
		})
	}
	return pkt, nil
}

func computeDirtyRects(prev, cur *image.RGBA, w, h int) []image.Rectangle {
	cols := (w + tileSize - 1) / tileSize
	rows := (h + tileSize - 1) / tileSize
	dirty := make([]bool, rows*cols)
	anyDirty := false

	for ty := 0; ty < rows; ty++ {
		y0 := ty * tileSize
		y1 := y0 + tileSize
		if y1 > h {
			y1 = h
		}
		for tx := 0; tx < cols; tx++ {
			x0 := tx * tileSize
			x1 := x0 + tileSize
			if x1 > w {
				x1 = w
			}
			rowBytes := (x1 - x0) * 4
			changed := false
			// Check every row (fast SIMD bytes.Equal)
			for y := y0; y < y1; y++ {
				off := y*cur.Stride + x0*4
				if !bytes.Equal(prev.Pix[off:off+rowBytes], cur.Pix[off:off+rowBytes]) {
					changed = true
					break
				}
			}
			if changed {
				dirty[ty*cols+tx] = true
				anyDirty = true
			}
		}
	}
	if !anyDirty {
		return nil
	}

	// Step 1: merge contiguous horizontal dirty tiles into row strips
	var strips []image.Rectangle
	for ty := 0; ty < rows; ty++ {
		tx := 0
		for tx < cols {
			if !dirty[ty*cols+tx] {
				tx++
				continue
			}
			startX := tx
			for tx < cols && dirty[ty*cols+tx] {
				tx++
			}
			x0 := startX * tileSize
			x1 := tx * tileSize
			if x1 > w {
				x1 = w
			}
			y0 := ty * tileSize
			y1 := y0 + tileSize
			if y1 > h {
				y1 = h
			}
			strips = append(strips, image.Rect(x0, y0, x1, y1))
		}
	}

	// Step 2: merge vertically adjacent strips with identical X bounds
	merged := make([]image.Rectangle, 0, len(strips))
	for _, s := range strips {
		didMerge := false
		for i := len(merged) - 1; i >= 0; i-- {
			m := merged[i]
			if m.Min.X == s.Min.X && m.Max.X == s.Max.X && m.Max.Y == s.Min.Y {
				merged[i].Max.Y = s.Max.Y
				didMerge = true
				break
			}
		}
		if !didMerge {
			merged = append(merged, s)
		}
	}
	return merged
}

// DownscaleRGBA performs fast downscaling (used by both Dirty-Tile Differ and H.264 pipeline).
func DownscaleRGBA(src *image.RGBA, scale float64) *image.RGBA {
	return downscaleRGBA(src, scale)
}

// downscaleRGBA performs fast nearest/box downscaling to keep frame rate high on slow links.
func downscaleRGBA(src *image.RGBA, scale float64) *image.RGBA {
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	dw := int(float64(sw) * scale)
	dh := int(float64(sh) * scale)
	if dw < 16 {
		dw = 16
	}
	if dh < 16 {
		dh = 16
	}
	dst := image.NewRGBA(image.Rect(0, 0, dw, dh))
	xRatio := float64(sw) / float64(dw)
	yRatio := float64(sh) / float64(dh)
	for dy := 0; dy < dh; dy++ {
		sy := int(float64(dy) * yRatio)
		if sy >= sh {
			sy = sh - 1
		}
		sRow := sy * src.Stride
		dRow := dy * dst.Stride
		for dx := 0; dx < dw; dx++ {
			sx := int(float64(dx) * xRatio)
			if sx >= sw {
				sx = sw - 1
			}
			si := sRow + sx*4
			di := dRow + dx*4
			dst.Pix[di] = src.Pix[si]
			dst.Pix[di+1] = src.Pix[si+1]
			dst.Pix[di+2] = src.Pix[si+2]
			dst.Pix[di+3] = 255
		}
	}
	return dst
}

// PlaceholderFrame generates a clean dark fallback frame when a headless VM has no active display.
func PlaceholderFrame(w, h int) *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	bg := color.RGBA{R: 18, G: 22, B: 30, A: 255}
	accent := color.RGBA{R: 45, G: 55, B: 75, A: 255}
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			if (x%64 == 0) || (y%64 == 0) {
				img.SetRGBA(x, y, accent)
			} else {
				img.SetRGBA(x, y, bg)
			}
		}
	}
	return img
}
