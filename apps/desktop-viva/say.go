package main

import (
	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datepicker"

	"github.com/t8y2/dbx/apps/desktop-viva/language"
)

// A text is written in English and shown in the language of the user. Everything the user
// does not read, such as what is compared or stored, stays English: put tr where a text is
// shown, and never around a name, a value, SQL or what a server says.

// tr is a text of the client in the language in use.
func tr(english string) string { return language.Text(english) }

// trf is fmt.Sprintf with such a text. Its values may come in another order.
func trf(english string, values ...any) string { return language.Format(english, values...) }

// trIn is tr for a word with several meanings. path is where the web client's locale files
// have the one that is meant, such as "diagram.tableMode".
func trIn(path, english string) string { return language.In(path, english) }

// wider is how much more room these texts take than in English, for a bar that folds away its
// names at a width that is right in English. It is less than nothing in Chinese.
func wider(texts ...string) float32 {
	if language.Code() == "en" {
		return 0
	}
	canvas, style := ui.Canvas(), gfx.TextStyle{Size: 12, Weight: gfx.WeightMedium}
	more := float32(0)
	for _, text := range texts {
		more += canvas.TextWidthStyle(tr(text), style) - canvas.TextWidthStyle(text, style)
	}
	return more
}

// textMenu are the words of the menu of a text field, which Viva shows.
var textMenu app.TextMenuLabels

// calendarWords are those of Viva's date picker. Give them to it before each View, as the
// language can change.
func calendarWords() datepicker.Labels {
	words := language.Calendar()
	return datepicker.Labels{Months: words.Months, Weekdays: words.Weekdays, Title: words.Title, Previous: tr("Previous month"), Next: tr("Next month")}
}

// speak switches the language. Do it between paints: with ui.After, or before the first one.
func speak(code string) error {
	if err := language.Use(code); err != nil {
		return err
	}
	app.SetTextLanguage(code)
	textMenu = app.TextMenuLabels{Cut: tr("Cut"), Copy: tr("Copy"), Paste: tr("Paste"), SelectAll: tr("Select All")}
	themeRevision++ // what is painted once and kept has texts too
	return nil
}

// useLanguage takes up the language the user chose in any client, or that of the system.
func (w *workspace) useLanguage() error {
	var stored struct {
		Locale string `json:"locale"`
	}
	err := w.core.call("appearance.load", struct{}{}, &stored)
	if !language.Has(stored.Locale) {
		stored.Locale = language.Of(app.PreferredLanguages())
	}
	if failure := speak(stored.Locale); failure != nil {
		return failure
	}
	return err
}

// setLanguage switches after this paint and keeps the choice.
func (w *workspace) setLanguage(code string) {
	ui.After(func() { w.report(speak(code)) })
	w.background.run(func() func() {
		err := w.core.call("appearance.update", map[string]string{"locale": code}, new(any))
		return func() { w.report(err) }
	})
}
