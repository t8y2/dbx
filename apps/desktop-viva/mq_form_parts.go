package main

import (
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// mqDialog is a form about something on the server. It stays open until the server has
// taken it, and tells why it did not.
type mqDialog struct {
	open    bool
	problem string // with what was typed
	request mqRequest
}

// show opens the form anew. What was asked from the last one does not count.
func (f *mqDialog) show() { *f = mqDialog{open: true, request: mqRequest{turn: f.request.turn + 1}} }

// declare shows the form and calls submit when the user agrees. body gets agree, for a
// field in which Enter is enough.
func (f *mqDialog) declare(name, title, agree string, body func(agree func()), submit func()) {
	if !f.open {
		return
	}
	cancelled, agreed := false, false
	dismissed, closed := dialog{name: name, title: title, width: 500, fills: true}.declare(func() {
		ui.Column().FillWidth().PadBottom(4).Gap(14).Children(func() {
			body(func() { agreed = true })
			mqProblem(firstText(f.problem, f.request.failure))
		})
	}, func() {
		ui.Spacer()
		cancelled = textButton("Cancel", outlineButton, nil).Clicked()
		if enabled(textButton(agree, primaryButton, nil), !f.request.busy).Clicked() {
			agreed = true
		}
	})
	if agreed && !f.request.busy {
		ui.After(submit)
	}
	if cancelled || dismissed || closed {
		f.open = false
	}
}

// send makes the change after the question about a production connection, closes the form
// and calls done.
func (f *mqDialog) send(p *mqPage, operation, method string, fields map[string]any, done func()) {
	f.problem = ""
	p.workspace.guardMq(p.at, operation, func() {
		p.write(&f.request, method, fields, func() {
			f.open = false
			done()
		})
	})
}

// mqFixed shows a value that the form does not change.
func mqFixed(label, value string) {
	mqField(label, func() { ui.TextField(&value, label, "").FillWidth().Disabled(true) })
}

// mqPager goes through a list that the server hands out in pages (MqListPagination.vue).
type mqPager struct {
	page, size int
	total      int
	more       bool
}

var mqPageSizes = []int{50, 100, 200, 500}

func newMqPager() mqPager { return mqPager{page: 1, size: 100} }

// mqPageOf is a page of a list, as the server answers.
type mqPageOf[T any] struct {
	Items []T  `json:"items"`
	Page  int  `json:"page"`
	Size  int  `json:"pageSize"`
	Total int  `json:"totalCount"`
	More  bool `json:"hasMore"`
}

func (g *mqPager) pages() int { return max((g.total+g.size-1)/g.size, 1) }

// asked are the parameters of a page.
func (g *mqPager) asked(search, sort string, descending bool) map[string]any {
	fields := map[string]any{"page": g.page, "pageSize": g.size, "sort": sort, "sortDescending": descending}
	if search = strings.TrimSpace(search); search != "" {
		fields["search"] = search
	}
	return fields
}

// take notes what came. It reports whether the page is past the end of the list, as after
// a deletion, so that the last one has to be read instead.
func (g *mqPager) take(page, size, total int, more bool) (past bool) {
	g.page, g.size, g.total, g.more = max(page, 1), max(size, 1), total, more
	if g.page <= g.pages() {
		return false
	}
	g.page = g.pages()
	return true
}

func (g *mqPager) declare(busy bool, load func()) {
	if g.total <= g.size && g.page <= 1 {
		return
	}
	ui.Key("pages")
	ui.Row().FillWidth().Height(41).Shrink(0).PadX(16).Gap(10).Justify(ui.End).Items(ui.Center).DrawOver(drawUpperEdge).Children(func() {
		first := (g.page-1)*g.size + 1
		ui.Text(fmt.Sprintf("%d–%d / %d", min(first, g.total), min(g.page*g.size, g.total), g.total)).FontSize(12).Color(mutedInk)
		ui.Text(tr("Rows per page")).FontSize(12).Color(mutedInk)
		size := g.size
		enabled(ui.Select(&size, mqPageSizes, func(size int) string { return fmt.Sprint(size) }).Label(tr("Rows per page")).Width(84).Height(28).FontSize(12), !busy)
		if size != g.size {
			g.size, g.page = size, 1
			ui.After(load)
		}
		if enabled(squareButton(trf("Page %d", max(g.page-1, 1)), lucide.ChevronLeft), !busy && g.page > 1).Clicked() {
			g.page--
			ui.After(load)
		}
		ui.Text(trf("Page %d", g.page) + fmt.Sprintf(" / %d", g.pages())).FontSize(12).Color(ink)
		if enabled(squareButton(trf("Page %d", g.page+1), lucide.ChevronRight), !busy && g.more).Clicked() {
			g.page++
			ui.After(load)
		}
	})
}

// mqPause waits until the user stops typing before the server is asked.
type mqPause struct{ until time.Duration }

func (p *mqPause) start() { p.until = ui.Canvas().Now() + 250*time.Millisecond }

// over has to be called in every paint. It reports once that the pause is over.
func (p *mqPause) over() bool {
	now := ui.Canvas().Now()
	switch {
	case p.until == 0:
		return false
	case now >= p.until:
		p.until = 0
		return true
	}
	ui.Canvas().RequestFrameIn(p.until - now)
	return false
}

// mqNameField is a field for a name, with the names there are in a menu beside it. The
// name can be another one.
type mqNameField struct{ open bool }

const mqMostNames = 100

func (f *mqNameField) declare(value *string, label, placeholder string, names []string) (changed bool) {
	row := ui.Row().FillWidth().Gap(6).Items(ui.Center)
	row.Children(func() {
		changed = ui.TextField(value, label, placeholder).Basis(0).Grow(1).MinWidth(0).Changed()
		if enabled(squareButton(label, lucide.ChevronDown), len(names) > 0).Clicked() {
			f.open = !f.open
		}
	})
	ui.Menu(row, &f.open, func(menu *ui.MenuItems) {
		smallMenu(menu)
		word, shown := strings.ToLower(strings.TrimSpace(*value)), 0
		// A name that was chosen does not hide the others.
		whole := slices.Contains(names, *value)
		for _, name := range names {
			if !whole && !strings.Contains(strings.ToLower(name), word) {
				continue
			}
			if shown++; shown > mqMostNames {
				break
			}
			if menu.Item(name).Chosen(name == *value).Clicked() {
				*value, changed = name, true
			}
		}
	})
	return changed
}
