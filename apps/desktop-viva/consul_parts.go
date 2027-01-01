package main

import (
	"bytes"
	"encoding/json"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// consulCans are what a server says about a part of it, in words.
var consulCans = words{{consulSupported, "Supported"}, {"unsupported", "Unsupported"}, {"disabled", "Disabled"}, {"forbidden", "No permission"}, {"", "Unknown"}, {"unknown", "Unknown"}}

// declareConsulBar chooses between the parts of a page, with what can be done on the right.
func declareConsulBar(chosen string, parts words, tools func()) (string, bool) {
	before := chosen
	ui.Flow().FillWidth().Shrink(0).Gap(8).Items(ui.Center).Children(func() {
		ui.Flow().Pad(2).Radius(8).Background(muted.WithAlpha(muted.Alpha * 0.6)).Children(func() {
			for _, one := range parts {
				ui.Key(one.value)
				if consulTab(tr(one.text), nil, chosen == one.value).Clicked() {
					chosen = one.value
				}
			}
		})
		ui.Spacer()
		tools()
	})
	return chosen, chosen != before
}

// consulTab is one of several parts that can show.
func consulTab(name string, icon *gfx.Icon, shown bool) ui.Box {
	tab := ui.ButtonBase(name).Height(28).PadX(12).Gap(6).Radius(6).Items(ui.Center).Focus(focusLook())
	tint := mutedInk
	if shown {
		tab.Background(paper).Shadow(gfx.ShadowSM)
		tint = ink
	}
	return tab.Children(func() {
		if icon != nil {
			ui.Icon(*icon).Size(14, 14).Color(tint)
		}
		ui.Text(name).FontSize(12).Weight(gfx.WeightMedium).Color(tint)
	})
}

// declareConsulProblem tells why something did not work.
func declareConsulProblem(problem string) {
	if problem == "" {
		return
	}
	ui.Key("problem")
	ui.Column().FillWidth().Shrink(0).Pad(12).Radius(6).Border(1, danger.WithAlpha(0.3)).Background(danger.WithAlpha(0.05)).Children(func() {
		ui.Wrap(problem).FontSize(12).LineHeight(16).Color(danger).FillWidth()
	})
}

// declareMissing says that the server does not have a part, or does not let the user see it.
func declareMissing(text string) {
	ui.Column().FillWidth().Shrink(0).Pad(16).Radius(6).Border(1, hairline).Children(func() {
		ui.Wrap(text).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
	})
}

// consulRow is a thing in a list with what is known of it and what can be done with it.
func consulRow(name, about string, acts func()) {
	ui.Row().FillWidth().MinHeight(48).PadX(12).PadY(8).Gap(4).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
			ui.Text(name).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis().EllipsisTooltip(true)
			readCell(about).FontSize(11)
		})
		acts()
	})
}

// consulRows shows things below each other in a frame, or why there are none.
func consulRows(count int, loading bool, none string, row func(i int)) {
	ui.Column().FillWidth().Shrink(0).Radius(8).Border(1, hairline).Clip().Children(func() {
		for i := range count {
			ui.KeyInt(i)
			row(i)
		}
		if loading && count == 0 {
			consulNothing("Loading...")
		} else if count == 0 {
			consulNothing(none)
		}
	})
}

// consulSecret is something the server tells only once. It goes as soon as it was copied.
type consulSecret struct {
	text  string
	shown bool
}

func (s *consulSecret) declare(w *workspace) {
	if s.text == "" {
		return
	}
	ui.Key("secret")
	ui.Row().FillWidth().Shrink(0).PadX(12).PadY(8).Gap(8).Items(ui.Center).Radius(6).Border(1, amber500.WithAlpha(0.45)).Background(amber500.WithAlpha(0.08)).Children(func() {
		text, label, icon := "****************", "Reveal", lucide.Eye
		if s.shown {
			text, label, icon = s.text, "Hide", lucide.EyeOff
		}
		readCell(text).Mono().Color(ink).Basis(0).Grow(1)
		if glyphButton(label, 28, icon, 14).Clicked() {
			s.shown = !s.shown
		}
		if compactButton("Copy once", &lucide.Clipboard).Clicked() {
			if err := app.SetClipboardText(s.text); err != nil {
				w.toaster.Show(trf("Copy failed: %s", err.Error()), "", ui.ToastError)
				return
			}
			w.toaster.Show(tr("Copied"), "", ui.ToastDefault)
			*s = consulSecret{}
		}
		ui.Key("close")
		if glyphButton("Close", 28, lucide.X, 14).Clicked() {
			*s = consulSecret{}
		}
	})
}

// consulEditor changes a thing that is an object in JSON, and shows what changes before it
// is sent.
type consulEditor struct {
	open         bool
	title        string
	about        string
	before, text string
	action       string
	review       string // the title of the comparison
	readOnly     bool
	busy         bool
	failure      string
	send         func(item json.RawMessage, done func(error))
	diff         diffDialog
}

func (e *consulEditor) show(shown consulEditor) {
	shown.open = true
	*e = shown
}

func (e *consulEditor) declare(w *workspace, connectionID string) {
	if !e.open {
		return
	}
	ui.Key("editor")
	cancelled, agreed := false, false
	dismissed, closed := dialog{title: e.title, width: 768, fills: true, stays: true}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			if e.about != "" {
				ui.Wrap(e.about).FontSize(12).LineHeight(16).Color(amberStrong).FillWidth()
			}
			ui.TextArea(&e.text, e.title, "").Mono().FontSize(12).FillWidth().Height(384).ReadOnly(e.readOnly)
			if e.failure != "" {
				ui.Wrap(e.failure).FontSize(12).Color(danger).FillWidth()
			}
		})
	}, func() {
		ui.Spacer()
		cancelled = enabled(textButton("Cancel", outlineButton, nil), !e.busy).Clicked()
		if !e.readOnly {
			agreed = enabled(textButton(tr(e.action), primaryButton, nil), !e.busy).Clicked()
		}
	})
	if agreed {
		ui.After(func() { e.compare(w, connectionID) })
	} else if (cancelled || dismissed || closed) && !e.busy && !e.diff.open {
		e.open = false
	}
	e.diff.declare(w)
}

func (e *consulEditor) compare(w *workspace, connectionID string) {
	var item map[string]json.RawMessage
	if err := json.Unmarshal([]byte(e.text), &item); err != nil {
		e.failure = err.Error()
		return
	}
	e.failure = ""
	e.diff.show(diffDialog{title: e.review, action: "Apply", proceed: func() {
		e.diff.open = false
		w.guardConsul(connectionID, e.title, func() {
			e.busy = true
			e.send(json.RawMessage(e.text), func(err error) {
				if e.busy = false; err != nil {
					e.failure = err.Error()
					return
				}
				e.open = false
			})
		})
	}})
	e.diff.compare(w, e.before, e.text)
}

// spacedJSON is JSON with a line for each value, in the order it has.
func spacedJSON(data json.RawMessage) string {
	text, ok := indented(string(data))
	if !ok {
		return string(data)
	}
	return text
}

// withoutField is an object without one of its fields, and that field. The others keep their order.
func withoutField(data json.RawMessage, name string) (rest json.RawMessage, field string) {
	var fields map[string]json.RawMessage
	if json.Unmarshal(data, &fields) != nil || fields[name] == nil {
		return data, ""
	}
	_ = json.Unmarshal(fields[name], &field) // what is not text is not shown
	reader := json.NewDecoder(bytes.NewReader(data))
	_, _ = reader.Token() // it was read above, so none of this fails
	var out bytes.Buffer
	out.WriteByte('{')
	for reader.More() {
		key, _ := reader.Token()
		var value json.RawMessage
		_ = reader.Decode(&value)
		if key == name {
			continue
		}
		if out.Len() > 1 {
			out.WriteByte(',')
		}
		label, _ := json.Marshal(key)
		out.Write(label)
		out.WriteByte(':')
		out.Write(value)
	}
	out.WriteByte('}')
	return out.Bytes(), field
}

// declareConsulJSON shows what there is no better way to show.
func declareConsulJSON(text string) {
	ui.Column().FillWidth().Shrink(0).Pad(12).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
		ui.Wrap(text).FontSize(12).LineHeight(18).Mono().Color(ink).FillWidth()
	})
}

// fieldCount is how many fields an object has.
func fieldCount(data json.RawMessage) int {
	var fields map[string]json.RawMessage
	_ = json.Unmarshal(data, &fields) // what is no object has none
	return len(fields)
}
