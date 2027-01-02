package main

import (
	"bytes"
	"cmp"
	"image"
	"image/color"
	"image/png"
	"math"
	"os"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui/diagram"
)

// picture paints the graph as it is arranged, twice as large as at a zoom of one, or as
// large as a picture can be.
func (v *graphView) picture(canvas *gfx.Canvas, dark bool) (*image.RGBA, error) {
	background, name, caption := gfx.RGB(255, 255, 255), gfx.RGB(32, 42, 49), gfx.RGB(82, 97, 107)
	if dark {
		background, name, caption = gfx.RGB(17, 26, 30), gfx.RGB(230, 237, 240), gfx.RGB(194, 205, 208)
	}
	const side = (graphLabelRoom - graphCircle) / 2
	var low, high gfx.Point
	for i, node := range v.nodes {
		p := v.places[node.ID]
		if i == 0 {
			low, high = p, p
		}
		low = gfx.Point{X: min(low.X, p.X), Y: min(low.Y, p.Y)}
		high = gfx.Point{X: max(high.X, p.X), Y: max(high.Y, p.Y)}
	}
	// A loop of an edge reaches above its node.
	origin := gfx.Point{X: low.X - side - graphPad, Y: low.Y - graphCircle - graphPad}
	size := gfx.Size{Width: high.X + graphCircle + side + graphPad - origin.X, Height: high.Y + graphCircle + graphLabelDrop + graphPad - origin.Y}
	scale := min(2, pictureSide/size.Width, pictureSide/size.Height, float32(math.Sqrt(float64(pictureArea/size.Width/size.Height))))
	s := &pictureSheet{canvas: canvas, scale: scale, picture: image.NewRGBA(image.Rect(0, 0, int(size.Width*scale), int(size.Height*scale)))}
	s.box(gfx.Rect{Width: size.Width, Height: size.Height}, 0, background, gfx.Color{})
	boxes := make([]diagram.Node, len(v.nodes))
	for i, node := range v.nodes {
		p := v.places[node.ID]
		boxes[i].Bounds = gfx.Rect{X: p.X - origin.X, Y: p.Y - origin.Y, Width: graphCircle, Height: graphCircle}
	}
	for i, points := range diagram.StraightRoutes(boxes, v.lines) {
		head := diagram.ArrowHead(points, 11)
		s.line(points, 2, graphEdgeInk, false, "")
		s.triangle(head, graphEdgeInk)
		if label := v.lines[i].Label; label != "" {
			s.alongLine(label, diagram.Along(points, 0.5), diagram.Slope(points), background, caption)
		}
	}
	for i, node := range v.nodes {
		r := boxes[i].Bounds
		s.shape(ovalShape, r, background, gfx.Color{})
		s.shape(ovalShape, gfx.Rect{X: r.X + 2, Y: r.Y + 2, Width: r.Width - 4, Height: r.Height - 4}, node.color(), gfx.Color{})
		s.text(node.title(), r.X+r.Width/2, r.Y+r.Height+12, sheetText{size: 11, bold: true, tint: name, align: inMiddle, room: graphLabelRoom})
	}
	return s.picture, s.err
}

// alongLine writes the name of a relationship along its line, as the diagram does: level
// on a sheet of its own, which is then laid turned on the picture.
func (s *pictureSheet) alongLine(name string, at gfx.Point, angle float32, background, tint gfx.Color) {
	half := s.canvas.TextWidthStyle(name, gfx.TextStyle{Size: 10})/2 + 2
	level := &pictureSheet{canvas: s.canvas, scale: s.scale, picture: image.NewRGBA(image.Rect(0, 0, int(2*half*s.scale), int(16*s.scale)))}
	level.box(gfx.Rect{Y: 1, Width: 2 * half, Height: 14}, 2, background, gfx.Color{})
	level.text(name, half, 8, sheetText{size: 10, tint: tint, align: inMiddle})
	s.err = cmp.Or(s.err, level.err)
	s.turned(level.picture, at, angle)
}

// turned lays a picture on the sheet with its middle at a point, turned clockwise by an
// angle. Each pixel is mixed from the four of the picture around where it comes from.
func (s *pictureSheet) turned(from *image.RGBA, at gfx.Point, angle float32) {
	sin, cos := math.Sincos(float64(angle))
	width, height := float64(from.Rect.Dx()), float64(from.Rect.Dy())
	middleX, middleY := float64(at.X*s.scale), float64(at.Y*s.scale)
	reach := math.Hypot(width, height) / 2
	for y := int(middleY - reach); y <= int(middleY+reach); y++ {
		for x := int(middleX - reach); x <= int(middleX+reach); x++ {
			dx, dy := float64(x)+0.5-middleX, float64(y)+0.5-middleY
			u, v := dx*cos+dy*sin+width/2-0.5, dy*cos-dx*sin+height/2-0.5
			left, top := int(math.Floor(u)), int(math.Floor(v))
			var mixed [4]float64
			for _, p := range [4]image.Point{{X: left, Y: top}, {X: left + 1, Y: top}, {X: left, Y: top + 1}, {X: left + 1, Y: top + 1}} {
				if !p.In(from.Rect) {
					continue
				}
				share := (1 - math.Abs(u-float64(p.X))) * (1 - math.Abs(v-float64(p.Y)))
				pixel := from.RGBAAt(p.X, p.Y)
				for i, channel := range [4]uint8{pixel.R, pixel.G, pixel.B, pixel.A} {
					mixed[i] += float64(channel) * share
				}
			}
			s.blend(x, y, color.RGBA{R: uint8(mixed[0] + 0.5), G: uint8(mixed[1] + 0.5), B: uint8(mixed[2] + 0.5), A: uint8(mixed[3] + 0.5)}, 1)
		}
	}
}

// triangle fills a triangle, which the sheet of a diagram has no use for. Each pixel is
// covered by as many of sixteen points of it as are inside.
func (s *pictureSheet) triangle(corners [3]gfx.Point, tint gfx.Color) {
	for i, p := range corners {
		corners[i] = gfx.Point{X: p.X * s.scale, Y: p.Y * s.scale}
	}
	low, high := corners[0], corners[0]
	for _, p := range corners[1:] {
		low = gfx.Point{X: min(low.X, p.X), Y: min(low.Y, p.Y)}
		high = gfx.Point{X: max(high.X, p.X), Y: max(high.Y, p.Y)}
	}
	inside := func(x, y float32) bool {
		var left, right bool
		for i, a := range corners {
			b := corners[(i+1)%3]
			side := (b.X-a.X)*(y-a.Y) - (b.Y-a.Y)*(x-a.X)
			left, right = left || side < 0, right || side > 0
		}
		return !(left && right)
	}
	ink := rgba(tint)
	for y := int(low.Y); y <= int(high.Y); y++ {
		for x := int(low.X); x <= int(high.X); x++ {
			covered := 0
			for i := range 16 {
				if inside(float32(x)+(float32(i%4)+0.5)/4, float32(y)+(float32(i/4)+0.5)/4) {
					covered++
				}
			}
			s.blend(x, y, ink, float32(covered)/16)
		}
	}
}

func writePicture(path string, picture *image.RGBA) error {
	var file bytes.Buffer
	if err := png.Encode(&file, picture); err != nil {
		return err
	}
	return os.WriteFile(path, file.Bytes(), 0o600)
}
