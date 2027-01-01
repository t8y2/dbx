package main

import (
	"context"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const (
	keysFoundMost = 1000
	inAllParts    = "all"
	inKeys        = "key"
	inValues      = "value"
)

// keyFinder looks for a text in all keys and their values.
type keyFinder struct {
	prefix, query string
	part          string // of a key
	seeking       bool   // the query takes the keyboard in the next paint

	stop      context.CancelFunc // while it runs
	round     int
	ran       bool
	cancelled bool
	asked     string // what the results are of
	failure   string
	read      int
	matched   int
	found     []foundKey
	menu      bool
}

type foundKey struct {
	key            *keySummary
	name, text     string
	inKey, inValue bool
	marked         bool // for a file
}

func (f *keyFinder) clear() {
	*f = keyFinder{prefix: f.prefix, query: f.query, part: f.part, round: f.round + 1}
}

func (f *keyFinder) marked() (keys []keySummary) {
	for i := range f.found {
		if f.found[i].marked {
			keys = append(keys, *f.found[i].key)
		}
	}
	return keys
}

// findInKeys are the keys with a text in them, whatever its case.
func findInKeys(keys []keySummary, query, part string) (found []foundKey, matched int) {
	query = strings.ToLower(query)
	for i := range keys {
		one := foundKey{key: &keys[i], name: keys[i].name().shown(), marked: true}
		if value := keys[i].Value; value != nil {
			one.text = value.shown()
		}
		one.inKey = part != inValues && strings.Contains(strings.ToLower(one.name), query)
		one.inValue = part != inKeys && strings.Contains(strings.ToLower(one.text), query)
		if !one.inKey && !one.inValue {
			continue
		}
		if matched++; matched <= keysFoundMost {
			one.text = aroundMatch(one.text, query, one.inValue)
			found = append(found, one)
		}
	}
	return found, matched
}

// aroundMatch is a line of a value with what was looked for in it.
func aroundMatch(text, query string, inside bool) string {
	const before, most = 40, 400
	if start := strings.Index(strings.ToLower(text), query); inside && start > before && start <= len(text) {
		text = "…" + strings.ToValidUTF8(text[start-before:], "")
	}
	if len(text) > most {
		text = strings.ToValidUTF8(text[:most], "") + "…"
	}
	return strings.Join(strings.Fields(text), " ")
}

func (p *keysPage) find() {
	f := &p.finder
	query := strings.TrimSpace(f.query)
	if query == "" || f.stop != nil {
		return
	}
	f.clear()
	ctx, stop := context.WithCancel(context.Background())
	f.stop, f.ran, f.asked = stop, true, query
	w, id, prefix, part, round := p.workspace, p.at.ConnectionID, f.prefix, f.part, f.round
	w.background.run(func() func() {
		keys, _, err := w.core.scanKeys(ctx, id, prefix, func(read int) {
			w.background.post(func() {
				if f.round == round {
					f.read = read
				}
			})
		})
		found, matched := findInKeys(keys, query, part)
		cancelled := ctx.Err() != nil
		return func() {
			stop()
			if f.round != round {
				return
			}
			f.stop, f.cancelled, f.found, f.matched = nil, cancelled, found, matched
			if err != nil {
				f.failure = err.Error()
			}
		}
	})
}

// showFound selects a key that was found in the browser.
func (p *keysPage) showFound(one *foundKey) {
	p.mode = keysMode
	p.choose(one.key)
}

var foundParts = words{{inAllParts, "Key and value"}, {inKeys, "Key"}, {inValues, "Value"}}

func (p *keysPage) declareFinder() {
	f := &p.finder
	if f.part == "" {
		f.part = inAllParts
	}
	running := f.stop != nil
	ui.Row().FillWidth().Shrink(0).PadX(12).PadY(10).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		asked := ui.TextField(&f.prefix, tr("Limit to prefix (optional)"), tr("Limit to prefix (optional)")).Width(220).Shrink(0).Height(32).Submitted()
		var box ui.Box
		f.part, box = choose("Scope", f.part, foundParts.options())
		box.Width(140).Shrink(0).Disabled(running)
		field := ui.TextField(&f.query, tr("Search key or value contents"), tr("Search key or value contents")).Icon(lucide.Search).Basis(0).Grow(1).MinWidth(0).Height(32)
		if f.seeking {
			f.seeking = false
			ui.Canvas().RequestFocus(field.N().ID)
		}
		asked = field.Submitted() || asked
		asked = enabled(compactButton("Global search", &lucide.Search), !running && strings.TrimSpace(f.query) != "").Clicked() || asked
		if running && compactButton("Cancel", nil).Clicked() {
			f.stop()
		}
		if asked {
			ui.After(p.find)
		}
	})
	if !f.ran {
		declareNotice(tr("Enter a text and search. A prefix limits which keys are read."), mutedInk, false)
		return
	}
	marked := f.marked()
	ui.Row().FillWidth().Height(44).Shrink(0).PadX(12).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		pill(trf("%d keys read", f.read), mutedInk)
		if !running {
			pill(trf("%d matches", f.matched), mutedInk)
		}
		if len(f.found) > 0 {
			pill(trf("%d selected", len(marked)), mutedInk)
		}
		switch {
		case running:
			ui.Spinner().Size(14, 14).Shrink(0)
		case f.cancelled:
			pill(tr("Cancelled, there can be more"), changedLineInk)
		case f.matched > len(f.found):
			pill(trf("Only the first %d results are shown", keysFoundMost), changedLineInk)
		}
		ui.Spacer()
		if len(f.found) > 0 {
			every := len(marked) == len(f.found)
			label := "Select all"
			if every {
				label = "Deselect all"
			}
			if keysButton(label, nil).Clicked() {
				for i := range f.found {
					f.found[i].marked = !every
				}
			}
		}
		if enabled(keysButton("Clear results", &lucide.Eraser), !running).Clicked() {
			ui.After(f.clear)
		}
		p.declareExport("Export results", &f.menu, len(marked) > 0, func(menu *ui.MenuItems) {
			for _, format := range keyFileFormats {
				if menu.Item(format.kind).Clicked() {
					prefix := f.prefix
					ui.After(func() {
						p.saveKeys(format, "search-", prefix, "selection", func() ([]keySummary, string, error) { return marked, "", nil })
					})
				}
			}
		})
	})
	switch {
	case f.failure != "":
		ui.Scroll().Fill().Pad(16).Children(func() { ui.Wrap(f.failure).FontSize(12).LineHeight(20).Color(danger).FillWidth() })
	case len(f.found) == 0 && running:
		declareNotice(tr("Loading keys..."), mutedInk, true)
	case len(f.found) == 0:
		declareNotice(tr("No keys found"), mutedInk, false)
	default:
		ui.Scroll().Lazy().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
			for i := range f.found {
				ui.KeyInt(i)
				p.declareFound(&f.found[i], f.asked)
			}
		})
	}
}

func (p *keysPage) declareFound(one *foundKey, query string) {
	ui.Row().FillWidth().Height(54).Shrink(0).PadX(12).Gap(10).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Checkbox(&one.marked, one.name).Size(14, 14).Shrink(0)
		row := ui.ButtonBase(one.name).Basis(0).Grow(1).MinWidth(0).FillHeight().Gap(10).Items(ui.Center).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
		row.Children(func() {
			ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
				name := ui.Text(one.name).FontSize(13).Mono().Weight(gfx.WeightMedium).Color(ink).Ellipsis()
				if one.inKey {
					name.Highlight(query, matchedInk)
				}
				text := ui.Text(one.text).FontSize(12).Mono().Color(mutedInk).Ellipsis()
				if one.text == "" {
					text = ui.Text(tr("(empty)")).FontSize(12).Color(mutedInk)
				} else if one.inValue {
					text.Highlight(query, matchedInk)
				}
			})
			if one.inKey {
				pill(tr("Key"), ink)
			}
			if one.inValue {
				pill(tr("Value"), ink)
			}
			ui.Text("rev " + factText(one.key.Modified)).FontSize(12).Mono().Color(mutedInk).Shrink(0)
			ui.Icon(lucide.ChevronRight).Size(14, 14).Shrink(0).Color(mutedInk)
		})
		if row.Clicked() {
			ui.After(func() { p.showFound(one) })
		}
	})
}
