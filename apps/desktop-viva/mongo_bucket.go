package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"mime"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// storedFile is a file in a bucket of GridFS.
type storedFile struct {
	ID       string          `json:"id"`
	Name     string          `json:"filename"`
	Length   int64           `json:"length"`
	Chunk    int64           `json:"chunkSize"`
	Uploaded string          `json:"uploadDate"`
	Metadata json.RawMessage `json:"metadata"`
	MD5      string          `json:"md5"`
	Type     string          `json:"contentType"`
	Aliases  []string        `json:"aliases"`
}

func (f *storedFile) title() string { return cmp.Or(f.Name, f.ID) }

// uploaded is the time in the zone of the user, as the web client has it.
func (f *storedFile) uploaded() string {
	if at, err := time.Parse(time.RFC3339, f.Uploaded); err == nil {
		return at.Local().Format("2006-01-02 15:04:05")
	}
	return cmp.Or(strings.TrimSpace(f.Uploaded), "-")
}

// bucketPage lists the files of a bucket, as MongoBucketBrowser.vue. The server gives all
// of them, and the pages are only of what shows.
type bucketPage struct {
	storedPage
	bucket   string
	rows     []storedFile
	selected string
	checked  map[string]bool
	page     int
	filter   mongoFilter

	uploading, downloading, deleting bool
}

func (w *workspace) openBucket(at target, bucket string) {
	for _, tab := range w.tabs {
		if page, ok := tab.(*bucketPage); ok && page.at == at && page.bucket == bucket {
			w.activate(page)
			return
		}
	}
	w.insertTab(len(w.tabs), newBucketPage(w, at, bucket))
}

func newBucketPage(w *workspace, at target, bucket string) *bucketPage {
	return &bucketPage{storedPage: storedPage{serverPage: w.serverPage(at)}, bucket: bucket, checked: map[string]bool{}}
}

func (*bucketPage) kind() tabKind               { return bucketKind }
func (p *bucketPage) baseTitle() string         { return cmp.Or(p.title, p.bucket) }
func (*bucketPage) icon() (gfx.Icon, gfx.Color) { return lucide.Archive, cyan400 }
func (p *bucketPage) facts() [][2]string {
	return append(p.serverPage.facts()[:2], [2]string{"GridFS:", p.bucket})
}

func (p *bucketPage) snapshot() savedTab {
	state, _ := json.Marshal(storedState{Bucket: p.bucket, Find: p.find, Order: p.order, Rules: p.filter.kept(), Applied: p.filter.applied, Page: p.page})
	return savedTab{State: state}
}

// storedQuery is the conditions as the script takes them.
type storedQuery struct {
	target
	Bucket string      `json:"bucket"`
	Filter string      `json:"filter"`
	Sort   string      `json:"sort"`
	Rules  []mongoRule `json:"rules"`
}

func (p *bucketPage) query() storedQuery {
	return storedQuery{p.at, p.bucket, p.find, p.order, p.filter.applied}
}

func (p *bucketPage) load() {
	read(&p.storedPage, "mongo.files", p.query(), func(rows []storedFile) {
		p.rows = rows
		checked := map[string]bool{}
		for _, file := range rows {
			if p.checked[file.ID] {
				checked[file.ID] = true
			}
		}
		if p.checked = checked; p.chosen() == nil {
			p.selected = ""
		}
		p.page = min(p.page, p.pages()-1)
	})
}

// apply reads the files that the conditions find now, from the first on.
func (p *bucketPage) apply() {
	p.page = 0
	p.load()
}

func (p *bucketPage) pages() int { return max((len(p.rows)+prefs.PageSize-1)/prefs.PageSize, 1) }

func (p *bucketPage) chosen() *storedFile {
	if i := slices.IndexFunc(p.rows, func(f storedFile) bool { return f.ID == p.selected }); i >= 0 {
		return &p.rows[i]
	}
	return nil
}

// targets are the files to download: those that are checked, or else the chosen one.
func (p *bucketPage) targets() []storedFile {
	var files []storedFile
	for _, file := range p.rows {
		if p.checked[file.ID] {
			files = append(files, file)
		}
	}
	if file := p.chosen(); len(files) == 0 && file != nil {
		files = append(files, *file)
	}
	return files
}

const fileCheck = 38 // the width of the column with the check boxes

var fileColumns = []storedColumn{
	{"filename", "Name", 0}, {"_id", "ID", 210}, {"length", "Size", 100}, {"chunkSize", "Chunk Size", 118},
	{"uploadDate", "Upload Date", 168}, {"contentType", "Content Type", 160}, {"md5", "MD5", 250},
}

var fileFields = mongoFilterFields{
	names: []string{"_id", "filename", "contentType", "length", "chunkSize", "uploadDate", "md5"},
	label: func(name string) string {
		if i := slices.IndexFunc(fileColumns, func(c storedColumn) bool { return c.name == name }); i >= 0 {
			return fileColumns[i].label
		}
		return name
	},
}

func (p *bucketPage) declare() {
	if !p.serverPage.asked {
		p.load()
	}
	p.follow("mongo.filesQuery", p.query())
	ui.Key("bucket")
	bytes := int64(0)
	for _, file := range p.rows {
		bytes += file.Length
	}
	about := fmt.Sprintf("%d files / %s", len(p.rows), gridFSSize(bytes))
	if len(p.checked) > 0 {
		about += fmt.Sprintf(" / %d selected", len(p.checked))
	}
	if ui.Shortcut(0, "f5") {
		p.load()
	}
	ui.Column().Fill().Background(paper).Children(func() {
		ui.Column().FillWidth().Shrink(0).PadX(16).PadY(12).Gap(12).DrawOver(drawLowerEdge).Children(func() {
			declareStoredHeading(p.at.Database+"."+p.bucket, about, func() {
				if len(p.rows) > 0 {
					p.declarePaging()
				}
				p.declareCommands()
			})
			builder := func() {
				button := storedBuilderButton(len(p.filter.applied) > 0 || strings.TrimSpace(p.find) != "", p.filter.used())
				p.filter.declareButton(button, fileFields, p.apply, func() {
					p.find = ""
					p.apply()
				})
			}
			p.declareConditions(storedField{label: "find", hint: "{}", tint: whereInk, mono: true, before: builder},
				storedField{label: "sort", hint: `{"uploadDate":-1}`, tint: orderInk, mono: true}, cmp.Or(p.conditions.Preview, " "), p.apply)
		})
		p.declareBody(len(p.rows), "This bucket has no files yet. Upload one to get started.", 320, p.declareRows, p.declareFacts)
	})
}

func (p *bucketPage) declarePaging() {
	ui.Row().Gap(4).Items(ui.Center).Children(func() {
		if builderIcon("Previous Page", lucide.ChevronLeft, p.page > 0).Clicked() {
			p.page--
		}
		ui.Text(fmt.Sprintf("%d / %d", p.page+1, p.pages())).FontSize(12).Color(mutedInk)
		if builderIcon("Next Page", lucide.ChevronRight, p.page+1 < p.pages()).Clicked() {
			p.page++
		}
		sizes, size := pageSizes, prefs.PageSize
		if !slices.Contains(sizes, size) {
			sizes = append([]int{size}, sizes...)
		}
		ui.Select(&size, sizes, func(size int) string { return fmt.Sprintf("%d rows", size) }).Label("Rows per page").Width(106).Height(28).FontSize(12)
		if size != prefs.PageSize {
			p.workspace.keepPreferences(func(prefs *preferences) { prefs.PageSize = size })
			p.page = 0
		}
	})
}

func (p *bucketPage) declareCommands() {
	writes, targets := !p.workspace.readOnlyNow(p.at.ConnectionID), p.targets()
	ui.Flow().Gap(8).Items(ui.Center).Children(func() {
		if enabled(textButton("Upload File", primaryButton, &lucide.Upload), writes && !p.uploading).Clicked() {
			ui.After(p.upload)
		}
		label := "Download File"
		if len(p.checked) > 0 {
			label = "Download Selected"
		}
		if enabled(textButton(label, outlineButton, &lucide.Download), len(targets) > 0 && !p.downloading).Clicked() {
			ui.After(func() { p.download(targets) })
		}
		if enabled(textButton("Delete File", dangerButton, &lucide.Trash2), writes && p.chosen() != nil && !p.deleting).Clicked() {
			p.remove(*p.chosen())
		}
		if enabled(textButton("Refresh", outlineButton, &lucide.RefreshCcw), !p.loading).Clicked() {
			p.load()
		}
	})
}

func (p *bucketPage) declareRows() {
	least := float32(fileCheck + storedLeast)
	for _, column := range fileColumns {
		least += column.width
	}
	shown := p.rows[min(p.page*prefs.PageSize, len(p.rows)):min((p.page+1)*prefs.PageSize, len(p.rows))]
	check := func(on *bool, label string) bool {
		changed := false
		ui.Row().Width(fileCheck).Shrink(0).PadLeft(12).Items(ui.Center).Children(func() { changed = ui.Checkbox(on, label).Size(14, 14).Changed() })
		return changed
	}
	ui.Scroll().Sideways().Fill().Children(func() {
		ui.Column().FillHeight().MinWidth(least).Grow(1).Children(func() {
			column := p.declareStoredHeader(fileColumns, func() {
				all := len(p.checked) == len(p.rows)
				if check(&all, "Select all files") {
					clear(p.checked)
					for _, file := range p.rows {
						if all {
							p.checked[file.ID] = true
						}
					}
				}
			})
			if column != "" {
				p.sortBy(column)
				p.apply()
			}
			ui.KeyInt(p.page)
			ui.Scroll().Lazy().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
				for i := range shown {
					file := &shown[i]
					ui.Key(file.ID)
					row := ui.ButtonBase(file.title()).FillWidth().Items(ui.Start).Justify(ui.Start).PadY(8)
					storedLook(row, p.selected == file.ID, p.checked[file.ID])
					row.Children(func() {
						on := p.checked[file.ID]
						if check(&on, "Select "+file.title()) {
							if delete(p.checked, file.ID); on {
								p.checked[file.ID] = true
							}
						}
						p.declareFile(file)
					})
					if row.Clicked() {
						p.selected = file.ID
					}
					if row.DoubleClicked() && !p.downloading {
						ui.After(func() { p.download([]storedFile{*file}) })
					}
				}
			})
		})
	})
}

func (p *bucketPage) declareFile(file *storedFile) {
	ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
		ui.Text(file.title()).FontSize(13).LineHeight(20).Weight(gfx.WeightMedium).PadX(16).FillWidth().Ellipsis().EllipsisTooltip(true)
		if len(file.Aliases) > 0 {
			ui.Text(strings.Join(file.Aliases, ", ")).FontSize(12).LineHeight(16).Color(mutedInk).PadX(16).MarginTop(4).FillWidth().Ellipsis().EllipsisTooltip(true)
		}
	})
	for i, text := range []string{file.ID, gridFSSize(file.Length), gridFSSize(file.Chunk), file.uploaded(), cmp.Or(file.Type, "-"), cmp.Or(file.MD5, "-")} {
		ui.KeyInt(i)
		size := float32(13)
		if i == 0 || i == 5 {
			size = 12
		}
		storedCell(fileColumns[i+1], text, size, mutedInk)
	}
}

func (p *bucketPage) declareFacts() {
	file := p.chosen()
	if file == nil {
		ui.Wrap("Select a GridFS file to inspect or manage it.").FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
		return
	}
	facts := [][2]string{{"Size", gridFSSize(file.Length)}, {"Chunk Size", gridFSSize(file.Chunk)}, {"Upload Date", file.uploaded()}, {"Content Type", cmp.Or(file.Type, "-")}}
	if file.MD5 != "" {
		facts = append(facts, [2]string{"MD5", file.MD5})
	}
	storedFacts(file.title(), file.ID, facts)
	if len(file.Metadata) == 0 || string(file.Metadata) == "null" {
		return
	}
	metadata, _ := indented(string(file.Metadata)) // which the core has read
	ui.Text("Metadata").FontSize(12).LineHeight(16).Color(mutedInk).MarginTop(16)
	ui.Scroll().FillWidth().MaxHeight(176).MarginTop(4).PadX(12).PadY(8).Radius(4).Background(muted).Children(func() {
		ui.Wrap(metadata).FontSize(12).LineHeight(16).Mono().FillWidth()
	})
}

func (p *bucketPage) upload() {
	w := p.workspace
	paths, err := app.OpenFiles(app.OpenFileOptions{})
	if err != nil || len(paths) == 0 {
		w.reportPicker(err)
		return
	}
	path, id := paths[0], ""
	kind, _, _ := strings.Cut(mime.TypeByExtension(strings.ToLower(filepath.Ext(path))), ";")
	request := struct {
		target
		Bucket string `json:"bucket"`
		Path   string `json:"path"`
		Type   string `json:"contentType"`
	}{p.at, p.bucket, path, kind}
	name := filepath.Base(path)
	task := &backgroundTask{icon: lucide.FileUp, title: "Upload File: " + name}
	p.uploading = true
	runTask(w, task, "mongo.uploadFile", request, func(stored struct {
		ID string `json:"id"`
	}) {
		id = stored.ID
	}, func() {
		p.uploading = false
		switch task.state {
		case taskDone:
			p.selected = id
			p.load()
			w.toast(fmt.Sprintf("Uploaded %s.", name))
		case taskFailed:
			w.toaster.Show(task.failure, "", ui.ToastError)
		}
	})
}

// download writes a file, or several of them as an archive.
func (p *bucketPage) download(files []storedFile) {
	w := p.workspace
	options := app.SaveFileOptions{SuggestedName: safeFileName(files[0].title())}
	if len(files) > 1 {
		options.SuggestedName = fmt.Sprintf("%s-gridfs-%s.zip", safeFileName(p.bucket), time.Now().Format("20060102-150405"))
		options.DefaultExtension = "zip"
		options.Filters = []app.FileFilter{{Name: "ZIP", Pattern: "*.zip"}}
	}
	path, err := app.SaveFile(options)
	if err != nil || path == "" {
		w.reportPicker(err)
		return
	}
	type wanted struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	}
	request := struct {
		target
		Bucket  string   `json:"bucket"`
		Path    string   `json:"path"`
		Files   []wanted `json:"files"`
		Archive bool     `json:"archive"`
	}{p.at, p.bucket, path, nil, len(files) > 1}
	for _, file := range files {
		request.Files = append(request.Files, wanted{file.ID, file.Name})
	}
	task := &backgroundTask{icon: lucide.Download, title: filepath.Base(path), path: path}
	p.downloading = true
	runTask(w, task, "mongo.downloadFiles", request, func(progress struct {
		Done  int `json:"done"`
		Total int `json:"total"`
	}) {
		task.counts = fmt.Sprintf("%d / %d files", progress.Done, progress.Total)
		task.share = float32(progress.Done) / float32(progress.Total)
	}, func() {
		p.downloading = false
		switch task.state {
		case taskDone:
			w.tasks.say(w, "Exported", path)
		case taskFailed:
			w.toaster.Show(task.failure, "", ui.ToastError)
		}
	})
}

func (p *bucketPage) remove(file storedFile) {
	w := p.workspace
	w.mongo.question.ask(mongoQuestion{
		title: "Delete GridFS File", action: "Delete File", shell: file.title(),
		message: "Delete the selected file from this GridFS bucket?",
		agreed: func() {
			request := struct {
				target
				Bucket string `json:"bucket"`
				ID     string `json:"id"`
			}{p.at, p.bucket, file.ID}
			p.deleting = true
			w.background.run(func() func() {
				err := w.core.call("mongo.deleteFile", request, new(any))
				return func() {
					p.deleting = false
					if err != nil {
						w.reportOperation(err)
						return
					}
					p.selected = ""
					delete(p.checked, file.ID)
					p.load()
					w.toast(fmt.Sprintf("Deleted %s.", file.title()))
				}
			})
		},
	})
}
