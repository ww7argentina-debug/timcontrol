//go:build windows

package clipboard

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"testing"
)

func TestCF_DIBRoundtrip(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 64, 48))
	for y := 0; y < 48; y++ {
		for x := 0; x < 64; x++ {
			img.SetRGBA(x, y, color.RGBA{R: uint8(x * 4), G: uint8(y * 5), B: 180, A: 255})
		}
	}
	dib := encodeImageToCF_DIB(img)
	pngBytes, err := decodeCF_DIBToPNG(dib)
	if err != nil {
		t.Fatalf("decodeCF_DIBToPNG failed: %v", err)
	}
	decoded, err := png.Decode(bytes.NewReader(pngBytes))
	if err != nil {
		t.Fatalf("png.Decode failed: %v", err)
	}
	if decoded.Bounds().Dx() != 64 || decoded.Bounds().Dy() != 48 {
		t.Fatalf("unexpected bounds: %v", decoded.Bounds())
	}
	r, g, b, _ := decoded.At(10, 20).RGBA()
	if uint8(r>>8) != 40 || uint8(g>>8) != 100 || uint8(b>>8) != 180 {
		t.Fatalf("pixel mismatch: got (%d,%d,%d)", r>>8, g>>8, b>>8)
	}
}
