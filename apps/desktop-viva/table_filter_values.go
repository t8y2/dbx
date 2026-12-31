package main

import (
	"encoding/json"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// ruleValues is the list of the values a column has, to choose the value of a rule from.
type ruleValues struct {
	builder  *filterBuilder
	name     string // of the list that is open
	fromPage bool   // from the rows on screen, not from the database

	options []filterOption
	limited bool // there may be more
	problem string
	chosen  []value // for a rule that takes a list
	asked   string  // the request the options are the answer to
	asking  bool
	wanted  string        // the request that waits for the typing to end
	due     time.Duration // when it does
	list    ui.ListState
}

// typingPause is how long a search is left alone. Each reads the whole table.
const typingPause = 300 * time.Millisecond

// declareButton is the button beside the value of a rule. text is where a value goes.
func (v *ruleValues) declareButton(name string, r *filterRule, text *string) {
	button := ui.ButtonBase(tr("Database value filter")).Size(builderControl, builderControl).Shrink(0).Radius(6).Border(1, hairline).Center().
		Hover(ui.Look{}.Background(accent)).Tooltip(tr("Database value filter")).Disabled(r.off)
	button.Children(func() { ui.Icon(lucide.Database).Size(14, 14).Color(faint(ink, !r.off)) })
	lists := &v.builder.lists
	lists.declareList(button, name, ui.PopoverSpec{Width: 320, Align: ui.End, NoPadding: true}, func() {
		if v.name != name {
			*v = ruleValues{builder: v.builder, name: name, fromPage: v.fromPage}
		}
		v.read(r)
		v.declare(r, text)
	})
	if v.name == name && lists.open != name {
		v.name = ""
	}
}

// read keeps the options as the search has them. The database is asked one thing at a
// time, and not while the user is typing.
func (v *ruleValues) read(r *filterRule) {
	search := strings.TrimSpace(v.builder.lists.query.Text())
	if v.fromPage {
		search = "" // the page is searched here; only what is in the list has to be read
	}
	t := v.builder.table
	request, _ := json.Marshal(struct {
		target
		Table  json.RawMessage `json:"table"`
		Column string          `json:"column"`
		Search string          `json:"search"`
		Typed  string          `json:"typed"`
		OnPage bool            `json:"onPage"`
	}{t.object.target, t.info.Table.raw, r.Column, search, r.Value, v.fromPage})
	if v.asking || string(request) == v.asked {
		return
	}
	if canvas := ui.Canvas(); v.asked != "" {
		if v.wanted != string(request) {
			v.wanted, v.due = string(request), canvas.Now()+typingPause
		}
		if wait := v.due - canvas.Now(); wait > 0 {
			canvas.RequestFrameIn(wait)
			return
		}
	}
	first := v.asked == ""
	v.asking, v.asked = true, string(request)
	name, w := v.name, t.tab.workspace
	w.background.run(func() func() {
		var found struct {
			Values  [][2]value `json:"values"`
			Limited bool       `json:"limited"`
			Chosen  []value    `json:"chosen"`
		}
		err := w.core.call("table.distinct", json.RawMessage(request), &found)
		return func() {
			if v.name != name || v.asked != string(request) {
				return // for a list that was closed since
			}
			v.asking, v.problem, v.options, v.limited = false, "", nil, found.Limited
			if err != nil {
				v.problem = err.Error()
				return
			}
			for _, row := range found.Values {
				count, _ := strconv.Atoi(row[1].text)
				v.options = append(v.options, filterOption{row[0], count})
			}
			if first && r.takesList() {
				v.chosen = found.Chosen
			}
		}
	})
}

// onPage are the values of the column in the rows on screen.
func (v *ruleValues) onPage(column string) []filterOption {
	current := v.builder.table.tab.results.current()
	if current == nil {
		return nil
	}
	at := slices.Index(current.result.Columns, column)
	if at < 0 {
		return nil
	}
	var values valueFilter
	values.begin(&current.grid, at)
	search := strings.ToLower(strings.TrimSpace(v.builder.lists.query.Text()))
	started := map[value]bool{} // those of which only the start was read find nothing
	for cell := range current.result.shortened {
		if cell.Column == at {
			started[current.result.Rows[cell.Row][at]] = true
		}
	}
	return slices.DeleteFunc(values.options, func(option filterOption) bool {
		return started[option.value] || !strings.Contains(strings.ToLower(option.value.String()), search)
	})
}

func (v *ruleValues) declare(r *filterRule, text *string) {
	several, options := r.takesList(), v.options
	if v.fromPage {
		options = v.onPage(r.Column)
	}
	ui.Row().FillWidth().Height(28).Shrink(0).PadX(10).Items(ui.Center).Background(barFill).Children(func() {
		const label = "Get values from current page"
		ui.Text(tr(label)).FontSize(12).Color(mutedInk).Basis(0).Grow(1)
		settingSwitch(label, &v.fromPage, 24, 14)
	})
	rule()
	ui.Row().FillWidth().Height(40).Shrink(0).PadX(8).Gap(6).Items(ui.Center).Children(func() {
		ui.Icon(lucide.Search).Size(14, 14).Color(mutedInk)
		ui.TextFieldBase(&v.builder.lists.query, tr("Search values..."), tr("Search values...")).Basis(0).Grow(1).FontSize(12).AutoFocus()
	})
	rule()
	ui.Row().FillWidth().Height(25).Shrink(0).PadX(8).Gap(12).Items(ui.Center).Background(barFill).Children(func() {
		if several {
			every := len(options) > 0 && !slices.ContainsFunc(options, func(option filterOption) bool { return v.at(option.value) < 0 })
			checked := every
			if ui.Checkbox(&checked, "").Clicked() {
				for _, option := range options {
					v.choose(option.value, !every)
				}
			}
		}
		ui.Text(tr("Value")).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk).Basis(0).Grow(1)
		ui.Text(tr("Count")).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
	})
	rule()
	v.declareState(len(options))
	ui.List(&v.list, len(options), func(row ui.ListRow) {
		option := options[row.Index]
		row.Element.Height(24).PadX(8).Gap(12).Items(ui.Center).Children(func() {
			if several {
				checked := v.at(option.value) >= 0
				ui.Checkbox(&checked, "").Unselectable()
			}
			ui.Text(option.value.String()).FontSize(12).Mono().Ellipsis().Basis(0).Grow(1)
			ui.Text(strconv.Itoa(option.count)).FontSize(12).FontFace(gridFace).Color(mutedInk)
		})
		switch {
		case !row.Element.Clicked():
		case several:
			v.choose(option.value, v.at(option.value) < 0)
		default:
			v.take(r, option.value, text)
		}
	}).FillWidth().Height(min(float32(len(options))*24+4, 288))
	if !several {
		return
	}
	rule()
	ui.Row().FillWidth().Height(41).Shrink(0).PadX(8).Gap(8).Justify(ui.End).Items(ui.Center).Background(barFill).Children(func() {
		if builderCommand("Cancel", nil).Border(1, hairline).Clicked() {
			v.builder.lists.open = ""
		}
		if builderApply("Apply Filter", true).Clicked() {
			texts := make([]string, len(v.chosen))
			for i, chosen := range v.chosen {
				texts[i] = ruleText(chosen, true)
			}
			r.Value, v.builder.lists.open = strings.Join(texts, ", "), ""
		}
	})
}

// declareState says why there are no values, or that there may be more.
func (v *ruleValues) declareState(found int) {
	note := ""
	switch {
	case v.fromPage:
	case v.asking:
		note = tr("Loading values...")
	case v.problem != "":
		note = v.problem
	case v.limited:
		note = trf("Showing first %d values", len(v.options))
	}
	if note != "" {
		ui.Row().FillWidth().Height(24).Shrink(0).PadX(8).Items(ui.Center).Children(func() { ui.Text(note).FontSize(11).Color(mutedInk).Ellipsis() })
		rule()
	} else if found == 0 {
		ui.Row().FillWidth().PadY(24).Justify(ui.Center).Children(func() { ui.Text(tr("No matches")).FontSize(12).Color(mutedInk) })
	}
}

// at is the place of a value among the chosen, or -1. A number that was typed is a text
// here, but the same number.
func (v *ruleValues) at(option value) int {
	return slices.IndexFunc(v.chosen, func(chosen value) bool {
		return chosen == option || chosen.text == option.text && (chosen.kind == numberValue || option.kind == numberValue)
	})
}

func (v *ruleValues) choose(option value, on bool) {
	if at := v.at(option); on && at < 0 {
		v.chosen = append(v.chosen, option)
	} else if !on && at >= 0 {
		v.chosen = slices.Delete(v.chosen, at, at+1)
	}
}

// take makes a value that of the rule. NULL is compared in a way of its own.
func (v *ruleValues) take(r *filterRule, option value, text *string) {
	v.builder.lists.open, v.builder.focus = "", r.number
	if option.kind != nullValue {
		*text = ruleText(option, false)
	} else if strings.HasPrefix(r.Mode, "not-") {
		r.Mode = "is-not-null"
	} else {
		r.Mode = "is-null"
	}
}

// ruleText is a value as a rule has it typed. Quotes keep the spaces around it, and in a
// list the commas in it.
func ruleText(v value, listed bool) string {
	switch text := v.text; v.kind {
	case nullValue:
		return "null"
	case textValue:
		quoted := len(text) > 1 && text[0] == text[len(text)-1] && (text[0] == '\'' || text[0] == '"')
		if !listed && strings.TrimSpace(text) == text && !quoted {
			return text
		}
		fallthrough
	case jsonValue:
		return "'" + strings.ReplaceAll(text, "'", "''") + "'"
	}
	return v.text
}
