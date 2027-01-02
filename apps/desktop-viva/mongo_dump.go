package main

import (
	"cmp"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// mongoCatalog is what a database, or a dump of some, has.
type mongoCatalog struct {
	Source      string            `json:"sourceRef"`
	Databases   []string          `json:"databases"`
	Collections []mongoCollection `json:"collections"`
}

type mongoCollection struct {
	Database  string `json:"database"`
	Name      string `json:"name"`
	Kind      string `json:"kind"`
	Documents *int   `json:"documents"`
	Indexes   int    `json:"indexes"`
}

type mongoDumpProgress struct {
	Phase      string `json:"phase"`
	Collection string `json:"collection"`
	Done       int    `json:"collectionsDone"`
	Total      int    `json:"collectionsTotal"`
	Read       int    `json:"documentsRead"`
	Written    int    `json:"documentsWritten"`
	Failed     int    `json:"documentsFailed"`
	Indexes    int    `json:"indexesCreated"`
}

const (
	dumpArchive   = "archive"
	dumpDirectory = "directory"
)

// mongoDump is the dialog that writes a database to a dump, or reads one back.
type mongoDump struct {
	open      bool
	restoring bool
	at        target
	step      int // to configure, to confirm, and to run
	format    string
	gzip      bool
	path      string // of the dump
	loading   bool
	asks      int
	failure   string
	catalog   *mongoCatalog

	source  string // the database in the dump
	into    string // the one it goes to
	entries []mongoCollection
	picked  []bool
	drop    bool
	options bool
	indexes bool
	stop    bool
	check   bool
	batch   string

	task     *backgroundTask
	progress mongoDumpProgress
	text     ui.TextSelectionState
}

func (w *workspace) dumpMongo(at target, restoring bool) {
	d := &w.mongo.dump
	d.release(w)
	*d = mongoDump{open: true, restoring: restoring, at: at, format: dumpArchive, into: at.Database, options: true, indexes: true, stop: true, batch: "500", asks: d.asks + 1}
	if !restoring {
		d.read(w, "mongo.dumpCatalog", at)
	}
}

// release lets the core forget a dump that was read.
func (d *mongoDump) release(w *workspace) {
	if d.catalog == nil || d.catalog.Source == "" {
		return
	}
	source := map[string]string{"source": d.catalog.Source}
	d.catalog = nil
	w.background.run(func() func() {
		_ = w.core.call("mongo.releaseDump", source, new(bool)) // it goes with the process otherwise
		return func() {}
	})
}

// read asks for the collections there are.
func (d *mongoDump) read(w *workspace, method string, request any) {
	d.release(w)
	d.catalog, d.entries, d.picked, d.failure, d.loading = nil, nil, nil, "", true
	d.asks++
	asks := d.asks
	w.background.run(func() func() {
		catalog := new(mongoCatalog)
		err := w.core.call(method, request, catalog)
		return func() {
			if d.asks != asks || !d.open {
				late := &mongoDump{catalog: catalog}
				late.release(w)
				return
			}
			if d.loading = false; err != nil {
				d.failure = err.Error()
				return
			}
			d.catalog = catalog
			d.take("")
			if len(catalog.Databases) == 1 {
				d.take(catalog.Databases[0])
			}
		}
	})
}

// take chooses the database of the dump, with all of its collections.
func (d *mongoDump) take(database string) {
	d.source, d.entries = database, nil
	for _, entry := range d.catalog.Collections {
		if entry.Database == database {
			d.entries = append(d.entries, entry)
		}
	}
	d.picked = slices.Repeat([]bool{true}, len(d.entries))
}

func (d *mongoDump) chosen() []string {
	names := []string{}
	for i, entry := range d.entries {
		if d.picked[i] {
			names = append(names, entry.Name)
		}
	}
	return names
}

func (d *mongoDump) ready() bool {
	return d.catalog != nil && !d.loading && d.path != "" && (len(d.entries) == 0 || len(d.chosen()) > 0) &&
		(!d.restoring || strings.TrimSpace(d.into) != "" && (d.source != "" || len(d.catalog.Databases) == 0))
}

// choose asks for the file or the folder of the dump.
func (d *mongoDump) choose(w *workspace) {
	var path string
	var err error
	switch {
	case d.format == dumpDirectory:
		if path, err = app.OpenDirectory(app.OpenDirectoryOptions{}); err == nil && path != "" && !d.restoring {
			path = filepath.Join(path, safeFileName(d.at.Database)+"-dump")
		}
	case d.restoring:
		var paths []string
		if paths, err = app.OpenFiles(app.OpenFileOptions{}); len(paths) > 0 {
			path = paths[0]
		}
	default:
		name, extension := safeFileName(d.at.Database)+".archive", "archive"
		if d.gzip {
			name, extension = name+".gz", "gz"
		}
		path, err = app.SaveFile(app.SaveFileOptions{SuggestedName: name, DefaultExtension: extension, Filters: []app.FileFilter{{Name: "MongoDB archive", Pattern: "*." + extension}}})
	}
	if err != nil || path == "" {
		w.reportPicker(err)
		return
	}
	d.path = path
	if d.restoring {
		d.release(w)
		d.catalog, d.entries, d.picked, d.failure = nil, nil, nil, ""
	}
}

func (d *mongoDump) start(w *workspace) {
	if !d.restoring {
		request := struct {
			target
			ID          string   `json:"taskId"`
			Path        string   `json:"filePath"`
			Format      string   `json:"format"`
			Gzip        bool     `json:"gzip"`
			Collections []string `json:"collections"`
		}{d.at, "", d.path, d.format, d.gzip, d.chosen()}
		d.run(w, "mongo.dump", trf("Dump: %s", d.at.Database), d.path, request, func() {})
		return
	}
	at := target{ConnectionID: d.at.ConnectionID, Database: strings.TrimSpace(d.into)}
	names := d.chosen()
	request := struct {
		target
		ID          string   `json:"taskId"`
		SourceDB    string   `json:"sourceDatabase"`
		Source      string   `json:"sourceRef"`
		Collections []string `json:"collections"`
		Drop        bool     `json:"dropExisting"`
		Options     bool     `json:"restoreOptions"`
		Indexes     bool     `json:"restoreIndexes"`
		Stop        bool     `json:"stopOnError"`
		Check       bool     `json:"objcheck"`
		Batch       int      `json:"batchSize"`
	}{at, "", d.source, d.catalog.Source, names, d.drop, d.options, d.indexes, d.stop, d.check, typedNumber(d.batch, 100, 5000, 500)}
	about := fmt.Sprintf("RESTORE %s INTO %s: %s", quoted(d.source), quoted(at.Database), strings.Join(names, ", "))
	if d.drop {
		about = "DROP selected collections; " + about
	}
	w.gate.ask(w, at, "MongoDB Database Restore", about, func() {
		d.run(w, "mongo.restore", trf("Restore: %s", at.Database), "", request, func() {
			w.metadata.forget(at.ConnectionID)
			w.sidebar.schemaChanged(target{ConnectionID: at.ConnectionID})
			for _, name := range names {
				w.documentsChanged(at, name)
			}
		})
	})
}

func (d *mongoDump) run(w *workspace, method, title, path string, request any, then func()) {
	d.step, d.progress = 2, mongoDumpProgress{Phase: "preparing"}
	task := &backgroundTask{icon: lucide.DatabaseBackup, title: title, path: path}
	d.task = task
	runTask(w, task, method, request, func(progress mongoDumpProgress) {
		if d.task == task {
			d.progress = progress
		}
		task.object, task.counts = progress.Collection, trf("%s documents", grouped(progress.Read))
		if progress.Total > 0 {
			task.share = float32(progress.Done) / float32(progress.Total)
		}
	}, func() {
		task.object = ""
		then()
		switch {
		case d.task == task && d.open: // it tells how it went
		case task.state == taskDone:
			w.toast(trf("%s completed", title))
		case task.state == taskFailed:
			w.toaster.Show(trf("%s failed: %s", title, task.failure), "", ui.ToastError)
		}
	})
}

func (d *mongoDump) declare(w *workspace) {
	if !d.open {
		return
	}
	title, act := "MongoDB Database Dump", "Start dump"
	if d.restoring {
		title, act = "MongoDB Database Restore", "Start restore"
	}
	running := d.task != nil && d.task.running()
	hidden, closed := workDialog{title: title, icon: lucide.DatabaseBackup, width: 860, busy: false, page: d.step, compact: true}.declare(func() {
		ui.Row().FillWidth().PadBottom(8).DrawOver(drawLowerEdge).Children(func() {
			ui.Text(w.connectionName(d.at.ConnectionID) + " / " + d.at.Database).FontSize(14).Weight(gfx.WeightMedium).Ellipsis()
		})
		switch d.step {
		case 0:
			d.declareForm(w)
		case 1:
			d.declareReview()
		default:
			d.declareRun()
		}
		if d.failure != "" {
			d.declareFailure()
		}
	}, func() {
		ui.Spacer()
		if running {
			if enabled(wizardButton("Cancel task", dangerButton, lucide.Square), !d.task.cancelling).Clicked() {
				d.task.cancel()
			}
			return
		}
		if wizardButton("Close", outlineButton, lucide.X).Clicked() {
			d.close(w)
		}
		if d.step > 0 && wizardButton("Back", outlineButton, lucide.ArrowLeft).Clicked() {
			d.step = 0
		}
		if d.step == 0 && enabled(wizardButton("Review", primaryButton, lucide.ArrowRight), d.ready()).Clicked() {
			d.step = 1
		}
		if d.step == 1 && wizardButton(act, primaryButton, lucide.Play).Clicked() {
			ui.After(func() { d.start(w) })
		}
	})
	if hidden || closed {
		d.close(w)
	}
}

// close puts the dialog away. A task that runs goes on in the list of tasks.
func (d *mongoDump) close(w *workspace) {
	d.open = false
	if d.task == nil || !d.task.running() {
		d.release(w)
	}
}

func (d *mongoDump) declareForm(w *workspace) {
	format, gzip := d.format, d.gzip
	ui.Row().FillWidth().Gap(12).Items(ui.End).Children(func() {
		titled("Format", func() {
			names := map[string]string{dumpArchive: "MongoDB archive", dumpDirectory: "MongoDB dump directory"}
			ui.Select(&d.format, []string{dumpArchive, dumpDirectory}, func(f string) string { return tr(names[f]) }).Label(tr("Format")).Height(32)
		}).Basis(0).Grow(1).Items(ui.Start)
		ui.Row().Basis(0).Grow(1).Height(32).Items(ui.Center).Children(func() { checkLine(&d.gzip, "Gzip") })
	})
	if (format != d.format || gzip != d.gzip) && !d.loading {
		d.path = ""
		if d.restoring {
			d.release(w)
			d.catalog, d.entries, d.picked = nil, nil, nil
		}
	}
	label := "Destination"
	if d.restoring {
		label = "Backup source"
	}
	titled(label, func() {
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			ui.Row().Basis(0).Grow(1).Children(func() {
				if d.restoring {
					ui.Text(cmp.Or(d.path, tr("No file selected"))).FontSize(12).Color(ink).Ellipsis()
				} else {
					shownValue(cmp.Or(d.path, tr("No file selected")))
				}
			})
			if d.restoring {
				if enabled(textButton("Select File", outlineButton, &lucide.FolderOpen), !d.loading).Clicked() {
					ui.After(func() { d.choose(w) })
				}
				if enabled(textButton("Read backup", primaryButton, &lucide.Play), d.path != "" && !d.loading).Clicked() {
					ui.After(func() {
						d.read(w, "mongo.openDump", map[string]any{"path": d.path, "format": d.format, "gzip": d.gzip})
					})
				}
			} else if squareButton(tr("Choose destination"), lucide.FolderOpen).Clicked() {
				ui.After(func() { d.choose(w) })
			}
		})
	})
	if d.restoring {
		ui.Row().FillWidth().Gap(12).Children(func() {
			titled("Source database", func() {
				var names []string
				if d.catalog != nil {
					names = d.catalog.Databases
				}
				chosen := d.source
				ui.Select(&chosen, names, func(name string) string { return name }).Label(tr("Source database")).FillWidth().Height(32).Disabled(len(names) == 0)
				if chosen != d.source {
					d.take(chosen)
				}
			}).Basis(0).Grow(1)
			titled("Target database", func() { ui.TextField(&d.into, tr("Target database"), "").FillWidth().Height(32) }).Basis(0).Grow(1)
		})
	}
	if d.loading {
		note := "Loading collections..."
		if d.restoring {
			note = "Reading backup..."
		}
		smallText(tr(note))
	}
	if d.catalog != nil {
		d.declareCollections()
	}
	if d.restoring {
		rule()
		checkLine(&d.drop, "Drop selected target collections before restoring")
		ui.Row().FillWidth().Gap(12).Children(func() {
			ui.Column().Basis(0).Grow(1).Gap(12).Children(func() {
				checkLine(&d.options, "Restore collection options")
				checkLine(&d.stop, "Stop on write errors")
			})
			ui.Column().Basis(0).Grow(1).Gap(12).Children(func() {
				checkLine(&d.indexes, "Restore indexes")
				checkLine(&d.check, "Check BSON documents before insertion (objcheck)")
			})
		})
		ui.Row().Gap(8).Items(ui.Center).Children(func() {
			fieldLabel(tr("Batch size"))
			ui.TextField(&d.batch, tr("Batch size"), "").Width(96).Height(32)
		})
	}
}

func (d *mongoDump) declareCollections() {
	smallText(trf("%d collections selected", len(d.chosen())))
	// Lines between the rows and none at the sides, as the table of the web client.
	ui.Column().FillWidth().DrawOver(drawLowerEdge).Children(func() {
		line := func(name, kind, documents, indexes string, weight float32, tick func()) {
			ui.Row().FillWidth().Height(34).PadX(8).Gap(8).Items(ui.Center).Draw(func(c *ui.DrawContext) {
				top := c.Rect
				top.Height = 1
				c.Canvas.Fill(top, hairline)
			}).Children(func() {
				tick()
				ui.Text(name).FontSize(12).Weight(weight).Ellipsis().Basis(0).Grow(2)
				ui.Text(kind).FontSize(12).Weight(weight).Ellipsis().Basis(0).Grow(1)
				ui.Row().Width(100).Justify(ui.End).Children(func() { ui.Text(documents).FontSize(12).Weight(weight) })
				ui.Row().Width(70).Justify(ui.End).Children(func() { ui.Text(indexes).FontSize(12).Weight(weight) })
			})
		}
		line(tr("Collection"), tr("Type"), tr("Documents"), tr("Indexes"), gfx.WeightBold, func() {
			all := len(d.picked) > 0 && !slices.Contains(d.picked, false)
			if nativeTick(&all, tr("Select all collections")).Changed() {
				for i := range d.picked {
					d.picked[i] = all
				}
			}
		})
		ui.Scroll().FillWidth().MaxHeight(238).Lazy().Children(func() {
			for i, entry := range d.entries {
				documents := "-"
				if entry.Documents != nil {
					documents = grouped(*entry.Documents)
				}
				ui.KeyInt(i)
				line(entry.Name, entry.Kind, documents, fmt.Sprint(entry.Indexes), gfx.WeightRegular, func() { nativeTick(&d.picked[i], entry.Name) })
			}
		})
		if len(d.entries) == 0 {
			ui.Row().FillWidth().Pad(16).Justify(ui.Center).Children(func() { smallText(tr("No collections")) })
		}
	})
}

// nativeTick ticks a row of the table.
func nativeTick(value *bool, name string) ui.Box {
	return ui.ToggleBase(value, name).Row().Size(16, 16).Shrink(0).Focus(focusLook()).Children(func() { nativeBox(*value) })
}

// declareFailure is what went wrong, marked at its side as in the web client.
func (d *mongoDump) declareFailure() {
	ui.TextSelectionArea(&d.text).FillWidth().PadLeft(14).Draw(func(c *ui.DrawContext) {
		bar := c.Rect
		bar.Width = 2
		c.Canvas.Fill(bar, danger)
	}).Children(func() {
		ui.Wrap(said(d.failure)).FontSize(12).LineHeight(16).Color(danger).FillWidth()
	})
}

func (d *mongoDump) declareReview() {
	names := d.chosen()
	message := trf("Dump %d collections from %s.", len(names), d.at.Database)
	if d.restoring {
		message = trf("Restore %d collections into %s.", len(names), strings.TrimSpace(d.into))
	}
	ui.Wrap(message).FontSize(14).LineHeight(20).FillWidth()
	if d.restoring {
		about, color := "Documents will be appended to existing collections.", mutedInk
		if d.drop {
			about, color = "The selected target collections will be deleted and recreated.", danger
		}
		ui.Wrap(tr(about)).FontSize(14).LineHeight(20).Color(color).FillWidth()
	}
	ui.Scroll().FillWidth().MaxHeight(224).Pad(8).Gap(8).Radius(6).Border(1, hairline).Children(func() {
		for i, name := range names {
			ui.KeyInt(i)
			ui.Text(name).FontSize(12).Ellipsis()
		}
	})
	if !d.restoring {
		smallText(d.path)
	}
}

var dumpPhases = map[string]string{
	"preparing": "Preparing", "validating": "Validating backup", "data": "Collection data", "indexes": "Restoring indexes", "views": "Restoring views",
	"archive": "Writing backup", "done": "Finished",
}

func (d *mongoDump) declareRun() {
	p, task := d.progress, d.task
	ui.Row().Gap(8).Items(ui.Center).Children(func() {
		state := map[taskState]string{taskDone: "Completed", taskCancelled: "Cancelled", taskFailed: "Failed"}[task.state]
		if task.running() {
			turning(16, primaryInk)
			state = cmp.Or(dumpPhases[p.Phase], "Preparing")
		}
		ui.Text(tr(state)).FontSize(14).Weight(gfx.WeightMedium)
	})
	if task.running() {
		smallText(p.Collection)
	}
	share := float32(p.Done) / float32(max(p.Total, 1))
	progressBar(share, primaryInk, 8)
	smallText(trf("Collections: %d / %d", p.Done, p.Total))
	panel().Gap(8).Children(func() {
		count := func(name string, count int) {
			ui.Row().FillWidth().Children(func() {
				ui.Text(tr(name)).FontSize(12)
				ui.Spacer()
				ui.Text(grouped(count)).FontSize(12)
			})
		}
		count("Documents read", p.Read)
		if d.restoring {
			count("Documents restored", p.Written)
		}
		count("Failed documents", p.Failed)
		if d.restoring {
			count("Indexes restored", p.Indexes)
		}
	})
	if task.state == taskFailed {
		failureLine(task.failure, &d.text)
	}
	if task.running() {
		ui.Canvas().RequestFrameIn(100 * time.Millisecond)
	}
}
