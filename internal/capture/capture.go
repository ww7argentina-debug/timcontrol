package capture

import (
	"bytes"
	"image"
	"image/color"
	"image/jpeg"
	"runtime"
	"sync"
	"time"

	"github.com/wangcontrol/wangcontrol/pkg/protocol"
)

const (
	tileSize          = 64
	retinaRefineDelay = 450 * time.Millisecond
	retinaRefineQual  = 88
)

// Capturer abstracts OS-specific screen capture (Windows DXGI/Winlogon GDI, Linux X11/SHM).
type Capturer interface {
	Displays() []protocol.DisplayInfo
	Capture(displayIdx int) (*image.RGBA, protocol.DisplayInfo, error)
	DesktopStatus() string
	Close() error
}

// Differ tracks the previous frame and produces compact dirty-rect JPEG packets
// using multi-core parallel diffing, parallel downscaling, and parallel strip JPEG encoding.
type Differ struct {
	mu           sync.Mutex
	prev         *image.RGBA
	scaledBuf    *image.RGBA
	prevW        int
	prevH        int
	prevIdx      int
	seq          uint32
	lastMotionAt time.Time
	needsRefine  bool
	refineRect   image.Rectangle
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
	d.needsRefine = false
	d.refineRect = image.Rectangle{}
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

	d.mu.Lock()
	defer d.mu.Unlock()

	frame := cur
	if scale < 0.99 {
		frame = d.downscaleIntoPool(cur, scale)
	}

	b := frame.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= 0 || h <= 0 {
		return nil, nil
	}

	fullFrame := forceKeyframe || d.prev == nil || d.prevW != w || d.prevH != h || d.prevIdx != displayIdx
	var rects []image.Rectangle
	encodeQuality := quality

	if fullFrame {
		rects = []image.Rectangle{image.Rect(0, 0, w, h)}
		d.lastMotionAt = time.Now()
		d.needsRefine = quality < 76
		d.refineRect = image.Rect(0, 0, w, h)
	} else {
		rects = computeDirtyRectsParallel(d.prev, frame, w, h)
		if len(rects) == 0 {
			// Refine ONLY the region that recently moved (never stalls the whole 4K screen on tiny moves!)
			if d.needsRefine && !d.refineRect.Empty() && time.Since(d.lastMotionAt) >= retinaRefineDelay {
				d.needsRefine = false
				clamped := d.refineRect.Intersect(image.Rect(0, 0, w, h))
				d.refineRect = image.Rectangle{}
				if clamped.Empty() {
					return nil, nil
				}
				rects = []image.Rectangle{clamped}
				encodeQuality = retinaRefineQual
			} else {
				return nil, nil
			}
		} else {
			d.lastMotionAt = time.Now()
			if quality < 76 {
				d.needsRefine = true
				for _, r := range rects {
					if d.refineRect.Empty() {
						d.refineRect = r
					} else {
						d.refineRect = d.refineRect.Union(r)
					}
				}
			}
			// If dirty area exceeds ~55% of screen or too many fragmented tiles, merge into bounding box / full frame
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

	// Split any tall dirty rect into horizontal strips so multi-core JPEG encoding slashes latency 3-4x!
	workers := runtime.NumCPU()
	if workers > 8 {
		workers = 8
	}
	encodeTasks := splitLargeRects(rects, workers)

	d.seq++
	pkt := &protocol.FramePacket{
		Seq:        d.seq,
		Width:      uint16(w),
		Height:     uint16(h),
		DisplayIdx: uint8(displayIdx),
		Rects:      make([]protocol.FrameRect, len(encodeTasks)),
	}
	if fullFrame {
		pkt.Flags |= protocol.FrameFlagKeyframe
	}

	opts := &jpeg.Options{Quality: encodeQuality}
	if len(encodeTasks) == 1 || workers < 2 {
		for i, r := range encodeTasks {
			data, err := d.encodeOneRect(frame, r, opts)
			if err != nil {
				return nil, err
			}
			pkt.Rects[i] = protocol.FrameRect{
				X:     uint16(r.Min.X),
				Y:     uint16(r.Min.Y),
				W:     uint16(r.Dx()),
				H:     uint16(r.Dy()),
				Codec: protocol.CodecJPEG,
				Data:  data,
			}
		}
		return pkt, nil
	}

	// Encode all strips/tiles concurrently across CPU cores
	var (
		wg       sync.WaitGroup
		errMu    sync.Mutex
		firstErr error
	)
	sem := make(chan struct{}, workers)
	for i, r := range encodeTasks {
		wg.Add(1)
		sem <- struct{}{}
		go func(idx int, rect image.Rectangle) {
			defer wg.Done()
			defer func() { <-sem }()
			data, err := d.encodeOneRect(frame, rect, opts)
			if err != nil {
				errMu.Lock()
				if firstErr == nil {
					firstErr = err
				}
				errMu.Unlock()
				return
			}
			pkt.Rects[idx] = protocol.FrameRect{
				X:     uint16(rect.Min.X),
				Y:     uint16(rect.Min.Y),
				W:     uint16(rect.Dx()),
				H:     uint16(rect.Dy()),
				Codec: protocol.CodecJPEG,
				Data:  data,
			}
		}(i, r)
	}
	wg.Wait()
	if firstErr != nil {
		return nil, firstErr
	}
	return pkt, nil
}

func (d *Differ) encodeOneRect(frame *image.RGBA, r image.Rectangle, opts *jpeg.Options) ([]byte, error) {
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
	return encoded, nil
}

// splitLargeRects slices big dirty rects (e.g. full-screen scroll / keyframe) into horizontal strips
// so multiple CPU cores encode them simultaneously instead of bottlenecking on 1 core!
func splitLargeRects(rects []image.Rectangle, workers int) []image.Rectangle {
	if workers < 2 {
		return rects
	}
	out := make([]image.Rectangle, 0, len(rects)*2)
	for _, r := range rects {
		if r.Dx()*r.Dy() >= 400_000 && r.Dy() >= 256 {
			strips := workers
			if strips > 6 {
				strips = 6
			}
			if r.Dy()/strips < 64 {
				strips = r.Dy() / 64
			}
			if strips < 2 {
				out = append(out, r)
				continue
			}
			// Align strip heights to 16px JPEG MCU boundary for best compression
			sh := ((r.Dy() / strips) + 15) &^ 15
			for y := r.Min.Y; y < r.Max.Y; y += sh {
				y1 := y + sh
				if y1 > r.Max.Y {
					y1 = r.Max.Y
				}
				out = append(out, image.Rect(r.Min.X, y, r.Max.X, y1))
			}
		} else {
			out = append(out, r)
		}
	}
	return out
}

func computeDirtyRectsParallel(prev, cur *image.RGBA, w, h int) []image.Rectangle {
	cols := (w + tileSize - 1) / tileSize
	rows := (h + tileSize - 1) / tileSize
	dirty := make([]bool, rows*cols)

	workers := runtime.NumCPU()
	if workers > 8 {
		workers = 8
	}
	if workers < 2 || rows < 8 {
		anyDirty := scanDirtyRowRange(prev, cur, w, h, cols, 0, rows, dirty)
		if !anyDirty {
			return nil
		}
		return mergeDirtyTiles(dirty, rows, cols, w, h)
	}

	rowsPerWorker := (rows + workers - 1) / workers
	var wg sync.WaitGroup
	found := make([]bool, workers)
	for t := 0; t < workers; t++ {
		r0 := t * rowsPerWorker
		r1 := r0 + rowsPerWorker
		if r0 >= rows {
			break
		}
		if r1 > rows {
			r1 = rows
		}
		wg.Add(1)
		go func(idx, startR, endR int) {
			defer wg.Done()
			found[idx] = scanDirtyRowRange(prev, cur, w, h, cols, startR, endR, dirty)
		}(t, r0, r1)
	}
	wg.Wait()

	anyDirty := false
	for _, f := range found {
		if f {
			anyDirty = true
			break
		}
	}
	if !anyDirty {
		return nil
	}
	return mergeDirtyTiles(dirty, rows, cols, w, h)
}

func scanDirtyRowRange(prev, cur *image.RGBA, w, h, cols, r0, r1 int, dirty []bool) bool {
	anyDirty := false
	for ty := r0; ty < r1; ty++ {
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
	return anyDirty
}

func mergeDirtyTiles(dirty []bool, rows, cols, w, h int) []image.Rectangle {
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

func (d *Differ) downscaleIntoPool(src *image.RGBA, scale float64) *image.RGBA {
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	dw := (int(float64(sw)*scale) + 1) &^ 1
	dh := (int(float64(sh)*scale) + 1) &^ 1
	if dw < 16 {
		dw = 16
	}
	if dh < 16 {
		dh = 16
	}
	if d.scaledBuf == nil || d.scaledBuf.Bounds().Dx() != dw || d.scaledBuf.Bounds().Dy() != dh {
		d.scaledBuf = image.NewRGBA(image.Rect(0, 0, dw, dh))
	}
	downscaleRGBAParallel(src, d.scaledBuf, sw, sh, dw, dh)
	return d.scaledBuf
}

// DownscaleRGBA performs fast parallel downscaling (used by both Dirty-Tile Differ and H.264 pipeline).
func DownscaleRGBA(src *image.RGBA, scale float64) *image.RGBA {
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	dw := (int(float64(sw)*scale) + 1) &^ 1
	dh := (int(float64(sh)*scale) + 1) &^ 1
	if dw < 16 {
		dw = 16
	}
	if dh < 16 {
		dh = 16
	}
	dst := image.NewRGBA(image.Rect(0, 0, dw, dh))
	downscaleRGBAParallel(src, dst, sw, sh, dw, dh)
	return dst
}

func downscaleRGBAParallel(src, dst *image.RGBA, sw, sh, dw, dh int) {
	// Precompute X lookup table once per call (eliminates inner-loop float math!)
	xMap := make([]int, dw)
	for dx := 0; dx < dw; dx++ {
		sx := (dx * sw) / dw
		if sx >= sw {
			sx = sw - 1
		}
		xMap[dx] = sx * 4
	}

	workers := runtime.NumCPU()
	if workers > 8 {
		workers = 8
	}
	if workers < 2 || dh < 128 {
		downscaleRange(src, dst, sh, dw, dh, 0, dh, xMap)
		return
	}
	rowsPerWorker := (dh + workers - 1) / workers
	var wg sync.WaitGroup
	for t := 0; t < workers; t++ {
		y0 := t * rowsPerWorker
		y1 := y0 + rowsPerWorker
		if y0 >= dh {
			break
		}
		if y1 > dh {
			y1 = dh
		}
		wg.Add(1)
		go func(startY, endY int) {
			defer wg.Done()
			downscaleRange(src, dst, sh, dw, dh, startY, endY, xMap)
		}(y0, y1)
	}
	wg.Wait()
}

func downscaleRange(src, dst *image.RGBA, sh, dw, dh, y0, y1 int, xMap []int) {
	sPix := src.Pix
	dPix := dst.Pix
	sStride := src.Stride
	dStride := dst.Stride
	for dy := y0; dy < y1; dy++ {
		sy := (dy * sh) / dh
		if sy >= sh {
			sy = sh - 1
		}
		sRow := sy * sStride
		dRow := dy * dStride
		for dx := 0; dx < dw; dx++ {
			si := sRow + xMap[dx]
			di := dRow + dx*4
			dPix[di] = sPix[si]
			dPix[di+1] = sPix[si+1]
			dPix[di+2] = sPix[si+2]
			dPix[di+3] = 255
		}
	}
}

// PlaceholderFrame generates a clean dark fallback frame when a headless VM has no active display.
func PlaceholderFrame(w, h int) *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	bg := color.RGBA{R: 18, G: 24, B: 36, A: 255}
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetRGBA(x, y, bg)
		}
	}
	return img
}
