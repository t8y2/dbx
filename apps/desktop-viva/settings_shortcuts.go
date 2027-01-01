package main

import (
	"fmt"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// shortcutPage is where the keys of the actions are chosen.
type shortcutPage struct {
	search  string
	folded  map[shortcutScope]bool
	presets bool
	// record takes the next keys instead of what they do, for the action in recording or,
	// without one, for the search.
	record    func(w *workspace, keys string)
	recording shortcutID
	taken     string // keys that came between two paints
	field     ui.Handlers
	focused   bool
}

func (p *shortcutPage) start(id shortcutID, record func(w *workspace, keys string)) {
	p.record, p.recording, p.taken, p.focused = record, id, "", false
	p.field = ui.Handlers{Role: gfx.RoleButton, Key: p.take}
}

func (p *shortcutPage) stop() { p.record, p.recording, p.taken = nil, "", "" }

// take has the keys of the window while some are to be chosen.
func (p *shortcutPage) take(event gfx.KeyEvent) gfx.EventResult {
	if p.record == nil || event.Release || event.Key.IsModifier() {
		return gfx.EventResult{}
	}
	p.taken = chordOf(event)
	return gfx.EventResult{Handled: true, Repaint: true}
}

// declareRecorder is the field that waits for keys.
func (p *shortcutPage) declareRecorder(w *workspace, width float32) {
	hint := tr("Press shortcut")
	area := ui.Stack().Height(28).Shrink(0).Radius(6).Border(1, ring).Background(paper)
	if width > 0 {
		area.Width(width)
	} else {
		area.Basis(0).Grow(1)
	}
	var box ui.Box
	area.Children(func() {
		box = ui.Control(hint, &p.field).Fill()
		ui.Row().Fill().PadX(8).Items(ui.Center).Children(func() { ui.Text(hint).FontSize(12).Color(mutedInk) })
	})
	switch canvas, id := ui.Canvas(), box.N().ID; {
	case !p.focused:
		p.focused = true
		canvas.RequestFocus(id)
	case p.taken == "" && canvas.Focused() != id && !canvas.Focused().IsZero():
		p.stop() // the user went on with something else
	}
}

func (p *shortcutPage) follow(w *workspace) {
	keys := p.taken
	if p.taken = ""; keys == "" || p.record == nil {
		return
	}
	record := p.record
	if keys == "Escape" {
		record = func(*workspace, string) {}
	}
	p.stop()
	record(w, keys)
}

var shortcutScopes = []shortcutScope{anywhere, inEditor, inGrid, inSidebar}

func (scope shortcutScope) words() (name, about string, icon gfx.Icon) {
	switch scope {
	case inEditor:
		return trIn("settings.shortcutScopeEditor", "SQL editor"), tr("Applies while the editor is focused"), lucide.Code
	case inGrid:
		return trIn("settings.shortcutScopeGrid", "Data grid"), tr("Applies while the results grid is focused"), lucide.Table
	case inSidebar:
		return trIn("settings.shortcutScopeSidebar", "Sidebar"), tr("Applies while the sidebar is focused"), lucide.PanelLeft
	}
	return trIn("settings.shortcutScopeGlobal", "Global"), tr("Applies on any surface"), lucide.Globe
}

// spaceless is keys as they are searched for: "Ctrl + T" is "ctrl+t".
func spaceless(text string) string { return strings.ToLower(strings.Join(strings.Fields(text), "")) }

func (a *shortcutAction) matches(search, keys string) bool {
	search = strings.ToLower(strings.TrimSpace(search))
	name, _, _ := a.scope.words()
	return search == "" || strings.Contains(strings.ToLower(string(a.id)+"\n"+a.label+"\n"+name), search) ||
		keys != "" && strings.Contains(spaceless(keyHint(keys)), spaceless(search))
}

// choose drafts the keys of an action, or its default.
func (p *settingsPage) chooseKeys(id shortcutID, keys string, usual bool) {
	chosen := p.draft.Shortcuts.fields()
	if chosen[string(id)] = keys; usual {
		delete(chosen, string(id))
	}
	p.draft.Shortcuts = rawOf(chosen)
}

// keysConflict reports whether the draft has keys that cannot be: two actions of one scope.
func (p *settingsPage) keysConflict() (count int) {
	if p.draft.Shortcuts == prefs.Shortcuts {
		return 0
	}
	conflicts, _ := sameKeys(p.draft.Shortcuts.fields())
	return len(conflicts)
}

func (w *workspace) declareShortcutSettings() {
	s := &w.settings
	p := &s.keys
	p.follow(w)
	chosen := s.draft.Shortcuts.fields()
	conflicts, shared := sameKeys(chosen)
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		if p.record != nil && p.recording == "" {
			p.declareRecorder(w, 0)
		} else {
			ui.TextField(&p.search, tr("Search shortcuts"), tr("Search shortcuts")).Icon(lucide.Search).Basis(0).Grow(1).Height(36).FontSize(14)
		}
		presets := textButton(tr("Shortcut presets"), outlineButton, nil).Height(36)
		presets.Children(func() { ui.Icon(ChevronDown).Size(14, 14).Color(mutedInk) })
		ui.Menu(presets, &p.presets, func(menu *ui.MenuItems) {
			for _, preset := range [][2]string{{"dbx", trf("DBX · %s", trIn("common.default", "Default"))}, {"jetbrains", "JetBrains"}, {"eclipse", "Eclipse"}} {
				if menu.Item(tr(preset[1])).Clicked() {
					p.stop()
					s.draft.Shortcuts = shortcutPreset(preset[0])
				}
			}
		})
		if toolIcon(tr("Record keys"), lucide.Keyboard, mutedInk).Size(36, 36).Clicked() {
			p.start("", func(w *workspace, keys string) { p.search = keyHint(keys) })
		}
		if len(conflicts) > 0 {
			keyBadge(trf("%d conflicts", len(conflicts)), danger)
		}
	})
	if p.record != nil && p.recording == "" {
		noteText("Press a key combination to search (Esc to exit, Backspace to clear). Combinations the system claims can't be recorded — type them as text instead.")
	}
	found := false
	for _, scope := range shortcutScopes {
		var actions []shortcutAction
		for _, action := range shortcutActions() {
			if action.scope == scope && action.matches(p.search, action.keysIn(chosen)) {
				actions = append(actions, action)
			}
		}
		if len(actions) > 0 {
			found = true
			ui.Key(string(scope))
			s.declareScope(w, scope, actions, chosen, conflicts, shared)
		}
	}
	if !found {
		ui.Row().FillWidth().PadY(32).Center().Radius(6).Border(1, hairline).Children(func() {
			ui.Text(tr("No shortcuts match your search.")).FontSize(14).Color(mutedInk)
		})
	}
}

func keyBadge(text string, tint gfx.Color) {
	ui.Row().Height(24).PadX(8).Gap(6).Radius(6).Shrink(0).Items(ui.Center).Border(1, tint.WithAlpha(0.25)).Background(tint.WithAlpha(0.1)).Children(func() {
		ui.Slot().Size(6, 6).Radius(3).Background(tint)
		ui.Text(text).FontSize(11.5).Weight(gfx.WeightMedium).Color(tint)
	})
}

func (s *settingsPage) declareScope(w *workspace, scope shortcutScope, actions []shortcutAction, chosen map[string]any, conflicts map[shortcutID]shortcutAction, shared map[shortcutID][]shortcutAction) {
	p := &s.keys
	name, about, icon := scope.words()
	ui.Column().FillWidth().Radius(6).Border(1, hairline).Background(paper).Children(func() {
		closed := p.folded[scope] && p.search == ""
		head := ui.ButtonBase(name).FillWidth().Height(34).PadX(12).Gap(8).Items(ui.Center).Justify(ui.Start).Radius(6).Focus(focusLook())
		head.Children(func() {
			ui.Icon(icon).Size(14, 14).Color(mutedInk)
			ui.Text(name).FontSize(13).Weight(gfx.WeightSemibold).Color(ink)
			ui.Text(trf("%d actions", len(actions))).FontSize(11).Color(mutedInk)
			unbound := 0
			for _, action := range actions {
				if action.keysIn(chosen) == "" {
					unbound++
				}
			}
			if unbound > 0 {
				ui.Text(trf("%d unbound", unbound)).FontSize(11).Color(mutedInk.WithAlpha(0.7))
			}
			ui.Spacer()
			if !settingsNarrow {
				ui.Text(about).FontSize(11).Color(mutedInk).Ellipsis()
			}
			if closed {
				ui.Icon(lucide.ChevronRight).Size(14, 14).Color(mutedInk)
			} else {
				ui.Icon(ChevronDown).Size(14, 14).Color(mutedInk)
			}
		})
		if head.Clicked() {
			if p.folded == nil {
				p.folded = map[shortcutScope]bool{}
			}
			p.folded[scope] = !p.folded[scope]
		}
		if closed {
			return
		}
		for _, action := range actions {
			ui.Slot().FillWidth().Height(1).Background(hairline)
			ui.Key(string(action.id))
			s.declareAction(w, action, action.keysIn(chosen), conflicts[action.id], shared[action.id])
		}
	})
}

func (s *settingsPage) declareAction(w *workspace, action shortcutAction, keys string, conflict shortcutAction, shared []shortcutAction) {
	p := &s.keys
	ui.Row().FillWidth().MinHeight(44).PadX(12).PadY(6).Gap(8).Items(ui.Center).Children(func() {
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(3).Children(func() {
			ui.Row().Gap(8).Items(ui.Center).Children(func() {
				ui.Text(action.label).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
				if c, _ := parseChord(keys); keys != action.keys && (keys == "" || c != chordIn(action.keys)) {
					outlineBadge(trIn("settings.shortcutModifiedTag", "Changed"))
				}
			})
			switch {
			case conflict.id != "":
				name, _, _ := conflict.scope.words()
				ui.Wrap(trf("Duplicates “%s” (%s). Only one action per scope can own a chord, so one of them has to change before you can apply.", conflict.label, name)).FontSize(11).Color(danger).FillWidth()
			case len(shared) > 0:
				others := make([]string, len(shared))
				for i, other := range shared {
					name, _, _ := other.scope.words()
					others[i] = fmt.Sprintf("%s (%s)", other.label, name)
				}
				ui.Wrap(trf("Shares a chord with %s. Each scope resolves its own binding, so only one fires at a time — there is nothing to fix.", strings.Join(others, ", "))).FontSize(11).Color(mutedInk).FillWidth()
			}
		})
		if p.record != nil && p.recording == action.id {
			p.declareRecorder(w, 140)
			if textButton(trIn("settings.cancel", "Cancel"), quietButton, nil).Height(28).Clicked() {
				p.stop()
			}
			return
		}
		shown, tint := keyHint(keys), ink
		if keys == "" {
			shown = "—"
		}
		if conflict.id != "" {
			tint = danger
		}
		pill := ui.ButtonBase(shown).Height(28).MinWidth(48).Shrink(0).PadX(10).Radius(6).Center().Background(muted).Focus(focusLook()).Hover(ui.Look{}.Background(accent)).Tooltip(tr("Press shortcut"))
		pill.Children(func() { ui.Text(shown).FontSize(13).Mono().Weight(gfx.WeightSemibold).Color(tint) })
		if pill.Clicked() {
			p.start(action.id, func(w *workspace, keys string) {
				if reservedOnMac(keys) {
					w.toast("This shortcut is reserved by the system.")
					return
				}
				s.chooseKeys(action.id, keys, false)
			})
		}
		if toolIcon(trIn("settings.reset", "Reset"), lucide.RotateCcw, mutedInk).Size(28, 28).Disabled(keys == action.keys).Clicked() {
			s.chooseKeys(action.id, "", true)
		}
		if toolIcon(tr("Clear shortcut"), lucide.X, mutedInk).Size(28, 28).Disabled(keys == "").Clicked() {
			s.chooseKeys(action.id, "", false)
		}
	})
}

func chordIn(keys string) chord { c, _ := parseChord(keys); return c }
