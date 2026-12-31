package main

import (
	"fmt"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// maxTabSuffix is TAB_TITLE_SUFFIX_MAX_LENGTH.
const maxTabSuffix = 8

// suffixEditor is the dialog for what tells a tab from others of the same name instead of
// its number. A query is renamed as a whole and has none.
type suffixEditor struct {
	tab  tabPage // nil while it is closed
	text ui.Field
	same tabPage // has the suffix already, and the user was asked about it
}

func (e *suffixEditor) start(tab tabPage) {
	*e = suffixEditor{tab: tab}
	e.text.SetText(tab.head().suffix)
}

func (e *suffixEditor) declare(w *workspace) {
	if e.tab == nil {
		return
	}
	if e.same != nil {
		e.declareSame()
		return
	}
	suffix := strings.TrimSpace(e.text.Text())
	save, clearing, cancel := false, false, false
	ui.Key("tab suffix")
	dismissed, closed := dialog{title: "Set tab suffix", width: 400}.declare(func() {
		ui.Text("Suffix").FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink)
		save = ui.TextField(&e.text, "Suffix", "e.g. pending", ui.MaxLength(maxTabSuffix), ui.SelectAllOnFocus()).
			MarginTop(6).FillWidth().Height(36).Focus(focusLook()).AutoFocus().Submitted()
		hint := func(text string) { ui.Wrap(text).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth().MarginTop(12) }
		hint("Shown after the tab title instead of the automatic number. Leave empty to restore the number.")
		hint(fmt.Sprintf("Maximum %d characters.", maxTabSuffix))
		ui.Row().FillWidth().MarginTop(12).PadX(8).PadY(6).Radius(6).Background(muted).Children(func() {
			ui.Wrap(strings.TrimSpace(e.tab.baseTitle() + " " + suffix)).FontSize(12).LineHeight(16).Color(ink).Basis(0).Grow(1)
		})
	}, func() {
		ui.Spacer()
		clearing = e.tab.head().suffix != "" && textButton("Clear", outlineButton, nil).Clicked()
		cancel = textButton("Cancel", outlineButton, nil).Clicked()
		save = textButton("Save", primaryButton, nil).Clicked() || save
	})
	switch {
	case clearing:
		e.apply("")
	case save:
		same := slices.IndexFunc(w.tabs, func(other tabPage) bool {
			return other != e.tab && suffix != "" && other.head().suffix == suffix && other.kind() == e.tab.kind() && other.baseTitle() == e.tab.baseTitle()
		})
		if same < 0 {
			e.apply(suffix)
		} else {
			e.same = w.tabs[same]
		}
	case cancel || dismissed || closed:
		e.tab = nil
	}
}

func (e *suffixEditor) apply(suffix string) {
	e.tab.head().suffix = suffix
	e.tab, e.same = nil, nil
}

func (e *suffixEditor) declareSame() {
	back, use := false, false
	ui.Key("same tab suffix")
	dismissed, closed := dialog{title: "Duplicate suffix", width: 400}.declare(func() {
		ui.Wrap(fmt.Sprintf("Another tab is already shown as %q. Using the same suffix makes the two tabs hard to tell apart.", fullTitle(e.same))).
			FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
	}, func() {
		ui.Spacer()
		back = textButton("Change suffix", outlineButton, nil).Clicked()
		use = textButton("Use anyway", primaryButton, nil).Clicked()
	})
	if use {
		e.apply(strings.TrimSpace(e.text.Text()))
	} else if back || dismissed || closed {
		e.same = nil
	}
}
