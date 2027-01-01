package main

import (
	"bytes"
	"cmp"
	"encoding/json"
	"image"
	"regexp"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// A tab with the files that a plugin reaches, on a server or in a store: PluginFileManager.vue.

const filesKind tabKind = "plugin-filesystem"

// filesPlace is which files they are.
type filesPlace struct {
	Plugin   string `json:"pluginId"`
	Provider string `json:"providerId"`
	URI      string `json:"uri,omitempty"` // of the directory it is in
}

type pluginFile struct {
	Name     string `json:"name"`
	URI      string `json:"uri"`
	Kind     string `json:"kind"`
	Size     *int64 `json:"size"`
	Modified string `json:"modifiedAt"`
	Type     string `json:"contentType"`
}

func (f *pluginFile) isDirectory() bool { return f.Kind == "directory" }

type filesPage struct {
	serverPage
	of      filesPlace
	address string
	files   []pluginFile
	next    string // where the rest of them begins
	loads   int
	loading bool
	failure string

	list  ui.ListState
	split ui.SplitterState
	area  gfx.Rect
	shown filePreview
}

// filePreview is the file that is shown beside the others.
type filePreview struct {
	file    *pluginFile // nil for the one that is only chosen
	loading bool
	failure string
	text    string
	picture *gfx.Bitmap
	cut     bool
	media   string
}

// openFiles shows the files of a provider in a tab, the one that is there already if it has the same.
func (w *workspace) openFiles(connectionID string, of filesPlace) {
	for _, tab := range w.tabs {
		if p, ok := tab.(*filesPage); ok && p.at.ConnectionID == connectionID && p.of.Plugin == of.Plugin && p.of.Provider == of.Provider {
			w.activate(p)
			if of.URI != "" {
				p.open(of.URI, false)
			}
			return
		}
	}
	w.insertTab(len(w.tabs), &filesPage{serverPage: w.serverPage(target{ConnectionID: connectionID}), of: of})
}

func (w *workspace) reopenFiles(saved savedTab) tabPage {
	p := &filesPage{serverPage: w.serverPage(saved.place())}
	if json.Unmarshal(saved.State, &p.of) != nil || p.of.Plugin == "" {
		return nil
	}
	p.title = saved.Title
	return p
}

func (p *filesPage) snapshot() savedTab {
	state, _ := json.Marshal(p.of)
	return savedTab{State: state}
}

func (*filesPage) kind() tabKind               { return filesKind }
func (*filesPage) icon() (gfx.Icon, gfx.Color) { return lucide.FolderOpen, violet500 }

func (p *filesPage) baseTitle() string {
	label := p.of.Provider
	if connection := p.workspace.connection(p.at.ConnectionID); connection != nil {
		label = connection.Name
	} else if provider := p.provider(); provider != nil {
		label = provider.Label
	}
	return cmp.Or(p.title, label)
}

func (p *filesPage) provider() *pluginContribution {
	if plugin := p.workspace.plugins.plugin(p.of.Plugin); plugin != nil {
		for i := range plugin.Manifest.Contributions {
			if of := &plugin.Manifest.Contributions[i]; of.Type == "filesystem-provider" && of.ID == p.of.Provider {
				return of
			}
		}
	}
	return nil
}

// root is the directory it starts with.
func (c *pluginContribution) root() string {
	if c.Root == "" && len(c.Schemes) > 0 {
		return c.Schemes[0] + ":/"
	}
	return c.Root
}

func (p *filesPage) load() { p.open(p.of.URI, false) }

// open lists a directory, or more of the one that is listed.
func (p *filesPage) open(uri string, more bool) {
	provider := p.provider()
	if provider == nil {
		return
	}
	first := !p.asked
	p.asked = true
	uri = cmp.Or(strings.TrimSpace(uri), provider.root())
	p.loads++
	load, w := p.loads, p.workspace
	wanted := map[string]any{"plugin": p.of.Plugin, "provider": p.of.Provider, "connection": p.at.ConnectionID, "uri": uri, "cursor": ""}
	if more {
		wanted["cursor"] = p.next
	}
	p.loading, p.failure = true, ""
	w.background.run(func() func() {
		var err error
		if first && p.at.ConnectionID != "" {
			err = w.core.connect(p.at.ConnectionID)
		}
		var listed struct {
			Files []pluginFile `json:"entries"`
			Next  string       `json:"nextCursor"`
		}
		if err == nil {
			err = w.core.call("plugins.files", wanted, &listed)
		}
		return func() {
			if first {
				w.noteOpenConnections()
			}
			if p.loads != load {
				return
			}
			if p.loading = false; err != nil {
				p.failure = err.Error()
				return
			}
			if uri != p.of.URI {
				p.list = ui.ListState{}
				p.list.ScrollTo(0, ui.ListStart)
			}
			p.of.URI, p.address, p.next = uri, uri, listed.Next
			if more {
				p.files = append(p.files, listed.Files...)
			} else {
				p.files, p.shown = listed.Files, filePreview{}
			}
			p.files = sortFiles(p.files)
		}
	})
}

// sortFiles has the directories first and everything once.
func sortFiles(files []pluginFile) []pluginFile {
	seen := map[string]bool{}
	files = slices.DeleteFunc(files, func(file pluginFile) bool {
		again := seen[file.URI]
		seen[file.URI] = true
		return again
	})
	slices.SortStableFunc(files, func(a, b pluginFile) int {
		if a.isDirectory() != b.isDirectory() {
			return map[bool]int{true: -1, false: 1}[a.isDirectory()]
		}
		return compareNatural(a.Name, b.Name)
	})
	return files
}

var uriStart = regexp.MustCompile(`^[^:]+:(//[^/]*)?/?`)

// parentOf is the directory above, or "" for the root: pluginFilesystemParentUri.
func parentOf(uri, root string) string {
	start := uriStart.FindString(uri)
	if uri == "" || uri == root {
		return ""
	}
	if start == "" {
		return root
	}
	parent := start
	if rest := strings.TrimSuffix(uri[len(start):], "/"); strings.Contains(rest, "/") {
		parent += rest[:strings.LastIndex(rest, "/")+1]
	}
	if len(parent) < len(root) {
		return root
	}
	return parent
}

var (
	textFile    = regexp.MustCompile(`(?i)\.(cjs|css|csv|html?|js|json|md|mjs|toml|ts|tsx|txt|vue|xml|yaml|yml)$`)
	textMedia   = regexp.MustCompile(`^(text/.*|application/(json|javascript|xml|yaml)|image/svg\+xml)$`)
	pictureFile = regexp.MustCompile(`(?i)\.(avif|bmp|gif|jpe?g|png|webp)$`)
)

const notPreviewed = "This entry cannot be previewed."

// enter opens a directory, or shows what is in a file.
func (p *filesPage) enter(file pluginFile) {
	if file.isDirectory() {
		p.open(file.URI, false)
		return
	}
	p.shown = filePreview{file: &file}
	shown := &p.shown
	switch {
	case !slices.Contains(p.provider().Capabilities, "read"):
		shown.failure = tr("The provider does not declare read capability.")
		return
	case file.Kind != "file":
		shown.failure = tr(notPreviewed)
		return
	}
	shown.loading = true
	w := p.workspace
	wanted := map[string]any{"plugin": p.of.Plugin, "provider": p.of.Provider, "connection": p.at.ConnectionID, "uri": file.URI}
	w.background.run(func() func() {
		var read struct {
			Data []byte `json:"dataBase64"`
			Type string `json:"contentType"`
			Cut  bool   `json:"truncated"`
		}
		err := w.core.call("plugins.readFile", wanted, &read)
		shown := filePreview{file: &file, cut: read.Cut}
		media, _, _ := strings.Cut(firstText(read.Type, file.Type, "application/octet-stream"), ";")
		shown.media = strings.ToLower(media)
		switch {
		case err != nil:
			shown.failure = err.Error()
		case textMedia.MatchString(shown.media) || textFile.MatchString(file.Name):
			shown.text = strings.ToValidUTF8(string(read.Data), "�")
		case strings.HasPrefix(shown.media, "image/") || pictureFile.MatchString(file.Name):
			if picture, _, err := image.Decode(bytes.NewReader(read.Data)); err == nil {
				bitmap := toBitmap(picture)
				shown.picture = &bitmap
			} else {
				shown.failure = tr(notPreviewed)
			}
		default:
			shown.failure = tr(notPreviewed)
		}
		return func() {
			if p.shown.file == &file {
				p.shown = shown
			}
		}
	})
}

func (p *filesPage) declare() {
	w := p.workspace
	if !p.asked && w.plugins.loaded {
		p.load()
	}
	ui.KeyInt(p.id)
	page := ui.Column().Fill().Background(paper)
	page.Draw(func(d *ui.DrawContext) { p.area = d.Rect })
	if p.area.Width == 0 {
		ui.Canvas().RequestFrame()
	} else if p.split.Pos == 0 {
		p.split.Pos = p.area.Width * 0.42
	}
	page.Children(func() {
		provider := p.provider()
		if provider == nil {
			if w.plugins.loaded {
				declareNotice(trf("Plugin filesystem '%s/%s' is unavailable", p.of.Plugin, p.of.Provider), danger, false)
			} else {
				declareNotice(tr("Loading plugin filesystem"), mutedInk, true)
			}
			return
		}
		p.declareAddress(provider)
		if p.failure != "" {
			ui.Column().FillWidth().Pad(12).Children(func() { pluginNotice(p.failure, lucide.TriangleAlert, danger) })
			return
		}
		ui.Row().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
			ui.Column().Width(p.split.Pos).Shrink(0).FillHeight().Children(p.declareFiles)
			ui.SplitterBase(&p.split).Mins(p.area.Width*0.2, p.area.Width*0.2).Label(tr("Resize the file preview")).SplitterThickness(1).Draw(func(d *ui.DrawContext) {
				line := hairline
				if d.State.Hovered || d.State.Pressed {
					line = primaryInk
				}
				d.Canvas.Fill(d.Rect, line)
			})
			ui.Column().Basis(0).Grow(1).MinWidth(0).FillHeight().Children(p.declarePreview)
		})
	})
}

func (p *filesPage) declareAddress(provider *pluginContribution) {
	ui.Row().FillWidth().Shrink(0).Height(48).PadX(12).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		parent := parentOf(p.of.URI, provider.root())
		if enabled(glyphButton("Parent directory", 32, lucide.ArrowUp, 16), parent != "" && !p.loading).Clicked() {
			p.open(parent, false)
		}
		if ui.TextField(&p.address, tr("Filesystem URI"), provider.root()).Mono().FontSize(12).Height(32).Basis(0).Grow(1).MinWidth(0).Submitted() {
			p.open(p.address, false)
		}
		if p.loading {
			ui.Row().Size(32, 32).Center().Children(func() { turning(16, mutedInk) })
		} else if glyphButton("Refresh", 32, lucide.RefreshCw, 16).Clicked() {
			p.open(p.of.URI, false)
		}
	})
}

func (p *filesPage) declareFiles() {
	switch {
	case p.loading && len(p.files) == 0:
		declareNotice(tr("Loading files"), mutedInk, true)
		return
	case len(p.files) == 0:
		declareNotice(tr("This directory is empty."), mutedInk, false)
		return
	}
	width := p.split.Pos
	ui.List(&p.list, len(p.files), func(listed ui.ListRow) {
		file := &p.files[listed.Index]
		row := listed.Element.FillWidth().Height(46).PadX(12).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge)
		if listed.Selected() || listed.Current() {
			row.Background(muted)
		} else {
			row.Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.5)))
		}
		row.Children(func() {
			switch {
			case file.isDirectory():
				ui.Icon(lucide.FolderClosed).Size(16, 16).Shrink(0).Color(yellow)
			case strings.HasPrefix(file.Type, "text/"):
				ui.Icon(lucide.FileCode).Size(16, 16).Shrink(0).Color(sky)
			default:
				ui.Icon(lucide.FileText).Size(16, 16).Shrink(0).Color(mutedInk)
			}
			ui.Text(file.Name).FontSize(14).Color(ink).Ellipsis().EllipsisTooltip(true).Basis(0).Grow(1).MinWidth(0)
			if width >= 320 {
				ui.Row().Width(80).Shrink(0).Justify(ui.End).Children(func() {
					if file.Size != nil && !file.isDirectory() {
						ui.Text(fileSize(*file.Size)).FontSize(12).Color(mutedInk)
					}
				})
			}
			if width >= 448 {
				ui.Text(file.Modified).FontSize(12).Color(mutedInk).Width(160).Shrink(0).Ellipsis().EllipsisTooltip(true)
			}
		})
	}).Label(tr("Files")).FillWidth().Basis(0).Grow(1)
	if i := p.list.Selected(); p.list.Changed() && i >= 0 && i < len(p.files) {
		p.shown = filePreview{}
	}
	if i, ok := p.list.Submitted(); ok && i < len(p.files) {
		p.enter(p.files[i])
	}
	if p.next != "" {
		ui.Row().FillWidth().Shrink(0).Pad(12).Center().Children(func() {
			if enabled(textButton("Load more", outlineButton, nil), !p.loading).Clicked() {
				p.open(p.of.URI, true)
			}
		})
	}
}

func (p *filesPage) declarePreview() {
	shown := &p.shown
	i := p.list.Selected()
	if shown.file == nil && (i < 0 || i >= len(p.files)) {
		declareNotice(tr("Double-click a directory to open it, or a file to preview up to 256 KB."), mutedInk, false)
		return
	}
	file := shown.file
	if file == nil {
		file = &p.files[i]
	}
	ui.Column().FillWidth().Shrink(0).PadX(16).PadY(12).Gap(4).DrawOver(drawLowerEdge).Children(func() {
		ui.Text(file.Name).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
		ui.Text(file.URI).FontSize(11).Mono().Color(mutedInk).Ellipsis().EllipsisTooltip(true)
	})
	switch {
	case shown.loading:
		declareNotice(tr("Loading preview"), mutedInk, true)
	case shown.failure != "":
		ui.Column().FillWidth().Pad(16).Children(func() { pluginNotice(shown.failure, lucide.TriangleAlert, danger) })
	case shown.picture != nil:
		width, height := float32(shown.picture.Width), float32(shown.picture.Height)
		scale := max(min(1, (p.area.Width-p.split.Pos-40)/width, (p.area.Height-150)/height), 0)
		ui.Row().FillWidth().Basis(0).Grow(1).MinHeight(0).Center().Children(func() {
			ui.Image(*shown.picture).Label(file.Name).Size(width*scale, height*scale)
		})
	case shown.file != nil:
		ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Pad(16).Gap(8).Children(func() {
			ui.Row().FillWidth().Shrink(0).Gap(12).Children(func() {
				ui.Text(shown.media).FontSize(11).Color(mutedInk)
				ui.Spacer()
				if shown.cut {
					ui.Text(tr("Preview truncated at 256 KB")).FontSize(11).Color(mutedInk)
				}
			})
			ui.TextArea(&shown.text, file.Name, "").ReadOnly(true).Mono().FontSize(12).FillWidth().Basis(0).Grow(1)
		})
	default:
		ui.Wrap(tr("Double-click the selected file to load its preview.")).FontSize(14).Color(mutedInk).FillWidth().Pad(16)
	}
}
