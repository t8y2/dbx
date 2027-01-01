package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"slices"
	"strconv"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const (
	bucketsKind tabKind = "mongo-gridfs"
	bucketKind  tabKind = "mongo-bucket"
)

// storedPage is what the two pages of GridFS share: conditions, a table that the server
// sorts, and the facts of the chosen row beside it.
type storedPage struct {
	serverPage
	find, order string
	text        ui.TextSelectionState

	loading bool
	loaded  bool
	failure string
	loads   int // tells the reply of the last load from one it replaced

	// conditions are what the script makes of the conditions asked for.
	conditions storedConditions
	asked      string
	asks       int
}

type storedConditions struct {
	Problem string `json:"problem"`
	Preview string `json:"preview"`
	By      *struct {
		Column     string `json:"column"`
		Descending bool   `json:"descending"`
	} `json:"sortedBy"`
}

// follow has the script read the conditions again after they changed.
func (p *storedPage) follow(method string, request any) {
	text, _ := json.Marshal(request)
	if string(text) == p.asked {
		return
	}
	p.asked = string(text)
	p.asks++
	asks, w := p.asks, p.workspace
	w.background.run(func() func() {
		var conditions storedConditions
		err := w.core.call(method, json.RawMessage(text), &conditions)
		return func() {
			if p.asks == asks && err == nil {
				p.conditions = conditions
			}
		}
	})
}

// read asks the server for the rows. take gets them.
func read[T any](p *storedPage, method string, request any, take func(rows []T)) {
	p.serverPage.asked = true
	p.loads++
	p.loading = true
	loads, w := p.loads, p.workspace
	w.background.run(func() func() {
		var rows []T
		err := w.core.call(method, request, &rows)
		return func() {
			if p.loads != loads {
				return
			}
			p.loading, p.loaded, p.failure = false, true, ""
			if err != nil {
				p.failure = err.Error()
				return
			}
			take(rows)
		}
	})
}

// sortBy goes from ascending to descending to no order.
func (p *storedPage) sortBy(column string) {
	by := p.conditions.By
	switch {
	case by == nil || by.Column != column:
		p.order = fmt.Sprintf("{%s:1}", quoted(column))
	case !by.Descending:
		p.order = fmt.Sprintf("{%s:-1}", quoted(column))
	default:
		p.order = ""
	}
}

// gridFSSize is formatBytes of the web client's pages.
func gridFSSize(bytes int64) string {
	size, units, unit := float64(bytes), []string{"B", "KB", "MB", "GB"}, 0
	for ; size >= 1024 && unit < len(units)-1; unit++ {
		size /= 1024
	}
	decimals := 0
	if unit > 0 && size < 10 || unit == 3 {
		decimals = 1
	}
	return strconv.FormatFloat(size, 'f', decimals, 64) + " " + units[unit]
}

// declareStoredHeading is the title of the page, what it has, and its commands.
func declareStoredHeading(title, about string, commands func()) {
	ui.Flow().FillWidth().Gap(12).Items(ui.Center).Justify(ui.Between).Children(func() {
		ui.Column().MinWidth(0).Children(func() {
			ui.Text(title).FontSize(14).LineHeight(20).Weight(gfx.WeightSemibold).Ellipsis()
			ui.Text(about).FontSize(12).LineHeight(16).Color(mutedInk)
		})
		commands()
	})
}

// storedField is a half of the bar with the conditions.
type storedField struct {
	label, hint string
	tint        gfx.Color
	mono        bool
	before      func()
}

// declareConditions is the bar with the conditions, and the query they make under it.
func (p *storedPage) declareConditions(find, order storedField, preview string, apply func()) {
	half := func(field storedField, text *string) {
		ui.Row().Basis(0).Grow(1).MinWidth(0).Height(40).PadX(8).Gap(4).Items(ui.Center).Children(func() {
			if field.before != nil {
				field.before()
			}
			ui.Text(field.label).FontSize(12).Weight(gfx.WeightMedium).Color(field.tint)
			input := ui.TextFieldBase(text, field.label, tr(field.hint)).Basis(0).Grow(1).MinWidth(0).Height(28).FontSize(12).PlaceholderColor(mutedInk.WithAlpha(0.6 * mutedInk.Alpha))
			if field.mono {
				input.Mono()
			}
			if input.Submitted() {
				ui.After(apply)
			}
			if *text != "" && smallIcon(trf("Clear %s", field.label), lucide.X) {
				*text = ""
				ui.After(apply)
			}
		})
	}
	ui.Column().FillWidth().Shrink(0).Radius(10).Border(1, hairline).Clip().Children(func() {
		ui.Row().FillWidth().Children(func() {
			half(find, &p.find)
			ui.Row().Width(1).Shrink(0).FillHeight().Background(hairline)
			half(order, &p.order)
		})
		if preview != "" {
			rule()
			ui.Row().FillWidth().Height(29).PadX(12).Items(ui.Center).Children(func() {
				ui.Text(preview).FontSize(11).Mono().Color(mutedInk).Ellipsis().EllipsisTooltip(true)
			})
		}
	})
}

// storedColumn is a column of the table. One without a width takes the room there is.
type storedColumn struct {
	name, label string
	width       float32
}

const storedLeast = 320 // of the column with the name

// declareStoredHeader reports the column whose heading was pressed.
func (p *storedPage) declareStoredHeader(columns []storedColumn, before func()) (pressed string) {
	ui.Row().FillWidth().Height(34).Shrink(0).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		if before != nil {
			before()
		}
		for _, column := range columns {
			ui.Key(column.name)
			cell := ui.Row().PadX(16).Items(ui.Center)
			if column.width == 0 {
				cell.Basis(0).Grow(1).MinWidth(0)
			} else {
				cell.Width(column.width).Shrink(0)
			}
			cell.Children(func() {
				button := ui.ButtonBase(tr(column.label)).Gap(4).Items(ui.Center).Radius(2).Focus(focusLook())
				icon, tint, text := ArrowUpDown, mutedInk.WithAlpha(0.6*mutedInk.Alpha), mutedInk
				if by := p.conditions.By; by != nil && by.Column == column.name {
					if icon, tint = lucide.ArrowUp, ink; by.Descending {
						icon = lucide.ArrowDown
					}
				}
				if button.State().Hovered {
					text = ink
				}
				button.Children(func() {
					ui.Text(tr(column.label)).FontSize(12).Weight(gfx.WeightMedium).Color(text)
					ui.Icon(icon).Size(14, 14).Color(tint)
				})
				if button.Clicked() {
					pressed = column.name
				}
			})
		}
	})
	return pressed
}

func storedCell(column storedColumn, text string, size float32, color gfx.Color) ui.Box {
	line := ui.Text(text).FontSize(size).LineHeight(20).Color(color).PadX(16).Ellipsis().EllipsisTooltip(true)
	if column.width == 0 {
		return line.Basis(0).Grow(1).MinWidth(0)
	}
	return line.Width(column.width).Shrink(0)
}

// storedLook is how a row looks that is chosen, or only checked.
func storedLook(row ui.Box, chosen, checked bool) {
	switch {
	case chosen:
		row.Background(accent.WithAlpha(0.45 * accent.Alpha))
	case checked:
		row.Background(muted.WithAlpha(0.35 * muted.Alpha))
	}
	row.Hover(ui.Look{}.Background(muted.WithAlpha(0.4 * muted.Alpha))).DrawOver(drawLowerEdge)
}

// declareBody is the rows with the facts beside them, or under them where there is no room.
func (p *storedPage) declareBody(count int, empty string, aside float32, rows, facts func()) {
	switch {
	case p.failure != "":
		ui.Column().FillWidth().PadX(16).PadY(12).Children(func() { failureLine(p.failure, &p.text) })
	case !p.loaded:
		declareNotice(tr("Executing..."), mutedInk, false)
	case count == 0:
		declareNotice(tr(empty), mutedInk, false)
	default:
		beside := ui.PageBounds().Width >= 1280
		room := ui.Column()
		if beside {
			room = ui.Row()
		}
		room.FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
			ui.Column().Basis(0).Grow(1).MinWidth(0).MinHeight(0).FillWidth().Children(rows)
			side := ui.Scroll().Shrink(0).PadX(16).PadY(16)
			if beside {
				side.Width(aside).FillHeight().DrawOver(func(d *ui.DrawContext) {
					d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: 1, Height: d.Rect.Height}, hairline)
				})
			} else {
				side.FillWidth().MaxHeight(260).DrawOver(func(d *ui.DrawContext) {
					d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: d.Rect.Width, Height: 1}, hairline)
				})
			}
			side.Children(func() { ui.Column().FillWidth().Children(facts) })
		})
	}
}

// storedFacts are the lines about the chosen row.
func storedFacts(name, id string, facts [][2]string) {
	ui.Text(tr("GRIDFS")).FontSize(12).Weight(gfx.WeightSemibold).Color(mutedInk)
	ui.Wrap(name).FontSize(18).LineHeight(28).Weight(gfx.WeightSemibold).MarginTop(8).FillWidth()
	if id != "" {
		ui.Wrap(id).FontSize(12).LineHeight(16).Color(mutedInk).MarginTop(4).FillWidth()
	}
	ui.Column().FillWidth().MarginTop(20).Gap(16).Children(func() {
		for _, fact := range facts {
			ui.Column().FillWidth().Gap(4).Children(func() {
				ui.Text(tr(fact[0])).FontSize(12).LineHeight(16).Color(mutedInk)
				ui.Wrap(fact[1]).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).FillWidth()
			})
		}
	})
}

// storedBucket is a bucket of GridFS.
type storedBucket struct {
	Name  string `json:"name"`
	Files int    `json:"fileCount"`
	Bytes int64  `json:"totalBytes"`
}

// bucketsPage lists the buckets of a database, as MongoGridFsBrowser.vue.
type bucketsPage struct {
	storedPage
	rows     []storedBucket
	selected string
	builder  bool
	working  bool
}

func (w *workspace) openBuckets(at target) {
	showPage(w, at, func() *bucketsPage { return &bucketsPage{storedPage: storedPage{serverPage: w.serverPage(at)}} })
}

func (*bucketsPage) kind() tabKind { return bucketsKind }

func (p *bucketsPage) baseTitle() string { return cmp.Or(p.title, "GridFS") }

func (*bucketsPage) icon() (gfx.Icon, gfx.Color) { return lucide.CodeXml, otherTabInk }

func (p *bucketsPage) facts() [][2]string {
	return append(p.serverPage.facts()[:2], [2]string{"GridFS:", tr("GridFS")})
}

// storedState is what the session keeps of either page.
type storedState struct {
	Bucket  string      `json:"bucketName,omitempty"`
	Find    string      `json:"filterInput,omitempty"`
	Order   string      `json:"sortInput,omitempty"`
	Rules   []mongoRule `json:"filterRules,omitempty"`
	Applied []mongoRule `json:"appliedRules,omitempty"`
	Page    int         `json:"page,omitempty"`
}

func (p *bucketsPage) snapshot() savedTab {
	state, _ := json.Marshal(storedState{Find: p.find, Order: p.order})
	return savedTab{State: state}
}

func (w *workspace) reopenStored(saved savedTab) tabPage {
	var state storedState
	_ = json.Unmarshal(saved.State, &state) // no conditions are as good
	if saved.Kind == bucketKind {
		if state.Bucket == "" {
			return nil
		}
		p := newBucketPage(w, saved.place(), state.Bucket)
		p.title, p.find, p.order, p.page = saved.Title, state.Find, state.Order, state.Page
		p.filter.restore(state.Rules, state.Applied)
		return p
	}
	p := &bucketsPage{storedPage: storedPage{serverPage: w.serverPage(saved.place()), find: state.Find, order: state.Order}}
	p.title = saved.Title
	return p
}

func (p *bucketsPage) load() {
	request := struct {
		target
		Filter string `json:"filter"`
		Sort   string `json:"sort"`
	}{p.at, p.find, p.order}
	read(&p.storedPage, "mongo.buckets", request, func(rows []storedBucket) {
		p.rows = rows
		if p.chosen() == nil {
			p.selected = ""
		}
	})
}

func (p *bucketsPage) chosen() *storedBucket {
	if i := slices.IndexFunc(p.rows, func(b storedBucket) bool { return b.Name == p.selected }); i >= 0 {
		return &p.rows[i]
	}
	return nil
}

var bucketColumns = []storedColumn{{"name", "Name", 0}, {"fileCount", "files", 267}, {"totalBytes", "Size", 270}}

func (p *bucketsPage) declare() {
	if !p.serverPage.asked {
		p.load()
	}
	p.follow("mongo.bucketsQuery", map[string]string{"sort": p.order})
	ui.Key("gridfs")
	files, bytes := 0, int64(0)
	for _, bucket := range p.rows {
		files, bytes = files+bucket.Files, bytes+bucket.Bytes
	}
	if ui.Shortcut(0, "f5") {
		p.load()
	}
	ui.Column().Fill().Background(paper).Children(func() {
		ui.Column().FillWidth().Shrink(0).PadX(16).PadY(12).Gap(12).DrawOver(drawLowerEdge).Children(func() {
			declareStoredHeading(trf("%s / GridFS", p.at.Database), trf("%d buckets / %d files / %s", len(p.rows), files, gridFSSize(bytes)), p.declareCommands)
			p.declareConditions(storedField{label: tr("Filter"), hint: "example_bucket", tint: whereInk, before: p.declareBuilder},
				storedField{label: tr("Sort"), hint: `{"name":1}`, tint: orderInk, mono: true}, "", p.load)
		})
		p.declareBody(len(p.rows), "No GridFS buckets found. Create one to start storing files.", 288, p.declareRows, func() {
			bucket := p.chosen()
			if bucket == nil {
				ui.Wrap(tr("Select a GridFS bucket to inspect or open it.")).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
				return
			}
			storedFacts(bucket.Name, "", [][2]string{{"files", strconv.Itoa(bucket.Files)}, {"Size", gridFSSize(bucket.Bytes)}})
		})
	})
}

func (p *bucketsPage) declareCommands() {
	w := p.workspace
	writes, chosen := !w.readOnlyNow(p.at.ConnectionID), p.chosen() != nil
	ui.Flow().Gap(8).Items(ui.Center).Children(func() {
		if enabled(textButton("New Bucket", primaryButton, &lucide.Plus), writes).Clicked() {
			p.create()
		}
		if enabled(textButton("Open Bucket", outlineButton, &lucide.FolderOpen), chosen).Clicked() {
			ui.After(func() { w.openBucket(p.at, p.selected) })
		}
		if enabled(textButton("Delete Bucket", dangerButton, &lucide.Trash2), writes && chosen && !p.working).Clicked() {
			p.remove()
		}
		if enabled(textButton("Refresh", outlineButton, &lucide.RefreshCcw), !p.loading).Clicked() {
			p.load()
		}
	})
}

// declareBuilder is the filter of the names once more, as a rule.
func (p *bucketsPage) declareBuilder() {
	button := storedBuilderButton(p.find != "", 0)
	if button.Clicked() {
		p.builder = !p.builder
	}
	apply := func() {
		p.builder = false
		ui.After(p.load)
	}
	ui.Popover(button, &p.builder, ui.PopoverSpec{Width: 420, Align: ui.Start, Offset: 4, Padding: 12, Instant: true}, func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Text(tr("Filter")).FontSize(12).Weight(gfx.WeightMedium)
			ui.Row().FillWidth().Gap(6).Children(func() {
				for _, fixed := range []struct {
					text string
					tint gfx.Color
				}{{"Name", ink}, {"Contains", mutedInk}} {
					ui.Row().Basis(0).Grow(1).Height(32).PadX(8).Radius(6).Border(1, hairline).Items(ui.Center).Children(func() { ui.Text(tr(fixed.text)).FontSize(12).Color(fixed.tint) })
				}
				if ui.TextField(&p.find, tr("Name contains"), tr("example_bucket")).Basis(0).Grow(1).Height(32).FontSize(12).AutoFocus().Submitted() {
					apply()
				}
			})
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				if builderCommand("Clear Filter", nil).Clicked() {
					p.find = ""
					apply()
				}
				ui.Spacer()
				if builderCommand("Reset rules", nil).Clicked() {
					p.find = ""
				}
				if builderApply("Apply Filter", true).Clicked() {
					apply()
				}
			})
		})
	})
}

// storedBuilderButton opens a builder. It is blue when there is a filter.
func storedBuilderButton(active bool, count int) ui.Box {
	tint := mutedInk
	if active {
		tint = primaryInk
	}
	button := ui.ButtonBase(tr("Filter")).Size(28, 28).Shrink(0).Radius(6).Border(1, hairline).Center().Hover(ui.Look{}.Background(accent)).Focus(focusLook())
	if active {
		button.Border(1, primaryInk.WithAlpha(0.4)).Background(primaryInk.WithAlpha(0.1))
	}
	return button.Children(func() { ui.Icon(lucide.Funnel).Size(14, 14).Color(tint) }).DrawOver(func(d *ui.DrawContext) {
		if count > 0 {
			spot := gfx.Rect{X: d.Rect.X + d.Rect.Width - 10, Y: d.Rect.Y - 4, Width: 14, Height: 14}
			d.Canvas.Rounded(spot, 7, primaryInk)
			d.Canvas.LabelAligned(strconv.Itoa(count), spot, gfx.TextStyle{Size: 9, Weight: gfx.WeightMedium, Color: onPrimary}, gfx.AlignCenter)
		}
	})
}

func (p *bucketsPage) declareRows() {
	if column := p.declareStoredHeader(bucketColumns, nil); column != "" {
		p.sortBy(column)
		p.load()
	}
	ui.Scroll().Lazy().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
		for _, bucket := range p.rows {
			ui.Key(bucket.Name)
			row := ui.ButtonBase(bucket.Name).FillWidth().Height(37).Items(ui.Center).Justify(ui.Start)
			storedLook(row, p.selected == bucket.Name, false)
			row.Children(func() {
				storedCell(bucketColumns[0], bucket.Name, 14, ink).Weight(gfx.WeightMedium)
				storedCell(bucketColumns[1], strconv.Itoa(bucket.Files), 14, mutedInk)
				storedCell(bucketColumns[2], gridFSSize(bucket.Bytes), 14, mutedInk)
			})
			if row.Clicked() {
				p.selected = bucket.Name
			}
			if row.DoubleClicked() {
				ui.After(func() { p.workspace.openBucket(p.at, bucket.Name) })
			}
		}
	})
}

// change makes or deletes a bucket.
func (p *bucketsPage) change(action, bucket string, done func(err error)) {
	w := p.workspace
	request := struct {
		target
		Bucket string `json:"bucket"`
		Action string `json:"action"`
	}{p.at, bucket, action}
	p.working = true
	w.background.run(func() func() {
		err := w.core.call("mongo.changeBucket", request, new(any))
		return func() {
			p.working = false
			w.metadata.forget(p.at.ConnectionID)
			done(err)
		}
	})
}

func (p *bucketsPage) create() {
	form := &p.workspace.admin.name
	*form = nameForm{open: true, title: "Create GridFS Bucket", hint: "Bucket Name", action: "New Bucket", width: 420, submit: func(name string) {
		p.change("create", name, func(err error) {
			if err != nil {
				form.failure = err.Error()
				return
			}
			form.open, p.selected = false, name
			p.load()
			p.workspace.toast(trf("Bucket %s created.", name))
		})
	}}
}

func (p *bucketsPage) remove() {
	name := p.selected
	p.workspace.mongo.question.ask(mongoQuestion{
		title: "Delete GridFS Bucket", action: "Delete Bucket", shell: name,
		message: "Delete the selected GridFS bucket and all files inside it?",
		agreed: func() {
			p.change("delete", name, func(err error) {
				if err != nil {
					p.workspace.reportOperation(err)
					return
				}
				p.selected = ""
				p.load()
				p.workspace.toast(trf("Bucket %s deleted.", name))
			})
		},
	})
}
