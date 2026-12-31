package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const (
	valueRowsPerPage = 200
	valueRowHeight   = 32
	expiryWidth      = 120
)

// valuePart is some of the entries of a value that has many.
type valuePart struct {
	Items   []valueItem   `json:"items"`
	Cursor  *uint64       `json:"scan_cursor"`
	Entries []streamEntry `json:"entries"`
	After   *string       `json:"next_cursor"`
}

// valueItem is an entry of a list, a set, a hash or a sorted set.
type valueItem struct {
	Index  uint64    `json:"index"`
	Score  string    `json:"score"`
	Field  redisBlob `json:"field"`
	Value  redisBlob `json:"value"`
	Member redisBlob `json:"member"`
	TTL    *int64    `json:"field_ttl"` // nil when the server has none for fields

	raw json.RawMessage // as the core wrote it, for a file
}

func (i *valueItem) UnmarshalJSON(data []byte) error {
	type plain valueItem
	if err := json.Unmarshal(data, (*plain)(i)); err != nil {
		return err
	}
	i.raw = slices.Clone(data)
	return nil
}

// next is where the part after this one starts, "" at the end.
func (p valuePart) next() string {
	switch {
	case p.After != nil:
		return *p.After
	case p.Cursor != nil && *p.Cursor > 0:
		return fmt.Sprint(*p.Cursor)
	}
	return ""
}

// moreOfRedis reads the part of a value from a cursor on, or what of it has the filter.
func (core *coreSession) moreOfRedis(ref redisKeyRef, kind, cursor, filter string, descending bool) (part valuePart, err error) {
	return core.pageOfRedis(ref, kind, cursor, filter, descending, valueRowsPerPage)
}

func (core *coreSession) pageOfRedis(ref redisKeyRef, kind, cursor, filter string, descending bool, count int) (part valuePart, err error) {
	request := struct {
		redisKeyRef
		Type   string      `json:"keyType"`
		Cursor json.Number `json:"cursor"`
		Count  int         `json:"count"`
		Filter *string     `json:"filter"`
		Sort   *string     `json:"sortDirection"`
	}{redisKeyRef: ref, Type: kind, Cursor: json.Number(cursor), Count: count}
	if filter != "" {
		request.Filter = &filter
	}
	if kind == "zset" {
		sort := map[bool]string{true: "desc", false: "asc"}[descending]
		request.Sort = &sort
	}
	return part, core.call("redis.more", request, &part)
}

// rowSearch finds entries on the server, a page after the other.
type rowSearch struct {
	query   string
	items   []valueItem
	cursor  string // "" at the end
	running bool
	stopped bool
	stalled bool
	failure string
}

// valueRows shows and changes the entries of a value.
type valueRows struct {
	viewer *keyViewer
	kind   string
	runs   int // tells an answer from one to a question that is not asked any more
	items  []valueItem
	next   string
	total  uint64
	more   bool // the next part is on its way
	list   ui.ListState

	field  ui.Field // the search
	typed  string
	search *rowSearch

	sort       string // hash: "field", "value" or ""
	descending bool   // of the sort, or of the scores
	order      []int  // the rows on screen, as places in entries()
	stale      bool

	newField, newValue, newScore string
	left                         bool // LPUSH
	fieldWidth, scoreWidth       ui.SplitterState
	edit                         *scoreEdit
	member                       memberDialog
	expiry                       fieldExpiry
	under                        int // the row the pointer is on, by its place + 1
	copying                      int // the row whose menu to copy is open, by its place + 1
}

// scoreEdit is a member of a sorted set that is changed in its row.
type scoreEdit struct {
	raw           string
	from, score   string // as they were
	member, value string // as they are typed
}

func (r *valueRows) show(data *valueData) {
	r.runs++
	if data.Kind != "list" && data.Kind != "set" && data.Kind != "hash" && data.Kind != "zset" {
		r.kind = ""
		return
	}
	r.kind, r.items, r.next, r.more, r.stale = data.Kind, data.Items, data.next(), false, true
	r.search = nil
	if r.total = uint64(len(r.items)); data.Total != nil {
		r.total = *data.Total
	}
}

func (r *valueRows) changed() bool { return r.edit != nil || r.member.changed() }

// occupied reports whether the user has something here that reading again would take away.
func (r *valueRows) occupied() bool {
	return r.member.open || r.expiry.open || r.search != nil || r.more || len(r.items) > valueRowsPerPage || strings.TrimSpace(r.field.Text()) != ""
}

// again repeats the search after the value was read again.
func (r *valueRows) again() {
	if query := strings.TrimSpace(r.field.Text()); query != "" && r.kind != "" {
		r.find(query)
	}
}

// entries are the ones to show: what was found, or what was read.
func (r *valueRows) entries() []valueItem {
	if r.search != nil {
		return r.search.items
	}
	return r.items
}

// identity tells whether two entries are the same one, read twice.
func (r *valueRows) identity(item *valueItem) string {
	switch r.kind {
	case "list":
		return fmt.Sprint(item.Index)
	case "hash":
		return item.Field.Raw
	}
	return item.Member.Raw
}

func (r *valueRows) merge(before, fresh []valueItem) []valueItem {
	places := make(map[string]int, len(before))
	for i := range before {
		places[r.identity(&before[i])] = i
	}
	merged := slices.Clone(before)
	for i := range fresh {
		if place, known := places[r.identity(&fresh[i])]; known {
			merged[place] = fresh[i]
			continue
		}
		places[r.identity(&fresh[i])] = len(merged)
		merged = append(merged, fresh[i])
	}
	return merged
}

func (r *valueRows) loadMore() {
	if r.next == "" || r.more || r.viewer.loading || r.search != nil {
		return
	}
	r.more = true
	w, run, ref, kind, next, descending := r.viewer.page.workspace, r.runs, r.viewer.ref(), r.kind, r.next, r.descending
	w.background.run(func() func() {
		part, err := w.core.moreOfRedis(ref, kind, next, "", descending)
		return func() {
			if r.runs != run {
				return
			}
			r.more = false
			if err != nil {
				w.report(err)
				return
			}
			r.items, r.next, r.stale = r.merge(r.items, part.Items), part.next(), true
		}
	})
}

func (r *valueRows) find(query string) {
	r.search = &rowSearch{query: query, cursor: "0"}
	r.stale = true
	r.list.ScrollTo(0, ui.ListStart)
	r.findOn()
}

// findOn asks for the next part of the search, and goes on until the end.
func (r *valueRows) findOn() {
	s := r.search
	s.running, s.stopped, s.stalled, s.failure = true, false, false, ""
	w, ref, kind, cursor, descending := r.viewer.page.workspace, r.viewer.ref(), r.kind, s.cursor, r.descending
	w.background.run(func() func() {
		part, err := w.core.moreOfRedis(ref, kind, cursor, s.query, descending)
		return func() {
			if r.search != s {
				return
			}
			if err != nil {
				s.running, s.failure = false, err.Error()
				return
			}
			// What was read is kept although the user stopped: the cursor went on.
			s.items, s.cursor, r.stale = r.merge(s.items, part.Items), part.next(), true
			s.stalled = len(part.Items) == 0 && s.cursor == cursor
			if s.cursor == "" || s.stopped || s.stalled {
				s.running = false
				return
			}
			r.findOn()
		}
	})
}

func (s *rowSearch) status() string {
	switch {
	case s.failure != "":
		return "Search failed: " + s.failure
	case s.running && !s.stopped:
		return "Searching…"
	case s.stalled:
		return "Search did not advance; you can retry"
	case s.cursor == "" && len(s.items) == 0:
		return "No matches found"
	case s.cursor == "":
		return "Search complete"
	}
	return "Stopped; results and progress kept"
}

func (r *valueRows) cancelSearch() {
	r.field.SetText("")
	r.typed, r.search, r.stale = "", nil, true
}

func (r *valueRows) searchKey(event gfx.KeyEvent) gfx.EventResult {
	if event.Release {
		return gfx.EventResult{}
	}
	post := r.viewer.page.workspace.background.post
	switch event.Key {
	case gfx.KeyEnter:
		post(r.submitSearch)
	case gfx.KeyEscape:
		if r.field.Text() == "" && r.search == nil {
			return gfx.EventResult{}
		}
		post(r.cancelSearch)
	default:
		return gfx.EventResult{}
	}
	return gfx.EventResult{Handled: true, Repaint: true}
}

func (r *valueRows) submitSearch() {
	switch query := strings.TrimSpace(r.field.Text()); {
	case query == "" || r.viewer.loading:
	case r.search != nil && r.search.running:
	case r.search != nil && r.search.cursor != "":
		r.findOn()
	default:
		r.find(query)
	}
}

func (r *valueRows) declareSearch() {
	if text := r.field.Text(); text != r.typed { // it is searched for with Enter
		r.typed = text
		if r.search != nil {
			r.search, r.stale = nil, true
		}
	}
	hint := map[string]string{"hash": "Search fields and values", "list": "Search items"}[r.kind]
	hint = firstText(hint, "Search members")
	s := r.search
	ui.Column().FillWidth().Shrink(0).PadX(16).PadY(8).Gap(8).DrawOver(drawLowerEdge).Children(func() {
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			box := ui.Row().Basis(0).Grow(1).MinWidth(100).MaxWidth(384).Height(28).Radius(6).Border(1, hairline).PadX(8).Gap(6).Items(ui.Center)
			box.Children(func() {
				ui.Icon(lucide.Search).Size(12, 12).Shrink(0).Color(mutedInk)
				field := ui.TextFieldBase(&r.field, hint, hint).Basis(0).Grow(1).MinWidth(0).FillHeight().FontSize(12).PlaceholderColor(mutedInk).OnKey(r.searchKey)
				if field.State().Focused {
					box.Border(1, ring).Ring(3, ring.WithAlpha(0.5))
				}
			})
			switch {
			case s != nil && s.running:
				if xsButton("Stop search", &lucide.Pause).Clicked() {
					s.stopped = true
				}
			case s != nil && s.cursor != "":
				label := "Continue search"
				if s.failure != "" {
					label = "Retry search"
				}
				if enabled(xsButton(label, nil), !r.viewer.loading).Clicked() {
					ui.After(r.findOn)
				}
			default:
				if enabled(xsButton("Search", nil), !r.viewer.loading && strings.TrimSpace(r.field.Text()) != "").Clicked() {
					ui.After(r.submitSearch)
				}
			}
			if s != nil || r.field.Text() != "" {
				if plainButton("Cancel search", mutedInk).Clicked() {
					ui.After(r.cancelSearch)
				}
			}
		})
		if s != nil {
			ui.Row().FillWidth().Gap(6).Items(ui.Center).Children(func() {
				if s.running {
					ui.Spinner().Size(12, 12)
				}
				ui.Wrap(s.status()).FontSize(12).Color(mutedInk)
			})
		}
	})
}

func (r *valueRows) countText() string {
	noun := firstText(map[string]string{"hash": "fields", "zset": "members"}[r.kind], "items")
	if n := len(r.entries()); r.search != nil || r.total == uint64(n) {
		return fmt.Sprintf("%d %s", n, noun)
	}
	return fmt.Sprintf("%d of %d %s loaded", len(r.items), r.total, noun)
}

// declareAdd is the count of the entries, and the fields for a new one.
func (r *valueRows) declareAdd() {
	v := r.viewer
	ui.Row().FillWidth().MinHeight(37).Shrink(0).PadX(16).PadY(4).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Text(r.countText()).FontSize(12).Color(mutedInk).Ellipsis().Basis(0).Grow(1).MinWidth(0)
		if v.page.readOnly() {
			return
		}
		submitted := false
		field := func(value *string, label, hint string, width float32) {
			if ui.TextField(value, label, hint).Width(width).Height(26).FontSize(12).Shrink(1).MinWidth(60).Disabled(v.saving).Submitted() {
				submitted = true
			}
		}
		action := "Add"
		switch r.kind {
		case "hash":
			action = "Set"
			field(&r.newField, "Field", "field", 96)
			field(&r.newValue, "New value", "value", 128)
		case "list":
			action = "Push"
			field(&r.newValue, "New value", "value", 160)
			side, box := choose("Push position", map[bool]string{true: "left"}[r.left], options{{"", "Tail (RPUSH)"}, {"left", "Head (LPUSH)"}})
			enabled(box.FontSize(12), !v.saving)
			r.left = side == "left"
		case "zset":
			field(&r.newScore, "Score", "score", 80)
			field(&r.newValue, "New member", "member", 128)
		default:
			field(&r.newValue, "New member", "member", 160)
		}
		if enabled(xsButton(action, &lucide.Plus), !v.saving).Clicked() || submitted {
			ui.After(r.add)
		}
	})
}

func (r *valueRows) add() {
	v := r.viewer
	if v.saving || v.changed() {
		return
	}
	var change map[string]any
	var err error
	missing := strings.TrimSpace(r.newValue) == ""
	switch r.kind {
	case "hash":
		if strings.TrimSpace(r.newField) == "" {
			err = errors.New("Enter a field name")
		}
		change = map[string]any{"kind": "setField", "field": r.newField, "value": r.newValue}
	case "list":
		if missing {
			err = errors.New("Enter a value")
		}
		change = map[string]any{"kind": "push", "value": r.newValue}
		if r.left {
			change["side"] = "left"
		}
	case "zset":
		var score string
		score, err = checkScore(r.newScore)
		change = map[string]any{"kind": "addScored", "member": r.newValue, "score": score}
	default:
		change = map[string]any{"kind": "addMember", "member": r.newValue}
	}
	if missing && err == nil && (r.kind == "set" || r.kind == "zset") {
		err = errors.New("Enter a member")
	}
	if err != nil {
		v.page.workspace.report(err)
		return
	}
	v.change(func(ok bool) {
		if ok {
			r.newField, r.newValue, r.newScore = "", "", ""
		}
	}, change)
}

// arrange puts the rows in order. The server sorts a list and a set, and the scores.
func (r *valueRows) arrange() {
	entries := r.entries()
	r.order = make([]int, len(entries))
	for i := range r.order {
		r.order[i] = i
	}
	r.stale = false
	if r.kind == "zset" {
		slices.SortStableFunc(r.order, func(a, b int) int {
			x, y := scoreValue(entries[a].Score), scoreValue(entries[b].Score)
			if r.descending {
				x, y = y, x
			}
			switch {
			case x < y:
				return -1
			case x > y:
				return 1
			}
			return 0
		})
	}
	if r.kind != "hash" || r.sort == "" {
		return
	}
	texts := make([]string, len(entries))
	for i, item := range entries {
		blob := item.Value
		if r.sort == "field" {
			blob = item.Field
		}
		texts[i] = firstPart(string(blob.bytes()))
	}
	slices.SortStableFunc(r.order, func(a, b int) int {
		if r.descending {
			a, b = b, a
		}
		return compareLocale(texts[a], texts[b])
	})
}

// scoreValue is a score as a number, for the order alone: the server's text is what counts.
func scoreValue(score string) float64 {
	n, err := strconv.ParseFloat(score, 64)
	if err != nil || math.IsNaN(n) {
		return 0
	}
	return n
}

// blobText is the text of bytes that can be edited, or false for others.
func blobText(blob redisBlob) (string, bool) {
	return string(blob.bytes()), blob.Encoding != "binary"
}

func (r *valueRows) expires() bool {
	return r.kind == "hash" && slices.ContainsFunc(r.items, func(item valueItem) bool { return item.TTL != nil })
}

func (r *valueRows) declare() {
	r.declareSearch()
	r.declareAdd()
	if r.stale {
		r.arrange()
	}
	expires := r.expires()
	tools := float32(84)
	if r.kind == "zset" || r.kind == "hash" {
		tools = 104
	}
	sized := false // the line changes the width of its column
	border := func(state *ui.SplitterState) {
		draw := func(d *ui.DrawContext) {
			line := hairline
			if sized && (d.State.Hovered || d.State.Pressed) {
				line = primaryInk
			}
			d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: 1, Height: d.Rect.Height}, line)
		}
		if !sized {
			ui.Column().Width(1).FillHeight().Shrink(0).Draw(draw)
			return
		}
		ui.SplitterBase(state).Mins(80, 200).Label("Resize column").SplitterThickness(1).Draw(draw)
	}
	// Each row is laid out as the headings are.
	line := func(first, second, value, expiry, end func()) {
		switch r.kind {
		case "list":
			ui.Row().Width(60).Shrink(0).PadX(12).Children(first)
		case "zset":
			ui.Row().Width(60).Shrink(0).PadX(12).Justify(ui.Center).Children(first)
			ui.Row().Width(r.scoreWidth.Pos).Shrink(0).PadX(12).Items(ui.Center).Children(second)
			border(&r.scoreWidth)
		case "hash":
			ui.Row().Width(r.fieldWidth.Pos).Shrink(0).PadX(12).Items(ui.Center).Children(second)
			border(&r.fieldWidth)
		}
		ui.Row().Basis(0).Grow(1).MinWidth(0).PadX(12).Items(ui.Center).Children(value)
		if expires {
			ui.Row().Width(expiryWidth).Shrink(0).PadX(8).Items(ui.Center).Children(expiry)
		}
		ui.Row().Width(tools).Shrink(0).Gap(4).Center().Children(end)
	}
	heading := func(text string) func() {
		return func() { ui.Text(text).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk) }
	}
	sorting := func(text, by string) func() {
		return func() {
			icon := lucide.ArrowDownUp
			if r.kind == "zset" || r.sort == by {
				icon = lucide.ArrowUp
				if r.descending {
					icon = lucide.ArrowDown
				}
			}
			button := ui.ButtonBase("Sort by " + text).Height(24).Gap(4).Items(ui.Center)
			button.Children(func() {
				heading(text)()
				ui.Icon(icon).Size(12, 12).Color(mutedInk)
			})
			if enabled(button, r.edit == nil && !r.viewer.loading && !r.more).Clicked() {
				ui.After(func() { r.sortBy(by) })
			}
		}
	}
	value, second := heading("Value"), func() {}
	switch r.kind {
	case "set":
		value = heading("Member")
	case "zset":
		value, second = heading("Member"), sorting("Score", "score")
	case "hash":
		value, second = sorting("Value", "value"), sorting("Field", "field")
	}
	head := ui.Row().FillWidth().Height(25).Shrink(0).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.5)).DrawOver(drawLowerEdge)
	head.Children(func() {
		sized = true
		line(heading("#"), second, value, heading("TTL"), func() {})
		sized = false
	})
	entries := r.entries()
	under := 0
	ui.List(&r.list, len(r.order), func(listed ui.ListRow) {
		if r.declareRow(listed, &entries[r.order[listed.Index]], line) {
			under = listed.Index + 1
		}
	}).Label("Entries").FillWidth().Basis(0).Grow(1)
	if r.under != under {
		r.under = under
		ui.Canvas().RequestFrame() // its buttons show now
	}
	if r.next != "" && r.search == nil {
		ui.Row().FillWidth().Shrink(0).Pad(8).DrawOver(drawUpperEdge).Children(func() {
			if enabled(xsButton("Fetch more keys", nil), !r.more && !r.viewer.loading).FillWidth().Clicked() { // as the web client says for entries too
				ui.After(r.loadMore)
			}
		})
	}
}

func (r *valueRows) sortBy(by string) {
	if r.kind == "zset" {
		r.descending = !r.descending
		r.viewer.load(r.again)
		return
	}
	switch {
	case r.sort != by:
		r.sort, r.descending = by, false
	case r.descending:
		r.sort = ""
	default:
		r.descending = true
	}
	r.stale = true
}

func (r *valueRows) declareRow(listed ui.ListRow, item *valueItem, line func(first, second, value, expiry, end func())) (hovered bool) {
	v := r.viewer
	element := listed.Element.FillWidth().Height(valueRowHeight).Items(ui.Center).DrawOver(drawLowerEdge)
	element.StateFrom(element).Hover(ui.Look{}.Background(accent.WithAlpha(accent.Alpha * 0.5)))
	cell := func(text string, size float32, tint gfx.Color) func() {
		return func() {
			ui.Text(onOneLine(firstPart(text))).FontSize(size).Mono().Color(tint).Ellipsis().EllipsisTooltip(true).Shrink(1).MinWidth(0)
		}
	}
	if e := r.edit; e != nil && e.raw == item.Member.Raw && r.kind == "zset" {
		r.declareScoreEdit(listed.Index, line)
		return false
	}
	shown := item.Value
	first, second, tint := func() {}, func() {}, ink
	switch r.kind {
	case "list":
		first = cell(fmt.Sprint(item.Index), 12, mutedInk)
	case "set":
		shown = item.Member
	case "zset":
		shown = item.Member
		first, second = cell(fmt.Sprint(listed.Index+1), 12, mutedInk), cell(item.Score, 12, mutedInk)
	case "hash":
		second, tint = cell(displayBytes(item.Field.bytes()), 14, blue500), mutedInk
	}
	_, named := r.name(item)
	hovered = r.under == listed.Index+1 || r.copying == listed.Index+1
	writes := v.writable() && r.edit == nil
	line(first, second, cell(displayBytes(shown.bytes()), 14, tint), func() {
		if item.TTL == nil {
			ui.Text("-").FontSize(12).Color(mutedInk)
			return
		}
		text := "no expiry"
		if *item.TTL != noExpiry {
			left := (&redisKey{TTL: *item.TTL, seen: v.seen}).left(time.Now())
			text = firstText(ttlText(left), "expired")
		}
		if enabled(plainButton(text, mutedInk), writes && named).Clicked() {
			ui.After(func() { r.expiry.begin(r, item) })
		}
	}, func() {
		if rowTool("View full value", lucide.Eye, ink, hovered, true).Clicked() {
			ui.After(func() { r.member.begin(r, item) })
		}
		if r.kind == "zset" && rowTool("Edit", lucide.Pencil, ink, hovered, writes && named).Clicked() {
			ui.After(func() {
				member, _ := blobText(item.Member)
				r.edit = &scoreEdit{raw: item.Member.Raw, from: member, score: item.Score, member: member, value: item.Score}
			})
		}
		if r.kind == "hash" {
			r.declareCopies(listed.Index, item, hovered)
		} else if rowTool("Copy member", lucide.Copy, ink, hovered, true).Clicked() {
			v.page.workspace.copyText(printableText(string(shown.bytes())))
		}
		if rowTool("Delete", lucide.Trash2, danger, hovered, writes && named).Clicked() {
			ui.After(func() { r.askDelete(item) })
		}
	})
	if element.Clicked() && r.kind != "zset" { // whose rows are edited in place
		ui.After(func() { r.member.begin(r, item) })
	}
	state := element.StateWithin()
	return state.Hovered || state.FocusVisible
}

// name is what an entry goes by in a command, or false when that is not text.
func (r *valueRows) name(item *valueItem) (string, bool) {
	switch r.kind {
	case "list":
		return fmt.Sprint(item.Index), true
	case "hash":
		return blobText(item.Field)
	}
	return blobText(item.Member)
}

func (r *valueRows) declareCopies(i int, item *valueItem, shown bool) {
	copy := func(blobs ...redisBlob) {
		var texts []string
		for _, blob := range blobs {
			texts = append(texts, printableText(string(blob.bytes())))
		}
		r.viewer.page.workspace.copyText(strings.Join(texts, "\t"))
	}
	if rowTool("Copy value", lucide.Copy, ink, shown, true).Clicked() {
		copy(item.Value)
	}
	more := rowTool("Copy options", lucide.ChevronDown, ink, shown, true).Width(14)
	open := r.copying == i+1
	if more.Clicked() {
		open = !open
	}
	ui.Menu(more, &open, func(menu *ui.MenuItems) {
		menu.Align(ui.End)
		if menu.Item("Copy field").Clicked() {
			copy(item.Field)
		}
		if menu.Item("Copy value").Clicked() {
			copy(item.Value)
		}
		if menu.Item("Copy field + value").Clicked() {
			copy(item.Field, item.Value)
		}
	})
	switch {
	case open:
		r.copying = i + 1
	case r.copying == i+1:
		r.copying = 0
	}
}

func (r *valueRows) declareScoreEdit(i int, line func(first, second, value, expiry, end func())) {
	e, v := r.edit, r.viewer
	saved := false
	field := func(value *string, label string) func() {
		return func() {
			if ui.TextField(value, label, "").FillWidth().Height(26).FontSize(12).Mono().Disabled(v.saving).Submitted() {
				saved = true
			}
		}
	}
	line(func() { ui.Text(fmt.Sprint(i + 1)).FontSize(12).Color(mutedInk) }, field(&e.value, "Score"), field(&e.member, "Member"), func() {}, func() {
		if rowTool("Save", lucide.Save, ink, true, !v.saving).Clicked() {
			saved = true
		}
		if rowTool("Discard", lucide.X, ink, true, !v.saving).Clicked() {
			r.edit = nil
		}
	})
	if saved && r.edit != nil {
		ui.After(func() { r.saveScore(nil) })
	}
}

func (r *valueRows) saveScore(done func(ok bool)) {
	if done == nil {
		done = func(bool) {}
	}
	e, v := r.edit, r.viewer
	if e == nil || v.saving {
		done(e == nil)
		return
	}
	score := strings.TrimSpace(e.value)
	var err error
	switch lower := strings.ToLower(score); {
	case lower == "inf" || lower == "+inf" || lower == "-inf":
	case score == "":
		err = errors.New("Enter a valid score")
	default:
		_, err = checkScore(score)
	}
	if err == nil && strings.TrimSpace(e.member) == "" {
		err = errors.New("Enter a member")
	}
	if err != nil {
		v.page.workspace.report(err)
		done(false)
		return
	}
	v.change(func(ok bool) {
		if ok {
			r.edit = nil
		}
		done(ok)
	}, map[string]any{"kind": "updateScored", "from": e.from, "expectedScore": e.score, "member": e.member, "score": score})
}

// askDelete asks before an entry is taken out, and shows the command.
func (r *valueRows) askDelete(item *valueItem) {
	v := r.viewer
	key, name := rawArgument(v.raw), ""
	var lines []string
	if place := redisPlaceOf(v.page.at); place.DB > 0 && !v.page.keys.cluster() {
		lines = append(lines, fmt.Sprintf("SELECT %d", place.DB))
	}
	var change map[string]any
	details := ""
	switch r.kind {
	case "list":
		const placeholder = `"__DELETED_PLACEHOLDER__"` // the core uses one of its own
		lines = append(lines, fmt.Sprintf("LSET %s %d %s", key, item.Index, placeholder), fmt.Sprintf("LREM %s 1 %s", key, placeholder))
		details = fmt.Sprintf("Redis list: %s\nIndex: %d", v.value.Display, item.Index)
		change = map[string]any{"kind": "removeItem", "index": item.Index}
	case "hash":
		name, _ = blobText(item.Field)
		lines = append(lines, "HDEL "+key+" "+redisArgument([]byte(name)))
		details = fmt.Sprintf("Redis hash: %s\nField: %s", v.value.Display, name)
		change = map[string]any{"kind": "removeField", "field": name}
	default:
		name, _ = blobText(item.Member)
		command, kind := "SREM ", "removeMember"
		if r.kind == "zset" {
			command, kind = "ZREM ", "removeScored"
		}
		lines = append(lines, command+key+" "+redisArgument([]byte(name)))
		details = fmt.Sprintf("Redis set: %s\nMember: %s", v.value.Display, name)
		change = map[string]any{"kind": kind, "member": name}
	}
	raw := v.raw
	v.page.workspace.redis.question.ask(redisQuestion{
		message: redisDeleteMessage, details: details, action: "Confirm Delete", commands: strings.Join(lines, "\n"),
		proceed: func() {
			if v.raw == raw && v.writable() {
				v.change(nil, change)
			}
		},
	})
}

func (r *valueRows) declareDialogs() {
	if r.viewer != nil {
		r.member.declare(r.viewer) // also of a stream
		r.expiry.declare(r)
	}
}

// fieldExpiry sets how long a field of a hash lives.
type fieldExpiry struct {
	open   bool
	saving bool
	field  string
	left   int64
	fields expiryFields
}

func (d *fieldExpiry) begin(r *valueRows, item *valueItem) {
	field, ok := blobText(item.Field)
	if !ok || item.TTL == nil {
		return
	}
	left := (&redisKey{TTL: *item.TTL, seen: r.viewer.seen}).left(time.Now())
	*d = fieldExpiry{open: true, field: field, left: left, fields: expiryFieldsOf(left)}
}

func (d *fieldExpiry) declare(r *valueRows) {
	if !d.open {
		return
	}
	cancelled, saved := false, false
	mode := d.fields.mode
	dismissed, closed := dialog{name: "Field expiration", title: "Expiration: " + onOneLine(firstPart(d.field)), width: 460}.declare(func() {
		ui.Column().FillWidth().Gap(12).PadY(8).Children(func() { saved = d.fields.declare(d.saving) })
	}, func() {
		ui.Spacer()
		cancelled = enabled(textButton("Cancel", quietButton, nil), !d.saving).Clicked()
		saved = enabled(textButton("Save", primaryButton, &lucide.Save), !d.saving).Clicked() || saved
	})
	if d.fields.mode == expiresAt && mode != expiresAt && d.left > 0 {
		d.fields.setTime(time.Now().Add(time.Duration(d.left) * time.Second))
	}
	switch {
	case saved && !d.saving:
		ui.After(func() { d.save(r) })
	case (cancelled || dismissed || closed) && !d.saving:
		d.open = false
	}
}

func (d *fieldExpiry) save(r *valueRows) {
	policy, err := d.fields.value(time.Now())
	if err != nil {
		r.viewer.page.workspace.report(err)
		return
	}
	change := policy.change()
	change["kind"] = map[string]string{"ttl": "fieldTtl", "expireAt": "fieldExpireAt"}[change["kind"].(string)]
	change["field"] = d.field
	d.saving = true
	r.viewer.change(func(ok bool) { d.saving, d.open = false, !ok }, change)
}
