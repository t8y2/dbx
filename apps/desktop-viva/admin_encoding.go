package main

import (
	"github.com/vivaui/viva/ui"
)

// ownMysql reports whether a connection is to MySQL itself and not to a server that only
// speaks as it does. Those do not all have its routines and triggers.
func (w *workspace) ownMysql(at target) bool {
	connection := w.connection(at.ConnectionID)
	return connection != nil && connection.DatabaseType == "mysql" &&
		(connection.DriverProfile == "" || connection.DriverProfile == "mysql" || connection.DriverProfile == "custom_mysql")
}

// databaseEncoding is how a database of MySQL writes text.
type databaseEncoding struct {
	Charset   string `json:"charset"`
	Collation string `json:"collation"`
}

// encodingForm changes the character set and the collation of a database of MySQL, which
// new tables have then.
type encodingForm struct {
	open     bool
	at       target
	charsets tableChoices
	encoding databaseEncoding
	written  databaseEncoding // what sql is for
	loads    int              // tells the reply of the last load or statement from one it replaced
	loading  bool
	sql      string
	failure  string
	preview  sqlPreview
}

func (f *encodingForm) show(w *workspace, at target) {
	*f = encodingForm{open: true, at: at, loading: true, loads: f.loads + 1}
	load := f.loads
	w.background.run(func() func() {
		info := new(structureInfo)
		var encoding databaseEncoding
		err := w.core.call("admin.databaseEncoding", at, &encoding)
		if err == nil {
			err = w.core.call("table.newStructure", at, info)
		}
		return func() {
			if f.loads != load {
				return
			}
			f.loading = false
			if err != nil {
				f.open = false
				w.reportOperation(err)
				return
			}
			f.charsets, f.encoding = info.Choices, encoding
		}
	})
}

func (f *encodingForm) write(w *workspace) {
	f.loads++
	load, at, encoding := f.loads, f.at, f.encoding
	f.written, f.sql, f.failure = encoding, "", ""
	w.background.run(func() func() {
		var sql string
		err := w.core.call("admin.statement", struct {
			target
			Change    string `json:"change"`
			Name      string `json:"name"`
			Value     string `json:"value"`
			Collation string `json:"collation"`
		}{at, "encodeDatabase", at.Database, encoding.Charset, encoding.Collation}, &sql)
		return func() {
			if f.loads != load {
				return
			}
			if err != nil {
				f.failure = err.Error()
				return
			}
			f.sql = sql
			f.preview.show(dialectFor(w.databaseType(at)), sql)
		}
	})
}

func (f *encodingForm) declare(w *workspace) {
	if !f.open {
		return
	}
	if !f.loading && f.encoding != f.written {
		f.write(w)
	}
	ui.Key("encoding form")
	cancel, agreed := false, false
	dismissed, closed := dialog{title: trf(`Edit Database Properties: "%s"`, f.at.Database), width: 460, fills: true}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Column().FillWidth().Gap(6).Children(func() {
				formLabel("Character set")
				if ui.Select(&f.encoding.Charset, withChoice(f.charsets.charsets(), f.encoding.Charset), nil).Label(tr("Character set")).FillWidth().Height(36).Disabled(f.loading).Changed() {
					f.encoding.Collation = ""
					if all := f.charsets.collations(f.encoding.Charset); len(all) > 0 {
						f.encoding.Collation = all[0]
					}
				}
			})
			ui.Column().FillWidth().Gap(6).Children(func() {
				formLabel("Collation")
				ui.Select(&f.encoding.Collation, withChoice(f.charsets.collations(f.encoding.Charset), f.encoding.Collation), nil).Label(tr("Collation")).FillWidth().Height(36).Disabled(f.loading)
			})
			if f.sql != "" {
				f.preview.declareText(true, 112)
			}
			if f.failure != "" {
				ui.Wrap(f.failure).FontSize(12).LineHeight(16).Color(danger).FillWidth()
			}
		})
	}, func() {
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		agreed = enabled(textButton(tr("Execute"), primaryButton, nil), f.sql != "" && f.encoding == f.written).Clicked()
	})
	switch {
	case agreed:
		ui.After(func() {
			w.runChange(changeQuestion{at: f.at, source: fromSidebar, subject: f.at.Database, statements: []string{f.sql}, done: w.changed(trf(`Database "%s" properties updated`, f.at.Database), func() {
				f.open = false
				w.databasesChanged(f.at.ConnectionID)
			})})
		})
	case cancel || dismissed || closed:
		f.open = false
	}
}

// withChoice are the choices with the one there is now, which the server may not list.
func withChoice(choices []string, now string) []string {
	for _, choice := range choices {
		if choice == now {
			return choices
		}
	}
	return append([]string{now}, choices...)
}
