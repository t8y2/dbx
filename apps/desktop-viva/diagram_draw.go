package main

import (
	"fmt"
	"html"
	"image"
	"image/color"
	"math"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui/diagram"
)

// sheet is what a diagram is drawn on for a file. Text is centered on y, and its x is where
// it starts, ends or has its middle.
type sheet interface {
	box(r gfx.Rect, radius float32, fill, line gfx.Color)
	shape(kind shapeKind, r gfx.Rect, fill, line gfx.Color)
	line(points []gfx.Point, width float32, tint gfx.Color, dashed bool, title string)
	text(s string, x, y float32, look sheetText)
}

// shapeKind is a shape that touches the middles of the sides of its box.
type shapeKind uint8

const (
	ovalShape shapeKind = iota
	diamondShape
)

type sheetText struct {
	size       float32
	bold       bool
	underlined bool
	mono       bool
	tint       gfx.Color
	align      textAlign
	room       float32 // the most it may take, or zero
}

type textAlign uint8

const (
	fromStart textAlign = iota
	inMiddle
	fromEnd
)

// The light colors a diagram has in files, whatever the theme: those of
// diagramSvgExport.ts in the web client.
var (
	sheetPaper, sheetHead           = gfx.RGB(0xfa, 0xfa, 0xfa), gfx.RGB(0xf4, 0xf4, 0xf5)
	sheetLine, sheetRule            = gfx.RGB(0xd4, 0xd4, 0xd8), gfx.RGB(0xf0, 0xf0, 0xf1)
	sheetInk, sheetQuiet            = gfx.RGB(0x18, 0x18, 0x1b), gfx.RGB(0x71, 0x71, 0x7a)
	sheetBlue, sheetKey, sheetWhite = gfx.RGB(0x25, 0x63, 0xeb), gfx.RGB(0xd9, 0x77, 0x06), gfx.RGB(255, 255, 255)
)

// extent is how large a picture of the diagram is.
func (d *schemaDiagram) extent() gfx.Size {
	if d.engineering {
		return d.plan.size
	}
	var size gfx.Size
	for _, node := range d.nodes {
		size.Width, size.Height = max(size.Width, node.Bounds.X+node.Bounds.Width), max(size.Height, node.Bounds.Y+node.Bounds.Height)
	}
	for i := range d.Layers {
		if r, ok := d.frame(i); ok {
			size.Width, size.Height = max(size.Width, r.X+r.Width), max(size.Height, r.Y+r.Height)
		}
	}
	return gfx.Size{Width: size.Width + diagramMargin, Height: size.Height + diagramMargin}
}

func (d *schemaDiagram) drawOn(s sheet) {
	if d.engineering {
		d.plan.drawOn(s)
		return
	}
	size := d.extent()
	s.box(gfx.Rect{Width: size.Width, Height: size.Height}, 0, sheetPaper, gfx.Color{})
	for i, layer := range d.Layers {
		if r, ok := d.frame(i); ok {
			tint := layer.tint()
			s.box(r, 8, tint.WithAlpha(0.08), tint.WithAlpha(0.55))
			s.text(layer.Name, r.X+12, r.Y+18, sheetText{size: 12, bold: true, tint: tint, room: r.Width - 24})
		}
	}
	for i, r := range d.relations {
		points := diagram.Route(d.nodes, d.edges, i)
		s.line(points, 1.6, sheetBlue.WithAlpha(0.58), d.edges[i].Dashed, fmt.Sprintf("%s.%s -> %s.%s", r.From, r.FromColumn, r.To, r.ToColumn))
	}
	for i, r := range d.relations {
		points := diagram.Route(d.nodes, d.edges, i)
		for _, end := range []struct {
			share float32
			one   bool
		}{{0.18, r.FromOne}, {0.82, r.ToOne}} {
			at := diagram.Along(points, end.share)
			s.box(gfx.Rect{X: at.X - 7, Y: at.Y - 7, Width: 14, Height: 14}, 4, sheetPaper, gfx.Color{})
			s.text(oneOrMany(end.one), at.X, at.Y, sheetText{size: 11, bold: true, tint: sheetInk, align: inMiddle})
		}
	}
	for i, node := range d.nodes {
		d.drawCard(s, &d.tables[d.shown[i]], node.Bounds)
	}
}

func (d *schemaDiagram) drawCard(s sheet, table *diagramTable, r gfx.Rect) {
	right := r.X + r.Width
	rule := func(y float32) {
		s.line([]gfx.Point{{X: r.X, Y: y}, {X: right, Y: y}}, 1, sheetRule, false, "")
	}
	s.box(r, 6, sheetWhite, gfx.Color{})
	s.box(gfx.Rect{X: r.X, Y: r.Y, Width: r.Width, Height: cardHead}, 6, sheetHead, gfx.Color{})
	s.text(table.id, r.X+36, r.Y+cardHead/2, sheetText{size: 13, bold: true, tint: sheetInk, room: r.Width - 80})
	s.text(strconv.Itoa(len(table.Columns)), right-18, r.Y+cardHead/2, sheetText{size: 10, tint: sheetQuiet, align: fromEnd})
	y := r.Y + cardHead
	if table.Comment != "" {
		s.text(table.Comment, r.X+36, y+cardComment/2, sheetText{size: 9, tint: sheetQuiet, room: r.Width - 48})
		y += cardComment
	}
	visible := d.visibleColumns(table)
	for _, c := range table.Columns[:visible] {
		rule(y)
		middle := y + cardRow/2
		switch {
		case c.Key:
			s.text("PK", r.X+14, middle, sheetText{size: 9, bold: true, tint: sheetKey})
		case table.refers(c.Name):
			s.text("FK", r.X+14, middle, sheetText{size: 9, bold: true, tint: sheetBlue})
		}
		s.text(c.Name, r.X+38, middle, sheetText{size: 11, mono: true, tint: sheetInk, room: r.Width - 170})
		s.text(c.DataType, right-12, middle, sheetText{size: 10, tint: sheetQuiet, align: fromEnd, room: 116})
		if y += cardRow; c.Comment != "" {
			s.text(c.Comment, r.X+38, y+cardComment/2, sheetText{size: 9, tint: sheetQuiet, room: r.Width - 50})
			y += cardComment
		}
	}
	if more := len(table.Columns) - visible; more > 0 {
		rule(y)
		s.text(moreFields(more), r.X+r.Width/2, y+cardRow/2, sheetText{size: 10, tint: sheetQuiet, align: inMiddle})
	}
	s.box(r, 6, gfx.Color{}, sheetLine)
}

// svgSheet writes what is drawn as SVG.
type svgSheet struct{ strings.Builder }

func (d *schemaDiagram) svg() string {
	size, s := d.extent(), new(svgSheet)
	fmt.Fprintf(s, `<svg xmlns="http://www.w3.org/2000/svg" width="%[1]s" height="%[2]s" viewBox="0 0 %[1]s %[2]s" font-family="Inter, system-ui, sans-serif">`,
		svgNumber(size.Width), svgNumber(size.Height))
	d.drawOn(s)
	s.WriteString("</svg>")
	return s.String()
}

func svgNumber(v float32) string { return strconv.FormatFloat(float64(v), 'f', -1, 32) }

func svgPaint(name string, c gfx.Color) string {
	if c.Alpha == 0 {
		return fmt.Sprintf(` %s="none"`, name)
	}
	n := rgba(c.WithAlpha(1))
	paint := fmt.Sprintf(` %s="#%02x%02x%02x"`, name, n.R, n.G, n.B)
	if c.Alpha < 1 {
		paint += fmt.Sprintf(` %s-opacity="%s"`, name, strconv.FormatFloat(float64(c.Alpha), 'f', 2, 32))
	}
	return paint
}

func (s *svgSheet) box(r gfx.Rect, radius float32, fill, line gfx.Color) {
	fmt.Fprintf(s, `<rect x="%s" y="%s" width="%s" height="%s" rx="%s"%s%s/>`,
		svgNumber(r.X), svgNumber(r.Y), svgNumber(r.Width), svgNumber(r.Height), svgNumber(radius), svgPaint("fill", fill), svgPaint("stroke", line))
}

func (s *svgSheet) shape(kind shapeKind, r gfx.Rect, fill, line gfx.Color) {
	x, y := r.X+r.Width/2, r.Y+r.Height/2
	paint := svgPaint("fill", fill) + svgPaint("stroke", line)
	if kind == ovalShape {
		fmt.Fprintf(s, `<ellipse cx="%s" cy="%s" rx="%s" ry="%s"%s/>`, svgNumber(x), svgNumber(y), svgNumber(r.Width/2), svgNumber(r.Height/2), paint)
		return
	}
	fmt.Fprintf(s, `<polygon points="%[1]s,%[3]s %[4]s,%[2]s %[1]s,%[5]s %[6]s,%[2]s"%[7]s/>`,
		svgNumber(x), svgNumber(y), svgNumber(r.Y), svgNumber(r.X+r.Width), svgNumber(r.Y+r.Height), svgNumber(r.X), paint)
}

func (s *svgSheet) line(points []gfx.Point, width float32, tint gfx.Color, dashed bool, title string) {
	s.WriteString(`<path d="`)
	for i, p := range points {
		fmt.Fprintf(s, "%c%s %s", "ML"[min(i, 1)], svgNumber(p.X), svgNumber(p.Y))
	}
	fmt.Fprintf(s, `" fill="none"%s stroke-width="%s"`, svgPaint("stroke", tint), svgNumber(width))
	if dashed {
		s.WriteString(` stroke-dasharray="5,5"`)
	}
	if title == "" {
		s.WriteString("/>")
		return
	}
	s.WriteString("><title>" + html.EscapeString(title) + "</title></path>")
}

func (s *svgSheet) text(text string, x, y float32, look sheetText) {
	fmt.Fprintf(s, `<text x="%s" y="%s" font-size="%s" dominant-baseline="middle"%s`, svgNumber(x), svgNumber(y), svgNumber(look.size), svgPaint("fill", look.tint))
	if look.bold {
		s.WriteString(` font-weight="600"`)
	}
	if look.underlined {
		s.WriteString(` text-decoration="underline"`)
	}
	if look.mono {
		s.WriteString(` font-family="Menlo, Consolas, monospace"`)
	}
	if look.align != fromStart {
		s.WriteString(` text-anchor="` + []string{"", "middle", "end"}[look.align] + `"`)
	}
	s.WriteString(">" + html.EscapeString(text) + "</text>")
}

// pictureSheet paints what is drawn, scale pixels for each unit. The text is that of the
// window, so it has the letters of every language the window shows.
type pictureSheet struct {
	picture *image.RGBA
	canvas  *gfx.Canvas
	scale   float32
	err     error
}

// The largest picture: programs refuse wider ones, and this is the most memory.
const (
	pictureSide = 16384
	pictureArea = 64 << 20
)

// picture paints the diagram at twice its size, or as large as a picture may be.
func (d *schemaDiagram) picture(canvas *gfx.Canvas) (*image.RGBA, error) {
	size := d.extent()
	scale := min(2, pictureSide/size.Width, pictureSide/size.Height, float32(math.Sqrt(float64(pictureArea/size.Width/size.Height))))
	s := &pictureSheet{canvas: canvas, scale: scale, picture: image.NewRGBA(image.Rect(0, 0, int(size.Width*scale), int(size.Height*scale)))}
	d.drawOn(s)
	return s.picture, s.err
}

func rgba(c gfx.Color) color.RGBA {
	channel := func(v float32) uint8 { return uint8(min(max(v*c.Alpha, 0), 1)*255 + 0.5) }
	return color.RGBA{R: channel(float32(c.Red)), G: channel(float32(c.Green)), B: channel(float32(c.Blue)), A: channel(1)}
}

// blend puts a premultiplied color over a pixel, as far as share covers it.
func (s *pictureSheet) blend(x, y int, c color.RGBA, share float32) {
	if !(image.Point{X: x, Y: y}).In(s.picture.Rect) || share <= 0 {
		return
	}
	cover := uint32(min(share, 1)*255 + 0.5)
	pixel := s.picture.Pix[s.picture.PixOffset(x, y):][:4]
	left := 255 - uint32(c.A)*cover/255
	for i, v := range []uint8{c.R, c.G, c.B, c.A} {
		pixel[i] = uint8(min(uint32(v)*cover/255+uint32(pixel[i])*left/255, 255))
	}
}

// box fills a rounded box, or draws its outline, by how far each pixel is from its edge.
func (s *pictureSheet) box(r gfx.Rect, radius float32, fill, line gfx.Color) {
	x0, y0, x1, y1, radius := r.X*s.scale, r.Y*s.scale, (r.X+r.Width)*s.scale, (r.Y+r.Height)*s.scale, radius*s.scale
	inner, half := rgba(fill), max(s.scale, 1)/2
	outer := rgba(line)
	for y := int(y0 - half - 1); y <= int(y1+half+1); y++ {
		for x := int(x0 - half - 1); x <= int(x1+half+1); x++ {
			px, py := float32(x)+0.5, float32(y)+0.5
			if fill.Alpha == 0 && px > x0+radius+half+1 && px < x1-radius-half-1 && py > y0+radius+half+1 && py < y1-radius-half-1 {
				x = int(x1 - radius - half - 1) // nothing of an outline is in the middle
				continue
			}
			dx, dy := max(x0+radius-px, px-x1+radius), max(y0+radius-py, py-y1+radius)
			distance := float32(math.Hypot(float64(max(dx, 0)), float64(max(dy, 0)))) + min(max(dx, dy), 0) - radius
			if fill.Alpha > 0 {
				s.blend(x, y, inner, 0.5-distance)
			}
			if line.Alpha > 0 {
				s.blend(x, y, outer, half+0.5-max(distance, -distance))
			}
		}
	}
}

// shape fills a shape and draws its outline, as box does.
func (s *pictureSheet) shape(kind shapeKind, r gfx.Rect, fill, line gfx.Color) {
	a, b := float64(r.Width*s.scale/2), float64(r.Height*s.scale/2)
	middleX, middleY := float64(r.X*s.scale)+a, float64(r.Y*s.scale)+b
	half := max(s.scale, 1) / 2
	inner, outer := rgba(fill), rgba(line)
	for y := int(middleY - b - 2); y <= int(middleY+b+2); y++ {
		for x := int(middleX - a - 2); x <= int(middleX+a+2); x++ {
			dx, dy := math.Abs(float64(x)+0.5-middleX), math.Abs(float64(y)+0.5-middleY)
			distance := (dx/a + dy/b - 1) / math.Hypot(1/a, 1/b)
			if kind == ovalShape { // close to it, and that is where it matters
				far := math.Hypot(dx/a, dy/b)
				distance = far * (far - 1) / max(math.Hypot(dx/a/a, dy/b/b), 1e-6)
			}
			s.blend(x, y, inner, 0.5-float32(distance))
			s.blend(x, y, outer, half+0.5-float32(math.Abs(distance)))
		}
	}
}

// slant draws a line in any direction: each step along its longer side covers the pixels
// across it.
func (s *pictureSheet) slant(a, b gfx.Point, width float32, paint color.RGBA) {
	ax, ay, bx, by := a.X*s.scale, a.Y*s.scale, b.X*s.scale, b.Y*s.scale
	steep := max(by-ay, ay-by) > max(bx-ax, ax-bx)
	if steep {
		ax, ay, bx, by = ay, ax, by, bx
	}
	if ax > bx {
		ax, ay, bx, by = bx, by, ax, ay
	}
	rise := (by - ay) / (bx - ax)
	half := width * s.scale / 2 * float32(math.Hypot(1, float64(rise)))
	for x := int(ax); x < int(math.Ceil(float64(bx))); x++ {
		middle := ay + rise*(float32(x)+0.5-ax)
		for y := int(math.Floor(float64(middle - half))); y <= int(middle+half); y++ {
			share := min(middle+half, float32(y+1)) - max(middle-half, float32(y))
			if steep {
				s.blend(y, x, paint, share)
			} else {
				s.blend(x, y, paint, share)
			}
		}
	}
}

// line draws a line. Only one whose parts run along the axes can be dashed.
func (s *pictureSheet) line(points []gfx.Point, width float32, tint gfx.Color, dashed bool, _ string) {
	const dash = 5
	paint := rgba(tint)
	half := width / 2
	way := float32(0)
	for i := 1; i < len(points); i++ {
		a, b := points[i-1], points[i]
		length := max(a.X-b.X, b.X-a.X, a.Y-b.Y, b.Y-a.Y)
		if length == 0 {
			continue
		}
		if a.X != b.X && a.Y != b.Y {
			s.slant(a, b, width, paint)
			continue
		}
		stepX, stepY := (b.X-a.X)/length, (b.Y-a.Y)/length
		part := func(from, to float32) {
			p, q := gfx.Point{X: a.X + stepX*from, Y: a.Y + stepY*from}, gfx.Point{X: a.X + stepX*to, Y: a.Y + stepY*to}
			// The part before has the corner already.
			skip := float32(0)
			if i > 1 && from == 0 {
				skip = half
			}
			r := gfx.Rect{X: min(p.X, q.X), Y: min(p.Y, q.Y), Width: max(p.X, q.X) - min(p.X, q.X), Height: max(p.Y, q.Y) - min(p.Y, q.Y)}
			if stepX != 0 {
				r.Y, r.Height = r.Y-half, width
				r.Width += half - skip
				if r.X += skip; stepX < 0 {
					r.X -= half
				}
			} else {
				r.X, r.Width = r.X-half, width
				r.Height += half - skip
				if r.Y += skip; stepY < 0 {
					r.Y -= half
				}
			}
			s.fill(r, paint)
		}
		if !dashed {
			part(0, length)
			continue
		}
		for at := -float32(math.Mod(float64(way), 2*dash)); at < length; at += 2 * dash {
			if end := min(at+dash, length); end > 0 {
				part(max(at, 0), end)
			}
		}
		way += length
	}
}

// fill covers each pixel as far as the box does.
func (s *pictureSheet) fill(r gfx.Rect, paint color.RGBA) {
	x0, y0, x1, y1 := r.X*s.scale, r.Y*s.scale, (r.X+r.Width)*s.scale, (r.Y+r.Height)*s.scale
	for y := int(y0); y < int(math.Ceil(float64(y1))); y++ {
		tall := min(y1, float32(y+1)) - max(y0, float32(y))
		for x := int(x0); x < int(math.Ceil(float64(x1))); x++ {
			s.blend(x, y, paint, tall*(min(x1, float32(x+1))-max(x0, float32(x))))
		}
	}
}

func (s *pictureSheet) text(text string, x, y float32, look sheetText) {
	style := gfx.TextStyle{Size: look.size, Color: look.tint, Weight: gfx.WeightRegular}
	if look.mono {
		style.Face = gridFace
	}
	if look.bold {
		style.Weight = gfx.WeightSemibold
	}
	if look.room > 0 && s.canvas.TextWidthStyle(text, style) > look.room {
		letters := []rune(text)
		for len(letters) > 0 && s.canvas.TextWidthStyle(string(letters)+"…", style) > look.room {
			letters = letters[:len(letters)-1]
		}
		text = string(letters) + "…"
	}
	width := s.canvas.TextWidthStyle(text, style)
	switch look.align {
	case inMiddle:
		x -= width / 2
	case fromEnd:
		x -= width
	}
	if look.underlined {
		s.fill(gfx.Rect{X: x, Y: y + look.size*0.55, Width: width, Height: 1}, rgba(look.tint))
	}
	height := look.size * 1.6
	if text == "" || s.err != nil {
		return
	}
	bitmap, err := s.canvas.RasterizeText(text, style, s.scale, int(math.Ceil(float64((width+2)*s.scale))), int(math.Ceil(float64(height*s.scale))))
	if err != nil {
		s.err = err
		return
	}
	left, top := int(x*s.scale+0.5), int((y-height/2)*s.scale+0.5)
	for row := range bitmap.Height {
		for column := range bitmap.Width {
			if p := bitmap.Pix[row*bitmap.Stride+column*4:][:4]; p[3] > 0 { // blue comes first
				s.blend(left+column, top+row, color.RGBA{R: p[2], G: p[1], B: p[0], A: p[3]}, 1)
			}
		}
	}
}
