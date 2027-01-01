package main

import (
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/codeeditor"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// scriptPreview is the start of an SQL file; see sql_file.rs.
type scriptPreview struct {
	Text          string `json:"text"`
	Truncated     bool   `json:"truncated"`
	Size          int64  `json:"size"`
	NamesDatabase bool   `json:"namesDatabase"`
}

type scriptRequest struct {
	ExecutionID     string `json:"executionId"`
	ConnectionID    string `json:"connectionId"`
	Database        string `json:"database"`
	Schema          string `json:"schema,omitempty"`
	Path            string `json:"filePath"`
	Encoding        string `json:"encoding"`
	ContinueOnError bool   `json:"continueOnError"`
	SkipConstraints bool   `json:"skipRelationalConstraints"`
	FailureLog      bool   `json:"failureLogEnabled"`
}

// sqlFileRun is the dialog that runs an SQL file (SqlFileExecutionDialog.vue).
type sqlFileRun struct {
	open  bool
	place placeFields

	path, encoding string
	read           [2]string // the path and the encoding the preview is of
	reads          int
	reading        bool
	file           *scriptPreview
	view           *codeeditor.Editor // shows the preview
	style          components.CodeEditorStyle
	highlight      highlighter
	failure        string
	failed         ui.TextSelectionState

	goOn, skipConstraints, closes bool

	run  *scriptRun // the last one
	runs int
}

// runSQLFile opens the dialog on a place, with a file when there is one already.
func (w *workspace) runSQLFile(at target, path string) {
	d := &w.script
	*d = sqlFileRun{open: true, place: placeFields{at: at, loads: d.place.loads}, path: path, encoding: "auto", goOn: true, reads: d.reads}
	d.place.load(w, func() {})
	d.follow(w)
}

// follow reads the start of the file again when it, or its encoding, is another one.
func (d *sqlFileRun) follow(w *workspace) {
	if d.path == "" || d.read == [2]string{d.path, d.encoding} {
		return
	}
	d.reads++
	d.read, d.reading, d.failure, d.run = [2]string{d.path, d.encoding}, true, "", nil
	read, path, encoding := d.reads, d.path, d.encoding
	w.background.run(func() func() {
		var file scriptPreview
		err := w.core.call("sqlFile.preview", struct {
			Path     string `json:"filePath"`
			Encoding string `json:"encoding"`
		}{path, encoding}, &file)
		return func() {
			if d.reads != read {
				return
			}
			if d.reading = false; err != nil {
				d.file, d.failure = nil, err.Error()
				return
			}
			d.file = &file
			d.view = codeeditor.New(textedit.NewEditor(file.Text))
			d.view.Document.SetSelection(textedit.Range{})
			d.view.Snapshot = components.CodeEditorSnapshot{
				Style: &d.style, Gutter: &components.CodeEditorGutter{LineNumberPadding: 8}, FontSize: 12, LineNumbers: true, ReadOnly: true,
				HighlightLine: d.highlight.line, ScrollbarID: codeeditor.Shown, HorizontalScrollbarID: codeeditor.Shown,
			}
		}
	})
}

func (d *sqlFileRun) ready() bool {
	return d.file != nil && !d.reading && !d.place.loading && d.place.failure == "" && d.place.at.ConnectionID != "" &&
		(d.place.at.Database != "" || d.file.NamesDatabase) && !d.running()
}

func (d *sqlFileRun) running() bool { return d.run != nil && d.run.task.running() }

func (d *sqlFileRun) choose() (string, error) {
	paths, err := app.OpenFiles(app.OpenFileOptions{Title: "Select SQL file", Filters: []app.FileFilter{{Name: "SQL", Pattern: "*.sql;*.txt;*.sql.gz;*.nb3"}}})
	if err != nil || len(paths) == 0 {
		return "", err
	}
	return paths[0], nil
}

// canSkipConstraints reports whether the core knows how to put the constraints of a
// database aside.
func canSkipConstraints(c *connection) bool {
	return c != nil && slices.Contains([]string{"postgres", "gaussdb", "opengauss", "mysql", "sqlserver"}, c.DatabaseType)
}

func (w *workspace) declareScript() {
	d := &w.script
	if !d.open {
		return
	}
	frame := workDialog{title: "Execute SQL File", icon: lucide.FileCode, width: 860, compact: true, focus: dialogPart("sql file", "cancel"), page: d.runs, follow: d.runs > 0}
	_, closed := frame.declare(func() { d.declare(w) }, func() {
		ui.Spacer()
		if d.running() {
			closed := workButton("Run in background", outlineButton, nil).Hit(frame.focus, tr("Run in background"))
			d.open = !closed.Clicked()
			label := "Cancel"
			if d.run.task.cancelling {
				label = "Cancelling..."
			}
			if enabled(workButton(label, dangerButton, &lucide.X), !d.run.task.cancelling).Clicked() {
				d.run.task.cancel()
			}
			return
		}
		d.open = !workButton("Close", outlineButton, nil).Hit(frame.focus, tr("Close")).Clicked()
		if enabled(workButton("Execute", primaryButton, &lucide.Play), d.ready()).Clicked() {
			ui.After(func() { d.start(w) })
		}
	})
	if closed {
		d.open = false // the list of background tasks still has it
	}
	d.follow(w)
	d.place.follow(w, func() {})
}

func (d *sqlFileRun) declare(w *workspace) {
	dialogSection("File", func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Row().FillWidth().Gap(8).Children(func() {
				ui.TextField(&d.path, tr("SQL file"), tr("Select SQL file")).Mono().Basis(0).Grow(1).Height(32).Disabled(d.running())
				if enabled(wizardButton("Browse", outlineButton, lucide.FolderOpen), !d.running()).Clicked() {
					ui.After(func() {
						path, err := d.choose()
						if err != nil {
							w.reportPicker(err)
							return
						}
						d.path = path
						d.follow(w)
					})
				}
			})
			titled(tr("Encoding"), func() {
				fitting("Encoding", &d.encoding, textEncodings, func(encoding string) string { return tr(encodingName(encoding)) }).Disabled(d.running())
				smallText(tr("A byte order mark (BOM), if present, takes precedence."))
			})
			if d.failure != "" {
				failureLine(d.failure, &d.failed)
			} else if d.file != nil {
				d.declarePreview(w)
			}
		})
	})
	dialogSection("Target", func() { d.declareTarget(w) })
	dialogSection("Options", func() {
		ui.Column().Gap(10).Children(func() {
			smallCheck(&d.goOn, trIn("sqlFile.continueOnError", "Continue on error")).Disabled(d.running())
			if canSkipConstraints(w.connection(d.place.at.ConnectionID)) {
				smallCheck(&d.skipConstraints, "Temporarily disable relational constraints during import").Disabled(d.running())
			}
			smallCheck(&d.closes, "Close dialog on completion").Disabled(d.running())
		})
	})
	if d.run != nil {
		d.run.declare()
	}
}

// dialogSection is a part of the dialog under its name.
func dialogSection(name string, body func()) {
	ui.Column().FillWidth().Gap(12).Children(func() {
		ui.Text(strings.ToUpper(tr(name))).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(mutedInk)
		body()
	})
}

func (d *sqlFileRun) declareTarget(w *workspace) {
	at := &d.place.at
	ui.Row().FillWidth().Gap(12).Children(func() {
		third("Connection", func() { w.connectionChoice(tr("Connection"), &at.ConnectionID, (*connection).hasTables) })
		third("Database", func() { choice(tr("Database"), "Select database", &at.Database, d.place.databases, itself) })
	})
	if len(d.place.schemas) > 0 {
		ui.Row().FillWidth().Gap(12).Children(func() {
			third("Schema", func() {
				choice(tr("Schema"), "Select schema", &at.Schema, append([]string{""}, d.place.schemas...), func(name string) string {
					if name == "" {
						return tr("Connection default")
					}
					return name
				})
			})
			ui.Slot().Basis(0).Grow(1)
		})
	}
	if d.place.failure != "" {
		ui.Wrap(d.place.failure).FontSize(12).LineHeight(16).Color(danger).FillWidth()
	}
}

const scriptLineHeight = 20

func (d *sqlFileRun) declarePreview(w *workspace) {
	kind := ""
	if c := w.connection(d.place.at.ConnectionID); c != nil {
		kind = c.DatabaseType
	}
	d.highlight.update(dialectFor(kind), d.file.Text)
	d.style = codeStyle
	d.style.ScrollPastEnd, d.style.CurrentLine, d.style.LineHeight, d.style.TextInset = false, ui.Color{}, scriptLineHeight, 12
	d.style.Background = raised
	lines := strings.Count(d.file.Text, "\n") + 1
	most := min(ui.PageBounds().Height*0.46, 420)
	ui.Column().FillWidth().Radius(6).Border(1, hairline).Children(func() {
		ui.Row().FillWidth().Height(32).PadX(12).Gap(8).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
			ui.Icon(lucide.FileCode).Size(14, 14).Color(mutedInk)
			ui.Text(filepath.Base(d.read[0])).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis().Basis(0).Grow(1)
			about := "Previewing %d lines"
			if d.file.Truncated {
				about = "Previewing first %d lines"
			}
			smallText(trf(about, lines))
			ui.Slot().Size(1, 12).Background(hairline)
			smallText(fileSize(d.file.Size))
		})
		ui.Column().FillWidth().Height(max(224, min(float32(lines)*scriptLineHeight+24, most))).PadY(12).Children(func() {
			codeeditor.View("SQL file", d.view).Fill()
		})
	})
}

// fileSize is a number of bytes in the units of the web client.
func fileSize(bytes int64) string {
	if bytes < 1024 {
		return trf("%d B", bytes)
	}
	value, unit := float64(bytes)/1024, "KB"
	for _, larger := range []string{"MB", "GB"} {
		if value < 1024 {
			break
		}
		value, unit = value/1024, larger
	}
	if value >= 10 {
		return fmt.Sprintf("%.1f %s", value, unit)
	}
	return fmt.Sprintf("%.2f %s", value, unit)
}

// start runs the file once the user has agreed to what there is to agree to. The file may
// be longer than its preview, so a production database is always asked about.
func (d *sqlFileRun) start(w *workspace) {
	if !d.ready() {
		return
	}
	at := d.place.at
	request := scriptRequest{
		ExecutionID: fmt.Sprintf("viva-%d", time.Now().UnixNano()), ConnectionID: at.ConnectionID, Database: at.Database, Schema: at.Schema,
		Path: d.read[0], Encoding: d.encoding, ContinueOnError: d.goOn,
		SkipConstraints: d.skipConstraints && canSkipConstraints(w.connection(at.ConnectionID)),
	}
	w.gate.ask(w, at, "SQL file execution", d.file.Text, func() {
		name := filepath.Base(request.Path)
		run := &scriptRun{name: name, progress: scriptProgress{Status: "started", Total: d.file.Size}}
		run.task = &backgroundTask{icon: lucide.FileCode2, title: trf("SQL file: %s", name)}
		d.run = run
		d.runs++
		runTask(w, run.task, "sqlFile.run", request, run.hear, func() {
			w.tablesChanged(at)
			run.finish(w)
			if d.run == run && d.closes && run.task.state == taskDone {
				d.open = false
			}
		})
	})
}
