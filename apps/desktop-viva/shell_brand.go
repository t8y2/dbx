package main

import (
	"bytes"
	"embed"
	"image"
	"image/draw"
	_ "image/png"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The pictures of the web client's public directory, drawn at twice the size they are
// shown at.
//
//go:embed brand/*.png
var brandFiles embed.FS

var brandImages = map[string]gfx.Bitmap{}

// brandBitmap is the picture of a database type, or of DBX. It is zero for a type
// without one here.
func brandBitmap(name string) gfx.Bitmap {
	if known, ok := brandImages[name]; ok {
		return known
	}
	var bitmap gfx.Bitmap
	if data, err := brandFiles.ReadFile("brand/" + name + ".png"); err == nil {
		if picture, _, err := image.Decode(bytes.NewReader(data)); err == nil {
			bitmap = toBitmap(picture)
			bitmap.ID = 0xdb0<<32 | uint64(len(brandImages)+1)
		}
	}
	brandImages[name] = bitmap
	return bitmap
}

func toBitmap(picture image.Image) gfx.Bitmap {
	size := picture.Bounds()
	pixels := image.NewRGBA(image.Rect(0, 0, size.Dx(), size.Dy()))
	draw.Draw(pixels, pixels.Rect, picture, size.Min, draw.Src)
	for i := 0; i < len(pixels.Pix); i += 4 {
		pixels.Pix[i], pixels.Pix[i+2] = pixels.Pix[i+2], pixels.Pix[i]
	}
	return gfx.Bitmap{Pix: pixels.Pix, Width: size.Dx(), Height: size.Dy(), Stride: pixels.Stride, Version: 1}
}

// brandImage shows a database type in a square of size. The pictures have a margin, so
// they are drawn larger than their place, as DatabaseIcon.vue does.
func brandImage(databaseType string, size float32) {
	bitmap := brandBitmap(databaseType)
	ui.Stack().Size(size, size).Shrink(0).Children(func() {
		if bitmap.Width == 0 {
			ui.Icon(lucide.Database).Size(size, size).Color(queryIconColor)
			return
		}
		over := size * 0.175
		ui.Image(bitmap).Absolute().Left(-over).Top(-over).Size(size+2*over, size+2*over)
	})
}
