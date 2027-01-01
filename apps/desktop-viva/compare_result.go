package main

import (
	"cmp"
	"fmt"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/codeeditor"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

var operationIcons = map[compareOperation]nodeIcon{
	modifyObject: {&lucide.ArrowRightLeft, sourceTint}, createObject: {&lucide.CirclePlus, targetTint},
	deleteObject: {&lucide.CircleX, failedInk}, keepObject: {&lucide.CircleMinus, gfx.RGB(140, 140, 140)},
}

var operationTitles = map[compareOperation]string{
	modifyObject: "Objects to modify", createObject: "Objects to create", deleteObject: "Objects to delete", keepObject: "No operation",
}

var comparedIcons = map[comparedKind]nodeIcon{
	comparedTable: {&lucide.Table, amber500}, comparedView: {&lucide.Eye, gfx.RGB(0, 184, 219)}, comparedFunction: {&lucide.SquareFunction, gfx.RGB(173, 70, 255)},
	comparedSequence: {&lucide.ListOrdered, gfx.RGB(255, 105, 0)}, comparedRule: {&lucide.ScrollText, gfx.RGB(246, 51, 154)}, comparedOwner: {&lucide.UserCog, gfx.RGB(97, 95, 255)},
	comparedColumn: {&lucide.Columns3, gfx.RGB(0, 166, 244)}, comparedIndex: {&lucide.ListTree, gfx.RGB(0, 187, 167)}, comparedForeignKey: {&lucide.Link2, gfx.RGB(124, 207, 0)},
	comparedTrigger: {&lucide.Zap, rose}, comparedOption: {&lucide.SlidersHorizontal, gfx.RGB(140, 140, 140)},
}

func (r *schemaRun) declare() {
	switch {
	case r.review:
		r.declareEndpoints()
		r.declareReview()
	case r.found:
		r.declareEndpoints()
		r.declareResult()
	default:
		r.declareProgress()
	}
}

// declareEndpoints keeps in sight which two databases this is about.
func (r *schemaRun) declareEndpoints() {
	ui.Row().FillWidth().Shrink(0).PadX(12).PadBottom(6).Gap(8).DrawOver(drawLowerEdge).Children(func() {
		side := func(label string, at target) {
			ui.Row().MinWidth(0).Gap(4).Children(func() {
				smallText(tr(label) + ":")
				ui.Text(r.workspace.endpointName(at)).FontSize(12).LineHeight(16).Color(ink).Ellipsis().EllipsisTooltip(true)
			})
		}
		side("Source object", r.source)
		smallText("→")
		side("Target object", r.target)
	})
}

func (r *schemaRun) declareProgress() {
	now, next := r.phaseText()
	if r.task == nil {
		now, next = tr("Waiting for the comparison before this one..."), ""
	}
	ui.Column().FillWidth().Basis(0).Grow(1).Center().Children(func() {
		ui.Column().Width(400).Gap(12).Children(func() {
			ui.Row().FillWidth().Gap(8).Center().Children(func() {
				ui.Spinner().Size(20, 20)
				ui.Text(now).FontSize(14).Color(mutedInk)
			})
			share := float32(-1)
			if r.total > 0 {
				share = float32(r.current) / float32(r.total)
				ui.Row().FillWidth().Children(func() {
					smallText(fmt.Sprintf("%d / %d", r.current, r.total))
					ui.Spacer()
					smallText(fmt.Sprintf("%d%%", int(share*100+0.5)))
				})
			}
			progressBar(share, primaryInk, 8)
			for _, line := range []string{r.object, next} {
				if line == next && next != "" {
					line = tr("Next") + ": " + next
				}
				if line != "" {
					ui.Row().FillWidth().Center().Children(func() { smallText(line).Ellipsis() })
				}
			}
		})
	})
}

func (r *schemaRun) declareResult() {
	if r.options.Tables && r.options.Functions {
		ui.Row().Self(ui.Start).Height(32).Shrink(0).Pad(3).Radius(8).Background(muted).Children(func() {
			tab := func(label string, routines bool) {
				differences := 0
				for _, object := range r.of(routines) {
					if object.Operation != keepObject {
						differences++
					}
				}
				label = fmt.Sprintf("%s (%d)", label, differences)
				button := ui.ButtonBase(label).FillHeight().PadX(8).Radius(6).Center().Focus(focusLook())
				tint := mutedInk
				if r.routines == routines {
					button.Background(paper)
					tint = ink
				}
				button.Children(func() { ui.Text(label).FontSize(12).Weight(gfx.WeightMedium).Color(tint) })
				if button.Clicked() && r.routines != routines {
					ui.After(func() {
						r.workspace.schemaCompare.unlessEdited(func() {
							r.routines = routines
							r.replan()
						})
					})
				}
			}
			tab(tr("Tables"), false)
			tab(tr("Routines"), true)
		})
	}
	page := r.page()
	objects := r.of(r.routines)
	if len(objects) == 0 {
		ui.Row().FillWidth().Shrink(0).Pad(12).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Center().Children(func() {
			smallText(tr("No differences found"))
		})
	}
	if r.routines && !r.deploysRoutines {
		smallText(tr("Routine sync/deploy is not available yet. Compare definitions here and copy DDL to apply manually."))
	}
	ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
		ui.Column().FillWidth().Height(r.split.Pos).Shrink(0).Gap(4).Children(func() {
			if len(objects) > 0 {
				r.declareSearch(page, objects)
				r.declareObjects(page, objects)
			}
		})
		ui.SplitterBase(&r.split).Mins(100, 100).Label(tr("Resize the definitions")).SplitterThickness(8).Draw(drawCompareSplitter)
		ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Radius(6).Border(1, hairline).Clip().Children(func() { r.declarePanel(page) })
	})
}

func drawCompareSplitter(d *ui.DrawContext) {
	r, tint := d.Rect, hairline
	if d.State.Hovered || d.State.Pressed || d.State.Focused {
		tint = primaryInk
	}
	d.Canvas.Rounded(gfx.Rect{X: r.X + r.Width/2 - 20, Y: r.Y + 2.5, Width: 40, Height: 3}, 1.5, tint)
}

// matches are the objects a search finds, in the order they are shown.
func (r *schemaRun) matches(page *differencePage, objects []*comparedObject) []*comparedObject {
	sought := strings.ToLower(strings.TrimSpace(page.search))
	if sought == "" {
		return nil
	}
	var found []*comparedObject
	for _, operation := range compareOperations {
		for _, object := range withOperation(objects, operation) {
			names := strings.ToLower(object.Name + "\n" + object.Source + "\n" + object.Target + "\n" + object.Search)
			if strings.Contains(names, sought) {
				found = append(found, object)
			}
		}
	}
	return found
}

var compareOperations = []compareOperation{modifyObject, createObject, deleteObject, keepObject}

var comparedKinds = []comparedKind{comparedTable, comparedView, comparedFunction, comparedSequence, comparedRule, comparedOwner}

// withOperation are the objects with an operation, by their kinds.
func withOperation(objects []*comparedObject, operation compareOperation) []*comparedObject {
	var group []*comparedObject
	for _, object := range objects {
		if object.Operation == operation {
			group = append(group, object)
		}
	}
	slices.SortStableFunc(group, func(a, b *comparedObject) int {
		return cmp.Compare(slices.Index(comparedKinds, a.Kind), slices.Index(comparedKinds, b.Kind))
	})
	return group
}

func (r *schemaRun) declareSearch(page *differencePage, objects []*comparedObject) {
	found := r.matches(page, objects)
	if page.search != page.sought {
		page.sought, page.match, page.reveal = page.search, 0, len(found) > 0
	}
	page.match = max(min(page.match, len(found)-1), 0)
	move := func(by int) {
		if len(found) > 0 {
			page.match, page.reveal = (page.match+by+len(found))%len(found), true
		}
	}
	ui.Row().FillWidth().Height(32).Shrink(0).PadX(4).Gap(4).Items(ui.Center).Children(func() {
		hint := tr("Find object names, column names or comments")
		field := ui.TextField(&page.search, hint, hint).FontSize(12).Basis(0).Grow(1).MinWidth(0).Height(28)
		if field.Submitted() {
			move(1)
		}
		if strings.TrimSpace(page.search) == "" {
			return
		}
		at := 0
		if len(found) > 0 {
			at = page.match + 1
		}
		smallText(fmt.Sprintf("%d / %d", at, len(found)))
		if enabled(headButton(tr("Previous match"), lucide.ChevronUp), len(found) > 0).Clicked() {
			move(-1)
		}
		if enabled(headButton(tr("Next match"), lucide.ChevronDown), len(found) > 0).Clicked() {
			move(1)
		}
	})
	if page.reveal && len(found) > 0 {
		page.folded[found[page.match].Operation] = false
	}
}

func (r *schemaRun) declareObjects(page *differencePage, objects []*comparedObject) {
	ui.Row().FillWidth().Height(26).Shrink(0).PadX(8).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		for i, title := range []string{"Source object", "Operation", "Target object"} {
			ui.KeyInt(i)
			cell := ui.Row().Center()
			if i == 1 {
				cell.Width(60)
			} else {
				cell.Basis(0).Grow(1)
			}
			cell.Children(func() { ui.Text(tr(title)).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk) })
		}
	})
	var match *comparedObject
	if found := r.matches(page, objects); len(found) > 0 {
		match = found[page.match]
	}
	lines := page.lines(objects)
	if page.reveal {
		page.reveal = false
		page.list.ScrollTo(slices.IndexFunc(lines, func(line resultLine) bool { return line.object == match }), ui.ListCenter)
	}
	ui.List(&page.list, len(lines), func(listed ui.ListRow) {
		if line := lines[listed.Index]; line.object == nil {
			r.declareOperation(page, listed.Element, line.operation, withOperation(objects, line.operation))
		} else {
			r.declareObject(page, listed.Element, line.object, line.object == match)
		}
	}).Label(tr("Differences")).FillWidth().Basis(0).Grow(1).MinHeight(0)
	if i := page.list.Selected(); page.list.Changed() && i >= 0 && i < len(lines) {
		if object := lines[i].object; object != nil && object != page.focused {
			ui.After(func() { r.focus(object) })
		}
	}
}

// resultLine is a line of the list: the heading of an operation, or an object.
type resultLine struct {
	operation compareOperation
	object    *comparedObject
}

func (p *differencePage) lines(objects []*comparedObject) []resultLine {
	var lines []resultLine
	for _, operation := range compareOperations {
		group := withOperation(objects, operation)
		lines = append(lines, resultLine{operation: operation})
		if p.folded[operation] {
			continue
		}
		for _, object := range group {
			lines = append(lines, resultLine{operation, object})
			if !p.opened[object.ID] {
				continue
			}
			for _, part := range object.parts {
				lines = append(lines, resultLine{operation, part})
			}
		}
	}
	return lines
}

// tickState is how many of the objects are selected.
func tickState(objects []*comparedObject) (selected, total int) {
	for _, object := range objects {
		for _, one := range object.targets() {
			total++
			if one.Selected && one.Operation != keepObject {
				selected++
			}
		}
	}
	return selected, total
}

// tickMark is a box for several objects at once, which can be ticked in part.
func tickMark(label string, selected, total int, usable bool) bool {
	mark := ui.ButtonBase(label).Size(16, 16).Shrink(0).Center().Focus(focusLook()).Disabled(!usable)
	mark.Children(func() {
		box := ui.Row().Size(14, 14).Radius(2.5).Border(1, nativeLine).Background(nativePaper).Center()
		if selected > 0 {
			box.Border(1, primaryInk).Background(primaryInk)
		}
		box.Children(func() {
			switch {
			case selected == 0:
			case selected == total:
				ui.Icon(lucide.Check).Size(12, 12).Color(onPrimary)
			default:
				ui.Slot().Size(8, 2).Radius(1).Background(onPrimary)
			}
		})
	})
	return mark.Clicked()
}

func (r *schemaRun) declareOperation(page *differencePage, row ui.Box, operation compareOperation, group []*comparedObject) {
	look, title := operationIcons[operation], tr(operationTitles[operation])
	selected, total := tickState(group)
	row.FillWidth().Height(36).PadX(12).Gap(8).Items(ui.Center).Background(look.color.WithAlpha(0.1)).DrawOver(drawLowerEdge)
	row.Children(func() {
		mark, label := lucide.ChevronDown, trf("Collapse %s", title)
		if page.folded[operation] {
			mark, label = lucide.ChevronRight, trf("Expand %s", title)
		}
		fold := ui.ButtonBase(label).Size(16, 16).Shrink(0).Center().Focus(focusLook())
		fold.Children(func() { ui.Icon(mark).Size(16, 16).Color(ink) })
		if tickMark(trf("Select %s", title), selected, total, total > 0 && operation != keepObject && r.deploysPage()) {
			ui.After(func() { r.toggle(group, selected < total) })
		}
		ui.Icon(*look.icon).Size(16, 16).Color(look.color)
		name := ui.ButtonBase(title).Basis(0).Grow(1).FillHeight().Gap(8).Items(ui.Center).Justify(ui.Start).Focus(focusLook())
		name.Children(func() {
			ui.Text(title).FontSize(14).Weight(gfx.WeightMedium).Color(look.color)
			smallText("(" + trf("%d selected of %d", selected, total) + ")")
		})
		if fold.Clicked() || name.Clicked() {
			page.folded[operation] = !page.folded[operation]
		}
	})
}

func (r *schemaRun) declareObject(page *differencePage, row ui.Box, object *comparedObject, match bool) {
	inset := float32(24)
	if object.Parent != nil {
		inset = 64
	}
	row.FillWidth().Height(26).PadX(12).Gap(8).Items(ui.Center).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.6)))
	if page.focused == object {
		row.Background(primaryInk.WithAlpha(0.1))
	}
	if match {
		row.DrawOver(func(d *ui.DrawContext) { d.Canvas.Border(d.Rect, 2, primaryInk, gfx.Color{}) })
	}
	tick := func() {
		selected, total := tickState([]*comparedObject{object})
		usable := object.Operation != keepObject && r.deploysPage()
		if tickMark(trf("Select %s", object.label(object.Name)), selected, total, usable) {
			ui.After(func() { r.toggle([]*comparedObject{object}, selected < total) })
		}
	}
	opener := func() {
		if len(object.parts) == 0 {
			if object.Parent == nil {
				ui.Slot().Width(14).Shrink(0)
			}
			return
		}
		mark, label := lucide.ChevronRight, trf("Expand %s", object.Name)
		if page.opened[object.ID] {
			mark, label = lucide.ChevronDown, trf("Collapse %s", object.Name)
		}
		open := ui.ButtonBase(label).Size(14, 14).Shrink(0).Center().Focus(focusLook())
		open.Children(func() { ui.Icon(mark).Size(14, 14).Color(ink) })
		if open.Clicked() {
			page.opened[object.ID] = !page.opened[object.ID]
		}
	}
	name := func(text string, tint gfx.Color, gone bool) {
		look := comparedIcons[object.Kind]
		ui.Icon(*look.icon).Size(14, 14).Shrink(0).Color(look.color)
		label := ui.Text(text).FontSize(12).Color(tint).Ellipsis()
		if gone {
			label.Strike()
		}
		if len(object.parts) > 0 {
			selected, total := tickState([]*comparedObject{object})
			ui.Textf("%d/%d", selected, total).FontSize(10).Shrink(0).Color(mutedInk)
		}
	}
	side := func(content func()) {
		ui.Row().Basis(0).Grow(1).MinWidth(0).PadLeft(inset).Gap(8).Items(ui.Center).Children(content)
	}
	row.Children(func() {
		side(func() {
			if object.Operation == deleteObject {
				return
			}
			opener()
			tick()
			tint := ink
			if object.Operation == createObject && object.Parent == nil {
				tint = targetTint
			}
			name(object.sourceLabel(), tint, false)
		})
		ui.Row().Width(60).Shrink(0).Center().Children(func() {
			look := operationIcons[object.Operation]
			ui.Icon(*look.icon).Size(14, 14).Color(look.color)
		})
		side(func() {
			switch object.Operation {
			case createObject:
			case deleteObject:
				opener()
				tick()
				name(object.targetLabel(), failedInk, true)
			default:
				name(object.targetLabel(), ink, false)
			}
		})
	})
}

// panelTab is one of the tabs over the definitions.
func (r *schemaRun) panelTab(panel comparePanel, label string, icon *gfx.Icon, dot gfx.Color, count int) {
	button := ui.ButtonBase(label).Height(32).Shrink(0).PadX(12).Gap(4).Items(ui.Center).Focus(focusLook())
	if r.panel == panel {
		button.Background(primaryInk.WithAlpha(0.1)).DrawOver(func(d *ui.DrawContext) {
			d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y + d.Rect.Height - 2, Width: d.Rect.Width, Height: 2}, primaryInk)
		})
	} else {
		button.Hover(ui.Look{}.Background(muted))
	}
	button.Children(func() {
		if icon != nil {
			ui.Icon(*icon).Size(14, 14).Color(ink)
		} else {
			ui.Slot().Size(8, 8).Radius(4).Background(dot)
		}
		ui.Text(label).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
		if count > 0 {
			ui.Row().Height(16).PadX(6).Radius(8).Background(dot).Items(ui.Center).Children(func() {
				ui.Textf("%d", count).FontSize(10).Bold().Color(gfx.RGB(255, 255, 255))
			})
		}
	})
	if button.Clicked() {
		r.panel = panel
		if panel == rollbackPanel {
			r.compareScripts()
		}
	}
}

// compareScripts puts the script and the one that takes it back beside each other.
func (r *schemaRun) compareScripts() {
	page := &r.pages[0]
	if r.routines {
		page = &r.pages[1]
	}
	r.compareTexts(page, r.plan.SQL, r.plan.Rollback)
}

func (r *schemaRun) declarePanel(page *differencePage) {
	if r.plan.Rollback != "" {
		ui.Row().FillWidth().Height(32).Shrink(0).PadX(12).Gap(4).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.2)).DrawOver(drawLowerEdge).Children(func() {
			ui.Text(tr("Deploy") + ":").FontSize(11).Color(mutedInk).MarginRight(8)
			r.declareDirection(tr("Forward SQL"), tr("Rollback SQL"))
		})
	}
	r.declareIncomplete()
	if r.panel == warningsPanel && len(r.warnings()) == 0 || r.panel == rollbackPanel && r.plan.Rollback == "" {
		r.panel = definitionsPanel
	}
	ui.Row().FillWidth().Height(33).Shrink(0).DrawOver(drawLowerEdge).Children(func() {
		before := r.panel
		r.panelTab(definitionsPanel, tr("DDL compare"), &lucide.FileCode, gfx.Color{}, 0)
		r.panelTab(scriptPanel, tr("Deploy script"), &lucide.ScrollText, gfx.Color{}, 0)
		r.panelTab(allScriptsPanel, tr("All deploy scripts"), &lucide.ScrollText, gfx.Color{}, 0)
		if r.plan.Rollback != "" {
			r.panelTab(rollbackPanel, tr("Rollback Comparison"), &lucide.FileCode, gfx.Color{}, 0)
		}
		if warnings := r.warnings(); len(warnings) > 0 {
			r.panelTab(warningsPanel, tr("Compatibility Warnings"), nil, amber500, len(warnings))
		}
		if len(r.dependencies) > 0 && !r.routines {
			r.panelTab(dependenciesPanel, tr("Dependency graph"), nil, sourceTint, 0)
		}
		if before == rollbackPanel && r.panel != before && page.focused != nil {
			r.showDefinitions(page)
		}
		ui.Spacer()
		if r.panel == definitionsPanel {
			ui.Row().FillHeight().PadRight(12).Gap(6).Items(ui.Center).Children(func() {
				plain := settingSwitch(tr("Ignore schema name differences"), &r.plain, 24, 14)
				smallText(tr("Ignore schema name differences"))
				if plain.Changed() && page.focused != nil {
					r.showDefinitions(page)
				}
			})
		}
	})
	switch r.panel {
	case definitionsPanel:
		r.declareDefinitions(page)
	case scriptPanel:
		sql := page.plan.SQL
		if r.rollback {
			sql = page.plan.Rollback
		}
		r.declareScript(tr("SQL script for the selected object"), sql, tr("No deploy script"), func() {
			if page.focused != nil {
				codeeditor.View(tr("Deploy script"), page.script.view).Fill()
			}
		}, nil)
	case allScriptsPanel:
		r.declareScript(tr("SQL script for all selected objects"), r.sql(), tr("No deploy script for selected objects"), func() {
			ui.Column().Fill().Children(r.editor.declareScript)
		}, func() {
			if enabled(workButton(tr("Execute all"), quietButton, &lucide.Play).Height(24), r.deployable()).Clicked() {
				ui.After(func() { r.confirming = true })
			}
		})
	case rollbackPanel:
		r.declareDiff(page, tr("Forward SQL"), tr("Rollback SQL"), nil)
	case warningsPanel:
		r.declareWarnings()
	case dependenciesPanel:
		r.declareDependencies()
	}
}

type versionWarning struct{ risk, title, types, message string }

func (r *schemaRun) warnings() []versionWarning {
	if r.rollback {
		return nil
	}
	var warnings []versionWarning
	for _, w := range r.plan.Warnings {
		title := w.Table
		if w.Column != "" {
			title += "." + w.Column
		}
		warnings = append(warnings, versionWarning{w.Risk, title, w.From + " → " + w.To, w.Message})
	}
	return warnings
}

// declareDirection chooses between the script and the one that takes it back.
func (r *schemaRun) declareDirection(forward, back string) {
	button := func(label string, rollback bool, fill, text gfx.Color) {
		box := ui.ButtonBase(tr(label)).Height(24).PadX(8).Radius(4).Items(ui.Center).Focus(focusLook()).Disabled(r.deploying)
		if r.rollback == rollback {
			box.Background(fill)
		} else {
			box.Hover(ui.Look{}.Background(accent))
			text = ink
		}
		box.Children(func() { ui.Text(tr(label)).FontSize(12).Color(text) })
		if box.Clicked() && r.rollback != rollback {
			ui.After(func() { r.turn(rollback) })
		}
	}
	button(forward, false, primaryInk, onPrimary)
	button(back, true, danger, gfx.RGB(255, 255, 255))
}

// declareIncomplete tells why a script must not run.
func (r *schemaRun) declareIncomplete() {
	var lines []string
	if r.plan.RollbackIncomplete && (r.rollback || !r.review) {
		lines = append(lines, tr("Rollback is incomplete — missing trigger/table DDL. Fix missing objects before executing."))
		for _, m := range r.plan.Missing {
			at := ""
			if m.Table != "" {
				at = " @ " + m.Table
			}
			lines = append(lines, fmt.Sprintf("• %s %s%s — %s", m.Kind, m.Name, at, m.Reason))
		}
	}
	for _, issue := range r.plan.Issues {
		if (issue.Direction == "rollback") == r.rollback {
			at := ""
			if issue.Table != "" {
				at = issue.Table + " / "
			}
			lines = append(lines, "• "+at+issue.Name+": "+issue.Reason)
		}
	}
	if len(lines) > 0 {
		ui.Column().FillWidth().Shrink(0).PadX(12).PadY(6).MaxHeight(96).Children(func() {
			ui.Scroll().FillWidth().Children(func() { alertBox(lines...) })
		})
	}
}

func (r *schemaRun) declareDefinitions(page *differencePage) {
	what := tr("Select an object to view DDL comparison")
	if r.routines {
		what = tr("Select a routine to compare definitions")
	}
	switch {
	case page.focused == nil:
		centered(what)
	case page.trouble != "":
		ui.Column().Fill().Pad(12).Children(func() { failureLine(page.trouble, &r.failure) })
	case page.definitions == (comparedDefinitions{}) && page.reading:
		centered(tr("Loading..."))
	case page.definitions == (comparedDefinitions{}):
		centered(tr("No DDL available"))
	default:
		named := func(label, schema string) string {
			if schema == "" {
				return label
			}
			return fmt.Sprintf("%s (%s)", label, schema)
		}
		r.declareDiff(page, named(tr("Source DDL"), r.source.Schema), named(tr("Target DDL"), r.target.Schema), []string{page.definitions.Source, page.definitions.Target})
	}
}

// declareDiff shows two texts beside each other. copies are what the buttons over them
// copy, when they have some.
func (r *schemaRun) declareDiff(page *differencePage, left, right string, copies []string) {
	ui.Row().FillWidth().Height(28).Shrink(0).DrawOver(drawLowerEdge).Children(func() {
		for i, title := range []string{left, right} {
			ui.KeyInt(i)
			ui.Row().Basis(0).Grow(1).MinWidth(0).FillHeight().PadX(12).Items(ui.Center).Children(func() {
				ui.Text(tr(title)).FontSize(12).Mono().Weight(gfx.WeightMedium).Color(ink).Ellipsis()
				ui.Spacer()
				if copies != nil && copies[i] != "" && workButton(tr("Copy"), quietButton, &lucide.Copy).Height(22).Clicked() {
					r.workspace.copyAs(copies[i], tr("Copied to clipboard"))
				}
			})
		}
	})
	snapshot := &page.diff.Snapshot
	snapshot.AddedColor, snapshot.RemovedColor, snapshot.ChangedColor = danger, success, amber500
	codeeditor.DiffView(tr("Definitions"), &page.diff).FillWidth().Basis(0).Grow(1).MinHeight(0)
}

func (r *schemaRun) declareScript(about, sql, none string, show func(), action func()) {
	ui.Row().FillWidth().Height(36).Shrink(0).PadX(12).Gap(4).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		smallText(about)
		ui.Spacer()
		if enabled(workButton(tr("Copy"), quietButton, &lucide.Copy).Height(24), sql != "").Clicked() {
			r.workspace.copyAs(sql, tr("Copied to clipboard"))
		}
		if action != nil {
			action()
		}
	})
	if !r.options.Charset && r.workspace.databaseType(r.target) == "mysql" && !r.rollback {
		ui.Column().FillWidth().Shrink(0).PadX(12).PadY(8).DrawOver(drawLowerEdge).Children(func() {
			noteText(tr("Character set sync is off: existing columns retain target settings; new objects inherit target defaults."))
		})
	}
	ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
		if sql == "" {
			centered(none)
			return
		}
		show()
	})
}

func (r *schemaRun) declareWarnings() {
	ui.Scroll().FillWidth().Basis(0).Grow(1).MinHeight(0).Pad(12).Gap(8).Children(func() {
		for i, warning := range r.warnings() {
			ui.KeyInt(i)
			dot := gfx.RGB(255, 223, 32)
			switch warning.risk {
			case "high":
				dot = failedInk
			case "medium":
				dot = amber500
			}
			ui.Row().FillWidth().Shrink(0).Pad(8).Gap(8).Radius(4).Border(1, hairline).Background(amber500.WithAlpha(0.06)).Items(ui.Start).Children(func() {
				ui.Slot().Size(8, 8).Shrink(0).MarginTop(4).Radius(4).Background(dot)
				ui.Column().Basis(0).Grow(1).Gap(2).Children(func() {
					ui.Row().Gap(4).Children(func() {
						fieldLabel(warning.title + ":")
						smallText(warning.types)
					})
					ui.Wrap(warning.message).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
				})
			})
		}
	})
}

func (r *schemaRun) declareDependencies() {
	ui.Scroll().FillWidth().Basis(0).Grow(1).MinHeight(0).Pad(12).Gap(4).Children(func() {
		for _, d := range r.dependencies {
			ui.Key(d.table)
			text := d.table
			if len(d.needs) > 0 {
				text += "  → " + tr("depends on") + ": " + strings.Join(d.needs, ", ")
			}
			if len(d.neededBy) > 0 {
				text += "  ← " + tr("depended by") + ": " + strings.Join(d.neededBy, ", ")
			}
			ui.Wrap(text).FontSize(12).LineHeight(20).Mono().Color(ink).FillWidth()
		}
	})
}

func (r *schemaRun) declareButtons(d *schemaCompare) {
	back := func(label string, act func()) {
		if enabled(workButton(label, outlineButton, &lucide.ArrowLeft), !r.deploying).Clicked() {
			ui.After(act)
		}
	}
	switch {
	case !r.found:
		ui.Spacer()
		if r.task == nil || r.task.running() {
			if workButton(tr("Cancel"), outlineButton, nil).Clicked() {
				ui.After(func() {
					for _, run := range d.group {
						run.forget(r.workspace)
					}
					d.group, d.run, d.form = nil, nil, true
				})
			}
		}
	case r.review:
		back(tr("Back to Result"), func() { r.review = false })
		if workButton(tr("Copy Script"), outlineButton, &lucide.Copy).Clicked() {
			r.workspace.copyAs(r.editor.text(), tr("Copied to clipboard"))
		}
		if workButton(tr("Export .sql"), outlineButton, &lucide.Download).Clicked() {
			ui.After(r.export)
		}
		if r.workspace.databaseType(r.target) == "mysql" {
			skip := r.skipKeys
			box := smallCheck(&skip, tr("Ignore foreign key checks")).Tooltip(tr("Wraps the script in SET FOREIGN_KEY_CHECKS = 0 / = 1 so tables can be dropped and recreated in any order"))
			if box.Changed() {
				ui.After(func() {
					d.unlessEdited(func() {
						r.skipKeys = skip
						r.replan()
					})
				})
			}
		}
		smallCheck(&r.keepGoing, trIn("diff.continueOnError", "Continue on error")).Tooltip(tr("Runs the script statement by statement: failed statements are skipped so later statements still run; already executed statements are not rolled back."))
		ui.Spacer()
		if r.deploying {
			ui.Spinner().Size(14, 14)
		}
		if enabled(workButton(tr("Deploy to Server"), primaryButton, &lucide.Play), r.deployable()).Clicked() {
			ui.After(func() { r.confirming = true })
		}
	default:
		back(tr("Previous"), func() { d.form = true })
		if enabled(workButton(tr("Compare again"), outlineButton, &lucide.GitCompareArrows), !d.running()).Clicked() {
			ui.After(func() { d.again(r.workspace) })
		}
		ui.Spacer()
		label := tr("Next (Review Deploy)")
		if r.routines {
			label = tr("Next (Review routine deploy)")
		}
		if r.deploysPage() && enabled(workButton(label, primaryButton, &lucide.Play), r.planned && len(r.chosen()) > 0).Clicked() {
			ui.After(func() { r.review = true })
		}
	}
}
