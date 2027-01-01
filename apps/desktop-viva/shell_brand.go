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

// brandBitmap is a picture of brand/, or zero when there is none of the name.
func brandBitmap(name string) gfx.Bitmap {
	if known, ok := brandImages[name]; ok {
		return known
	}
	bitmap := embeddedBitmap(brandFiles, "brand/"+name+".png")
	bitmap.ID = 0xdb0<<32 | uint64(len(brandImages)+1)
	brandImages[name] = bitmap
	return bitmap
}

// embeddedBitmap is a picture of the application, or zero when there is none of the name.
func embeddedBitmap(files embed.FS, name string) gfx.Bitmap {
	if data, err := files.ReadFile(name); err == nil {
		if picture, _, err := image.Decode(bytes.NewReader(data)); err == nil {
			return toBitmap(picture)
		}
	}
	return gfx.Bitmap{}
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
	picture := logo(databaseType, true)
	if picture == nil {
		ui.Icon(lucide.Database).Size(size, size).Shrink(0).Color(queryIconColor)
		return
	}
	ui.Stack().Size(size, size).Shrink(0).Children(func() {
		over := size * 0.175
		ui.Icon(*picture).Absolute().Left(-over).Top(-over).Size(size+2*over, size+2*over)
	})
}
