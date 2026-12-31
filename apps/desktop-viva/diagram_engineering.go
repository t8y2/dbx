package main

import (
	"cmp"
	"slices"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// The measures of the Engineering view: engineeringDiagram.ts.
const (
	entityWidth, entityHeight                  = 184, 58
	diamondWidth, diamondHeight                = 104, 58
	attributeHeight                            = 34
	attributeLeast, attributeMost              = 96, 156
	attributeAcross, attributeDown             = 18, 12
	attributesInRow                            = 4  // above and below an entity
	aroundEntity                               = 38 // between an entity and its attributes
	engineeringAcross, engineeringDown         = 120, 100
	engineeringMargin                          = 80
	attributeLine, relationLine        float32 = 1.2, 1.4
)

// engineeringPlan is the diagram as Chen drew it: tables are boxes with their columns
// around them, and a diamond is between the columns of a relation. It is worked out from
// where the tables are in the other view, and nothing in it is moved.
type engineeringPlan struct {
	entities, attributes, diamonds []engineeringShape
	lines                          []engineeringLine
	size                           gfx.Size
}

type engineeringShape struct {
	bounds gfx.Rect
	label  string
	hint   string
	key    bool // the column is in the primary key
}

func (s engineeringShape) center() gfx.Point {
	return gfx.Point{X: s.bounds.X + s.bounds.Width/2, Y: s.bounds.Y + s.bounds.Height/2}
}

type engineeringLine struct {
	from, to gfx.Point
	width    float32
	rows     string // of a line from a diamond: how many rows are at its other end
}

// engineeringCluster is a table with what is around it. Its places are its own.
type engineeringCluster struct {
	size       gfx.Size
	entity     gfx.Point
	attributes []engineeringShape
	loops      []gfx.Point // the diamonds of relations to itself
}

// packRows places shapes in rows of so many, each in the middle, from the corner at zero.
func packRows(shapes []engineeringShape, inRow int) gfx.Size {
	var size gfx.Size
	widthOf := func(row []engineeringShape) float32 {
		width := float32(len(row)-1) * attributeAcross
		for _, shape := range row {
			width += shape.bounds.Width
		}
		return width
	}
	for row := range slices.Chunk(shapes, inRow) {
		size.Width = max(size.Width, widthOf(row))
	}
	for row := range slices.Chunk(shapes, inRow) {
		if size.Height > 0 {
			size.Height += attributeDown
		}
		x := (size.Width - widthOf(row)) / 2
		for i := range row {
			row[i].bounds.X, row[i].bounds.Y = x, size.Height
			x += row[i].bounds.Width + attributeAcross
		}
		size.Height += attributeHeight
	}
	return size
}

func clusterOf(table *diagramTable, loops int) engineeringCluster {
	var above, right, below, left []engineeringShape
	for i, c := range table.Columns {
		width := min(max(float32(len([]rune(c.Name))*10+30), attributeLeast), attributeMost)
		side := []*[]engineeringShape{&above, &right, &below, &left}[i%4]
		*side = append(*side, engineeringShape{
			bounds: gfx.Rect{Width: width, Height: attributeHeight}, label: c.Name, key: c.Key, hint: table.id + "." + c.Name + ": " + c.DataType,
		})
	}
	aboveSize, rightSize := packRows(above, attributesInRow), packRows(right, 1)
	belowSize, leftSize := packRows(below, attributesInRow), packRows(left, 1)
	gap := func(side []engineeringShape) float32 {
		if len(side) == 0 {
			return 0
		}
		return aroundEntity
	}
	x, y := leftSize.Width+gap(left), aboveSize.Height+gap(above)
	width, height := max(entityWidth, aboveSize.Width, belowSize.Width), max(entityHeight, leftSize.Height, rightSize.Height)

	c := engineeringCluster{entity: gfx.Point{X: x + (width-entityWidth)/2, Y: y + (height-entityHeight)/2}}
	place := func(side []engineeringShape, x, y float32) {
		for _, shape := range side {
			shape.bounds.X, shape.bounds.Y = shape.bounds.X+x, shape.bounds.Y+y
			c.attributes = append(c.attributes, shape)
		}
	}
	place(above, x+(width-aboveSize.Width)/2, 0)
	place(right, x+width+gap(right), y+(height-rightSize.Height)/2)
	place(below, x+(width-belowSize.Width)/2, y+height+gap(below))
	place(left, 0, y+(height-leftSize.Height)/2)
	c.size = gfx.Size{Width: x + width + gap(right) + rightSize.Width, Height: y + height + gap(below) + belowSize.Height}
	if loops == 0 {
		return c
	}
	// Relations to itself are beside it, where neither it nor its columns hide them.
	tall := float32(loops*(diamondHeight+attributeDown) - attributeDown)
	for i := range loops {
		c.loops = append(c.loops, gfx.Point{X: c.size.Width + aroundEntity, Y: max(0, (c.size.Height-tall)/2) + float32(i*(diamondHeight+attributeDown))})
	}
	c.size.Width += aroundEntity + diamondWidth
	c.size.Height = max(c.size.Height, tall)
	return c
}

// engineeringRows are the tables from top to bottom and from left to right, as they are in
// the other view. A table that begins beside the upper half of the first of a row is in it.
func (d *schemaDiagram) engineeringRows() [][]int {
	order := make([]int, len(d.nodes))
	for i := range order {
		order[i] = i
	}
	at := func(node int) gfx.Rect { return d.nodes[node].Bounds }
	slices.SortStableFunc(order, func(a, b int) int { return cmp.Compare(at(a).Y, at(b).Y) })
	var rows [][]int
	for _, node := range order {
		if last := len(rows) - 1; last >= 0 && at(node).Y < at(rows[last][0]).Y+at(rows[last][0]).Height/2 {
			rows[last] = append(rows[last], node)
		} else {
			rows = append(rows, []int{node})
		}
	}
	for _, row := range rows {
		slices.SortStableFunc(row, func(a, b int) int { return cmp.Compare(at(a).X, at(b).X) })
	}
	return rows
}

func (d *schemaDiagram) engineer() engineeringPlan {
	loops := map[string]int{}
	for _, r := range d.relations {
		if r.From == r.To {
			loops[r.From]++
		}
	}
	plan := engineeringPlan{entities: make([]engineeringShape, len(d.nodes))}
	columns := map[[2]string]int{}     // to places in attributes
	entities := map[string]int{}       // to places in entities
	beside := map[string][]gfx.Point{} // the places for relations to itself
	top := float32(0)
	for _, row := range d.engineeringRows() {
		var clusters []engineeringCluster
		tall := float32(entityHeight)
		for _, node := range row {
			c := clusterOf(&d.tables[d.shown[node]], loops[d.nodes[node].Label])
			clusters, tall = append(clusters, c), max(tall, c.size.Height)
		}
		x := float32(0)
		for i, node := range row {
			c, id := clusters[i], d.nodes[node].Label
			y := top + (tall-c.size.Height)/2
			entities[id] = node
			plan.entities[node] = engineeringShape{label: id, bounds: gfx.Rect{X: x + c.entity.X, Y: y + c.entity.Y, Width: entityWidth, Height: entityHeight}}
			for _, shape := range c.attributes {
				shape.bounds.X, shape.bounds.Y = shape.bounds.X+x, shape.bounds.Y+y
				columns[[2]string{id, shape.label}] = len(plan.attributes)
				plan.attributes = append(plan.attributes, shape)
				plan.lines = append(plan.lines, engineeringLine{from: plan.entities[node].center(), to: shape.center(), width: attributeLine})
			}
			for _, at := range c.loops {
				beside[id] = append(beside[id], gfx.Point{X: at.X + x, Y: at.Y + y})
			}
			x += c.size.Width + engineeringAcross
		}
		top += tall + engineeringDown
	}
	end := func(id, column string) gfx.Point {
		if at, ok := columns[[2]string{id, column}]; ok {
			return plan.attributes[at].center()
		}
		return plan.entities[entities[id]].center()
	}
	for _, r := range d.relations {
		from, to := end(r.From, r.FromColumn), end(r.To, r.ToColumn)
		at := gfx.Point{X: (from.X+to.X)/2 - diamondWidth/2, Y: (from.Y+to.Y)/2 - diamondHeight/2}
		if r.From == r.To {
			at, beside[r.From] = beside[r.From][0], beside[r.From][1:]
		}
		label := r.Name
		if label == "" || len([]rune(label)) > 16 {
			label = cmp.Or(r.FromColumn, "rel")
		}
		diamond := engineeringShape{label: label, hint: r.From + " -> " + r.To, bounds: gfx.Rect{X: at.X, Y: at.Y, Width: diamondWidth, Height: diamondHeight}}
		plan.diamonds = append(plan.diamonds, diamond)
		plan.lines = append(plan.lines,
			engineeringLine{from: diamond.center(), to: from, width: relationLine, rows: oneOrMany(r.FromOne)},
			engineeringLine{from: diamond.center(), to: to, width: relationLine, rows: oneOrMany(r.ToOne)})
	}
	plan.frame()
	return plan
}

// frame moves everything so that it has a margin on all sides.
func (p *engineeringPlan) frame() {
	groups := [][]engineeringShape{p.entities, p.attributes, p.diamonds}
	var left, top, right, bottom float32
	for i, shape := range slices.Concat(groups...) {
		r := shape.bounds
		if i == 0 {
			left, top = r.X, r.Y
		}
		left, top, right, bottom = min(left, r.X), min(top, r.Y), max(right, r.X+r.Width), max(bottom, r.Y+r.Height)
	}
	dx, dy := engineeringMargin-left, engineeringMargin-top
	for _, group := range groups {
		for i := range group {
			group[i].bounds.X, group[i].bounds.Y = group[i].bounds.X+dx, group[i].bounds.Y+dy
		}
	}
	for i := range p.lines {
		line := &p.lines[i]
		line.from, line.to = gfx.Point{X: line.from.X + dx, Y: line.from.Y + dy}, gfx.Point{X: line.to.X + dx, Y: line.to.Y + dy}
	}
	p.size = gfx.Size{Width: right + dx + engineeringMargin, Height: bottom + dy + engineeringMargin}
}

// setMode shows the tables as cards, or in the Engineering view.
func (d *schemaDiagram) setMode(engineering bool) {
	if d.engineering == engineering {
		return
	}
	d.engineering = engineering
	d.arrange()
	if d.view.Fit(); d.sheet != nil {
		d.sheet.ScrollTo(0)
		d.sheet.ScrollToX(0)
	}
}

// What the shapes are painted with: the fill, the edge and the text of each.
type shapeColors struct{ fill, edge, text gfx.Color }

var entityColors, attributeColors, diamondColors shapeColors

var _ = themed(func(pick shades) {
	colors := func(fill, edge, text, darkFill, darkText gfx.Color, edgeAlpha float32) shapeColors {
		return shapeColors{pick(fill.WithAlpha(0.8), darkFill.WithAlpha(0.35)), edge.WithAlpha(edgeAlpha), pick(text, darkText)}
	}
	blue, green, red := gfx.RGB(0x17, 0x25, 0x54), gfx.RGB(0x05, 0x2e, 0x16), gfx.RGB(0x45, 0x0a, 0x0a)
	paleBlue, paleGreen, paleRed := gfx.RGB(0xdb, 0xea, 0xfe), gfx.RGB(0xdc, 0xfc, 0xe7), gfx.RGB(0xfe, 0xe2, 0xe2)
	entityColors = colors(paleBlue, gfx.RGB(0x3b, 0x82, 0xf6), blue, blue, paleBlue, 0.7)
	attributeColors = colors(paleGreen, gfx.RGB(0x16, 0xa3, 0x4a), green, green, paleGreen, 0.55)
	diamondColors = colors(paleRed, gfx.RGB(0xef, 0x44, 0x44), red, red, paleRed, 0.7)
})

// declareEngineering shows the plan. As in the web client it scrolls and does not zoom.
func (d *schemaDiagram) declareEngineering(w *workspace) {
	plan := &d.plan
	area := ui.Scroll().Sideways().Scrollbars().Basis(0).Grow(1).FillHeight()
	d.sheet = area.ScrollState()
	s := d.sheet
	// Only what is on screen is declared: a large schema has thousands of columns.
	seen := func(left, top, right, bottom float32) bool {
		return s.Viewport <= 0 || right >= s.OffsetX && left <= s.OffsetX+s.ViewportWidth && bottom >= s.Offset && top <= s.Offset+s.Viewport
	}
	area.Children(func() {
		surface := ui.Stack().Size(plan.size.Width, plan.size.Height).Shrink(0)
		surface.Draw(func(context *ui.DrawContext) {
			for _, width := range []float32{attributeLine, relationLine} {
				var ways []gfx.PathCommand
				for _, line := range plan.lines {
					a, b := line.from, line.to
					if line.width == width && seen(min(a.X, b.X), min(a.Y, b.Y), max(a.X, b.X), max(a.Y, b.Y)) {
						ways = append(ways, gfx.MoveTo(a.X, a.Y), gfx.LineTo(b.X, b.Y))
					}
				}
				context.Canvas.DrawPath(gfx.NewPath(plan.size.Width, plan.size.Height, ways...), context.Rect, gfx.PathStyle{Stroke: ink.WithAlpha(0.7), StrokeWidth: width})
			}
		})
		surface.Children(func() {
			key := 0
			each := func(shapes []engineeringShape, declare func(i int, shape engineeringShape, id gfx.ID)) {
				for i, shape := range shapes {
					r := shape.bounds
					if key++; seen(r.X, r.Y, r.X+r.Width, r.Y+r.Height) {
						ui.KeyInt(-key)
						id := ui.ID()
						ui.KeyInt(key)
						declare(i, shape, id)
					}
				}
			}
			place := func(box ui.Box, r gfx.Rect) ui.Box {
				return box.Absolute().Left(r.X).Top(r.Y).Size(r.Width, r.Height).Items(ui.Center).Justify(ui.Center)
			}
			each(plan.attributes, func(_ int, shape engineeringShape, id gfx.ID) {
				colors := attributeColors
				place(ui.Row(), shape.bounds).PadX(12).Radius(attributeHeight/2).Border(1, colors.edge).Background(colors.fill.Over(paper)).Shadow(gfx.ShadowSM).Hit(id, shape.hint).Tooltip(shape.hint).Children(func() {
					text := ui.Text(shape.label).FontSize(12).Color(colors.text).Ellipsis()
					if shape.key {
						text.Weight(gfx.WeightSemibold).DrawOver(func(context *ui.DrawContext) {
							context.Canvas.Fill(gfx.Rect{X: context.Rect.X, Y: context.Rect.Y + context.Rect.Height - 1, Width: context.Rect.Width, Height: 1}, colors.text)
						})
					}
				})
			})
			each(plan.diamonds, func(_ int, shape engineeringShape, id gfx.ID) {
				colors := diamondColors
				place(ui.Row(), shape.bounds).PadX((diamondWidth-70)/2).Hit(id, shape.hint).Tooltip(shape.hint).Draw(func(context *ui.DrawContext) {
					context.Canvas.DrawPath(diamondPath(shape.bounds), context.Rect, gfx.PathStyle{Fill: colors.fill.Over(paper), Stroke: colors.edge, StrokeWidth: 1})
				}).Children(func() {
					ui.Text(shape.label).FontSize(12).Weight(gfx.WeightMedium).Color(colors.text).Ellipsis()
				})
			})
			each(plan.entities, func(i int, shape engineeringShape, _ gfx.ID) {
				colors := entityColors
				box := place(ui.ButtonBase(shape.label), shape.bounds).PadX(12).Border(1, colors.edge).Background(colors.fill.Over(paper)).Shadow(gfx.ShadowSM)
				if slices.Contains(d.focus, d.tables[d.shown[i]].Name) {
					box.Ring(2, primaryInk.WithAlpha(0.4))
				}
				if box.Children(func() {
					ui.Text(shape.label).FontSize(14).Weight(gfx.WeightSemibold).Color(colors.text).Ellipsis()
				}).DoubleClicked() {
					ui.After(func() { d.openTable(w, shape.label) })
				}
			})
		})
	})
}

func diamondPath(r gfx.Rect) gfx.Path {
	return gfx.NewPath(r.Width, r.Height, gfx.MoveTo(r.Width/2, 0), gfx.LineTo(r.Width, r.Height/2), gfx.LineTo(r.Width/2, r.Height), gfx.LineTo(0, r.Height/2), gfx.ClosePath())
}

// drawOn draws the plan for a file, with the colors of buildEngineeringDiagramSvg.
func (p *engineeringPlan) drawOn(s sheet) {
	s.box(gfx.Rect{Width: p.size.Width, Height: p.size.Height}, 0, sheetPaper, gfx.Color{})
	for _, line := range p.lines {
		s.line([]gfx.Point{line.from, line.to}, attributeLine, gfx.RGB(0x52, 0x52, 0x5b), false, "")
	}
	for _, line := range p.lines {
		if line.rows != "" {
			const share = 0.72 // of the way from the diamond
			s.text(line.rows, line.from.X+(line.to.X-line.from.X)*share, line.from.Y+(line.to.Y-line.from.Y)*share-8,
				sheetText{size: 13, bold: true, tint: sheetInk, align: inMiddle})
		}
	}
	label := func(shape engineeringShape, look sheetText, room float32) {
		look.align, look.room = inMiddle, room
		s.text(shape.label, shape.center().X, shape.center().Y, look)
	}
	for _, shape := range p.attributes {
		s.shape(ovalShape, shape.bounds, gfx.RGB(0xdc, 0xfc, 0xe7), gfx.RGB(0x16, 0xa3, 0x4a).WithAlpha(0.65))
		label(shape, sheetText{size: 11, bold: shape.key, underlined: shape.key, tint: gfx.RGB(0x05, 0x2e, 0x16)}, shape.bounds.Width-16)
	}
	for _, shape := range p.diamonds {
		s.shape(diamondShape, shape.bounds, gfx.RGB(0xfe, 0xe2, 0xe2), gfx.RGB(0xef, 0x44, 0x44).WithAlpha(0.7))
		label(shape, sheetText{size: 11, bold: true, tint: gfx.RGB(0x45, 0x0a, 0x0a)}, 76)
	}
	for _, shape := range p.entities {
		s.box(shape.bounds, 0, gfx.RGB(0xdb, 0xea, 0xfe), gfx.RGB(0x3b, 0x82, 0xf6).WithAlpha(0.7))
		label(shape, sheetText{size: 13, bold: true, tint: gfx.RGB(0x17, 0x25, 0x54)}, entityWidth-16)
	}
}
