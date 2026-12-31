package main

import (
	"cmp"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The widths of the panel beside the objects, and what it leaves for them.
const (
	sourcePanelWidth = 320
	sourcePanelLeast = 240
	objectsLeast     = 280
)

// sourcePanel shows the source of the object the user is on beside the list of objects.
type sourcePanel struct {
	page   *objectsPage
	open   bool
	row    string // the ID of the row it shows
	width  float32
	split  ui.SplitterState
	editor sourceEditor
	types  typePanel // in place of the source when the row is a type
	isType bool
	next   *objectRow // to show once the user has given up what was changed
}

func (p *sourcePanel) init(page *objectsPage) {
	p.page, p.editor.workspace, p.types.workspace = page, page.workspace, page.workspace
}

// show opens the panel on row. Source that was changed and not saved is asked about first.
func (p *sourcePanel) show(row *objectRow) {
	if p.open && p.row == row.id {
		return
	}
	if p.open && !p.isType && p.editor.changed() {
		p.next = row
		return
	}
	p.next = nil
	p.isType = row.Kind == typeObjectKind
	if !row.Kind.hasSource() && !p.isType {
		p.open = false
		return
	}
	p.open, p.row = true, row.id
	if p.isType {
		p.types.show(p.page.request(row))
		return
	}
	p.editor.show(p.page.request(row), row.label)
}

func (p *sourcePanel) close() { p.open, p.row, p.next = false, "", nil }

// reload reads the source again unless that would lose changes.
func (p *sourcePanel) reload() {
	if p.open && p.isType {
		p.types.load()
	} else if p.open && !p.editor.changed() {
		p.editor.load()
	}
}

func (p *sourcePanel) declare() {
	if !p.open {
		return
	}
	room := p.page.area.Width
	if p.split.Dragging() {
		p.width = p.split.Span - p.split.Pos
	}
	width := max(min(cmp.Or(p.width, sourcePanelWidth), room-objectsLeast), sourcePanelLeast)
	if !p.split.Dragging() {
		p.split.Pos = room - width
	}
	handle := ui.SplitterBase(&p.split).Mins(objectsLeast, sourcePanelLeast).Label(tr("Resize panel")).
		SplitterThickness(splitterThickness).MarginRight(-splitterThickness)
	state := handle.State()
	panel := ui.Column().Width(width).Shrink(0).FillHeight().Background(paper).PadLeft(1)
	panel.DrawOver(func(d *ui.DrawContext) {
		drawDockEdge(d)
		if state.Hovered || state.Pressed {
			d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: splitterThickness, Height: d.Rect.Height}, ring)
		}
	})
	panel.Children(func() {
		if p.isType {
			p.declareTypeHeader()
			p.types.declare()
			return
		}
		p.declareHeader()
		p.editor.declare()
	})
	p.editor.confirm.declare()
	p.declareQuestion()
}

func (p *sourcePanel) declareHeader() {
	e := &p.editor
	ui.Row().FillWidth().Height(32).Shrink(0).PadX(12).Gap(4).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		icon, title := lucide.CodeXml, trf("%s Source", e.label)
		if e.object.Kind == tableKind {
			icon, title = lucide.Table, e.object.Name
		}
		ui.Icon(icon).Size(14, 14).Shrink(0).Color(mutedInk).MarginRight(4)
		ui.Text(title).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis().EllipsisTooltip(true).Basis(0).Grow(1)
		if e.editable {
			if sourceButton("Save", e.changed()).Clicked() {
				ui.After(func() { e.save(nil) })
			}
			if e.changed() && sourceButton("Cancel", true).Clicked() {
				e.setText(e.stored)
				e.refused = ""
			}
		}
		if browserButton("Copy", lucide.Copy, ink).Clicked() {
			p.page.workspace.copyText(e.text())
		}
		if enabled(browserButton("Refresh", lucide.RefreshCw, ink), !e.loading && !e.changed()).Clicked() {
			e.load()
		}
		if browserButton("Close", lucide.X, ink).MarginRight(-6).Clicked() {
			if e.changed() {
				p.next = &objectRow{} // nothing else to show
			} else {
				ui.After(p.close)
			}
		}
	})
}

func (p *sourcePanel) declareTypeHeader() {
	ui.Row().FillWidth().Height(36).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.2)).DrawOver(drawLowerEdge).Children(func() {
		ui.Text(p.types.object.Name).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis().Basis(0).Grow(1)
		if p.types.info != nil {
			ui.Row().Height(18).PadX(6).Radius(4).Border(1, hairline).Background(paper).Items(ui.Center).Children(func() {
				ui.Text(tr(typeKindNames[p.types.info.Kind])).FontSize(10).Color(mutedInk)
			})
		}
		if browserButton("Close", lucide.X, ink).MarginRight(-6).Clicked() {
			ui.After(p.close)
		}
	})
}

func sourceButton(label string, on bool) ui.Box {
	button := ui.ButtonBase(tr(label)).Height(28).Shrink(0).PadX(8).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	button.Children(func() { ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(ink) })
	return enabled(button, on)
}

// declareQuestion asks before changed source goes away.
func (p *sourcePanel) declareQuestion() {
	if p.next == nil {
		return
	}
	cancelID := dialogPart("source changes", "cancel")
	cancel, agreed := false, false
	dismissed, closed := dialog{title: tr("Unsaved changes"), icon: &lucide.TriangleAlert, width: 448, focus: cancelID}.declare(func() {
		ui.Wrap(trf("\"%s\" has unsaved changes that will be lost if closed.", p.editor.label)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
	}, func() {
		cancel = textButton(tr("Cancel"), quietButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		ui.Spacer()
		agreed = textButton(tr("Discard"), dangerButton, nil).Clicked()
	})
	switch {
	case agreed:
		next := p.next
		ui.After(func() {
			p.close()
			if next.id != "" {
				p.show(next)
			}
		})
	case cancel || dismissed || closed:
		p.next = nil
	}
}
