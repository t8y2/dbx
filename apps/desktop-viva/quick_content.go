package main

import (
	"cmp"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The "File content" category of quick open looks for what is typed in the files below
// folders the user chooses (useQuickOpen.ts, GlobalSearchResultList.vue).

// fileMatch is a place in a file that has what is searched.
type fileMatch struct {
	Path   string `json:"path"`
	Name   string `json:"fileName"`
	Line   int    `json:"line"`   // 0 where only the name of the file has it
	Column int    `json:"column"` // in characters, from 1
	Match  string `json:"matchText"`
	Text   string `json:"lineText"`
}

type fileSearchError struct {
	Path    string `json:"path"`
	Message string `json:"message"`
}

// searchFolders is where is searched, and in which kinds of file.
type searchFolders struct {
	Roots      []string `json:"roots"`
	Extensions []string `json:"extensions"`
}

// contentDelay is the pause in typing after which the files are searched (useQuickOpen.ts).
const contentDelay = 200 * time.Millisecond

type quickContent struct {
	sought    string // what the matches are for, or are being looked for
	asked     bool   // whether sought was searched, or is about to be
	matches   []fileMatch
	searching bool
	failed    string
	search    int // tells the reply of the last search from those before it

	setting    bool // the folders show instead of the search
	folders    searchFolders
	extensions string // as typed

	preview contentPreview
}

// contentPreview is the file of the match the keyboard is at.
type contentPreview struct {
	path    string
	lines   []string // nil until it is read
	failure string
}

// updateContent searches again once what is typed has changed, after a pause.
func (q *quickOpen) updateContent(w *workspace) {
	c := &q.content
	typed := strings.TrimSpace(q.field.Text())
	if c.asked && typed == c.sought {
		return
	}
	c.sought, c.asked, c.failed, q.at = typed, true, "", 0
	c.search++
	search := c.search
	if typed == "" {
		c.matches, c.searching = nil, false
		return
	}
	c.searching = true
	w.background.run(func() func() {
		time.Sleep(contentDelay)
		return func() {
			if c.search != search {
				return
			}
			w.background.run(func() func() {
				var found struct {
					Matches []fileMatch       `json:"matches"`
					Errors  []fileSearchError `json:"errors"`
				}
				err := w.core.call("search.files", map[string]string{"query": typed}, &found)
				return func() {
					if c.search != search {
						return
					}
					c.searching, c.matches = false, groupByFile(found.Matches)
					var failed []string
					for _, one := range found.Errors {
						failed = append(failed, one.Path+": "+one.Message)
					}
					if c.failed = strings.Join(failed, "\n"); err != nil {
						c.failed = err.Error()
					}
				}
			})
		}
	})
}

// groupByFile puts the matches of each file together, by line, and keeps the order in which
// the files were found.
func groupByFile(matches []fileMatch) []fileMatch {
	first := map[string]int{}
	for i, match := range matches {
		if _, seen := first[match.Path]; !seen {
			first[match.Path] = i
		}
	}
	slices.SortStableFunc(matches, func(x, y fileMatch) int {
		return cmp.Or(cmp.Compare(first[x.Path], first[y.Path]), cmp.Compare(x.Line, y.Line))
	})
	return matches
}

// contentMatch is the match that Enter opens: none while the matches are not those of what
// is typed.
func (q *quickOpen) contentMatch() (fileMatch, bool) {
	c := &q.content
	if c.searching || q.at >= len(c.matches) || strings.TrimSpace(q.field.Text()) != c.sought {
		return fileMatch{}, false
	}
	return c.matches[q.at], true
}

// openMatch shows the file of a match, at its place: in the tab that has it already, or in
// one of its own.
func (w *workspace) openMatch(match fileMatch) {
	w.quick.close()
	if tab := w.fileTab(match.Path); tab != nil {
		w.activate(tab)
		tab.editor.goToMatch(match)
		return
	}
	w.background.run(func() func() {
		text, err := readText(match.Path)
		return func() {
			if err != nil {
				w.toaster.Show(trf("Failed to open file: %s", err.Error()), "", ui.ToastError)
				return
			}
			at := target{}
			if page := w.page(); page != nil {
				at = page.place()
			}
			tab := w.openQuery(filepath.Base(match.Path), at, text)
			tab.editor.path = match.Path
			tab.editor.goToMatch(match)
		}
	})
}

// fileTab is the tab that has a file, or none.
func (w *workspace) fileTab(path string) *queryTab {
	for _, page := range w.tabs {
		if tab, ok := page.(*queryTab); ok && tab.editor.path == path {
			return tab
		}
	}
	return nil
}

func (e *sqlEditor) goToMatch(match fileMatch) {
	offset := 0 // where only the name has it, whose column says nothing of the text
	if match.Line > 0 {
		offset = matchOffset(e.text(), match.Line, match.Column)
	}
	e.selectBytes(offset, offset)
	e.focus = true
}

// readText reads a file that can be edited and saved again without damage.
func readText(path string) (string, error) {
	data, err := os.ReadFile(path)
	if err == nil && !utf8.Valid(data) {
		err = errors.New("it is not UTF-8 text")
	}
	return string(data), err
}

// matchOffset is where in the text, in bytes, a line and a column in characters are.
func matchOffset(text string, line, column int) int {
	at := 0
	for ; line > 1; line-- {
		end := strings.IndexByte(text[at:], '\n')
		if end < 0 {
			return len(text)
		}
		at += end + 1
	}
	for i, r := range text[at:] {
		if column <= 1 || r == '\n' || r == '\r' {
			return at + i
		}
		column--
	}
	return len(text)
}

const quickMatchHeight = 29

// declareMatches is the list of what was found, each file above its matches.
func (q *quickOpen) declareMatches(w *workspace) (picked *fileMatch) {
	c := &q.content
	note := func(text string) {
		ui.Text(tr(text)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth().TextCenter().MarginTop(32)
	}
	switch {
	case c.searching:
		note("Searching file contents…")
		return nil
	case c.failed != "":
		ui.Column().FillWidth().Pad(16).Gap(12).Items(ui.Center).Draw(drawLineBelow).Children(func() {
			ui.Text(tr("Unable to search file contents.")).FontSize(14).Color(danger)
			ui.Wrap(c.failed).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
			if textButton("Retry", outlineButton, nil).Clicked() {
				c.asked = false
			}
		})
	case len(c.matches) == 0 && c.sought == "":
		note("Start typing to search")
		return nil
	case len(c.matches) == 0:
		note("No results found")
		return nil
	}
	list := ui.Scroll().Fill()
	list.Children(func() {
		for i := range c.matches {
			match := &c.matches[i]
			if i == 0 || match.Path != c.matches[i-1].Path {
				ui.Key("file" + match.Path)
				count := 1
				for i+count < len(c.matches) && c.matches[i+count].Path == match.Path {
					count++
				}
				declareMatchedFile(match, count)
			}
			ui.KeyInt(i)
			if q.declareMatch(match, i, list) {
				picked = match
			}
		}
	})
	return picked
}

func declareMatchedFile(match *fileMatch, count int) {
	ui.Row().FillWidth().Height(quickMatchHeight).Shrink(0).PadX(16).PadBottom(1).Gap(8).Items(ui.Center).
		Background(muted.WithAlpha(muted.Alpha * 0.5)).Draw(drawLineBelow).Children(func() {
		ui.Icon(lucide.FileCode).Size(16, 16).Shrink(0).Color(mutedInk)
		ui.Text(match.Name).FontSize(12).Weight(gfx.WeightSemibold).Color(ink).Ellipsis().Basis(0).Grow(1)
		ui.Text(strconv.Itoa(count)).FontSize(12).Color(mutedInk).Shrink(0)
	})
}

// matchParts are what of the line, or of the name of the file, is before the match, the
// match, and what follows it.
func matchParts(match *fileMatch) (before, found, after string) {
	text := match.Text
	if match.Line == 0 {
		text = match.Name
	}
	start := matchOffset(text, 1, match.Column)
	end := min(start+len(match.Match), len(text))
	before = strings.TrimLeft(text[:start], " \t")
	if runes := []rune(before); len(runes) > 40 { // the match has to be seen
		before = "…" + string(runes[len(runes)-40:])
	}
	return before, text[start:end], text[end:]
}

func (q *quickOpen) declareMatch(match *fileMatch, at int, list ui.Box) bool {
	id := ui.ID()
	row := ui.Row().FillWidth().Height(quickMatchHeight).Shrink(0).PadX(16).PadBottom(1).Items(ui.Center).Clip().
		HitWith(id, match.Name+":"+strconv.Itoa(match.Line), gfx.HitOptions{Role: gfx.RoleOption, Selected: q.at == at})
	if event, ok := ui.Canvas().PointerOn(id); ok && event.Kind == gfx.PointerMove {
		q.at = at
	}
	if q.at == at {
		row.Background(accent)
	}
	row.DrawOver(func(d *ui.DrawContext) {
		d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y + d.Rect.Height - 1, Width: d.Rect.Width, Height: 1}, hairline)
	})
	if q.reveal && q.at == at {
		reveal(list, row, func() { q.reveal = false })
	}
	row.Children(func() {
		code := func(text string) ui.Box { return ui.Text(text).FontSize(12).Mono().Color(ink) }
		if match.Line == 0 {
			ui.Icon(lucide.FileText).Size(16, 16).Shrink(0).Color(mutedInk).MarginRight(8)
		} else {
			code(strconv.Itoa(match.Line)).Color(mutedInk).Shrink(0).MarginRight(8)
		}
		before, found, after := matchParts(match)
		code(before).Shrink(0)
		code(found).Bold().Background(markFill).Radius(3).Shrink(0)
		code(after).Ellipsis().Basis(0).Grow(1)
	})
	return row.Clicked()
}

const (
	previewContext = 12          // lines shown before and after the match
	previewLimit   = 4 * 1 << 20 // bytes of a file that is shown
)

// readPreview reads the file of the match the keyboard is at.
func (q *quickOpen) readPreview(w *workspace, path string) {
	p := &q.content.preview
	if p.path == path {
		return
	}
	*p = contentPreview{path: path}
	w.background.run(func() func() {
		var text string
		info, err := os.Stat(path)
		if err == nil && info.Size() > previewLimit {
			err = errors.New("it is too large")
		}
		if err == nil {
			text, err = readText(path)
		}
		return func() {
			if p.path != path {
				return
			}
			if err != nil {
				p.failure = err.Error()
				return
			}
			p.lines = strings.Split(strings.TrimSuffix(strings.ReplaceAll(text, "\r\n", "\n"), "\n"), "\n")
		}
	})
}

// declareFilePreview shows the lines around the match (QuickOpenFilePreview.vue, which can
// edit the file as well).
func (q *quickOpen) declareFilePreview(w *workspace) {
	side := ui.Column().Width(290).Shrink(0).FillHeight().PadSides(0, 0, 0, 1).Draw(func(d *ui.DrawContext) {
		d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: 1, Height: d.Rect.Height}, hairline)
	})
	c := &q.content
	if c.searching || q.at >= len(c.matches) {
		return
	}
	match := c.matches[q.at]
	q.readPreview(w, match.Path)
	p := &c.preview
	side.Children(func() {
		ui.Row().FillWidth().Height(32).Shrink(0).PadX(12).PadBottom(1).Gap(8).Items(ui.Center).
			Background(muted.WithAlpha(muted.Alpha * 0.3)).Draw(drawLineBelow).Children(func() {
			ui.Text(tr("File preview")).FontSize(12).Color(mutedInk).Shrink(0)
			ui.Text(match.Name).FontSize(12).Color(mutedInk).Ellipsis().Basis(0).Grow(1)
			if match.Line > 0 {
				ui.Text(strconv.Itoa(match.Line) + ":" + strconv.Itoa(match.Column)).FontSize(12).Mono().Color(mutedInk).Shrink(0)
			}
		})
		note := func(text string) {
			ui.Text(tr(text)).FontSize(12).Color(mutedInk).FillWidth().TextCenter().MarginTop(32)
		}
		switch {
		case p.failure != "":
			note("Unable to preview this file. Open it to view its contents.")
		case p.lines == nil:
			note("Loading...")
		case len(p.lines) == 1 && p.lines[0] == "":
			note("This file is empty")
		default:
			first := max(match.Line-previewContext, 1)
			last := min(max(match.Line, 1)+previewContext, len(p.lines))
			ui.Column().FillWidth().Basis(0).Grow(1).PadY(4).Clip().Children(func() {
				for line := first; line <= last; line++ {
					ui.KeyInt(line)
					row := ui.Row().FillWidth().Height(18).Shrink(0).PadX(8).Gap(8).Items(ui.Center).Clip()
					if line == match.Line {
						row.Background(markFill)
					}
					row.Children(func() {
						ui.Text(strconv.Itoa(line)).FontSize(11).Mono().Color(mutedInk).Width(28).Shrink(0)
						ui.Text(strings.ReplaceAll(p.lines[line-1], "\t", "    ")).FontSize(11).Mono().Color(ink).Ellipsis().Basis(0).Grow(1)
					})
				}
			})
		}
	})
}

// declareModeButtons switches between names and contents, and opens the folders.
func (q *quickOpen) declareModeButtons(w *workspace) {
	ui.Row().Height(32).Shrink(0).Pad(2).Items(ui.Center).Radius(6).Background(muted).Children(func() {
		for i, mode := range []struct {
			label string
			icon  gfx.Icon
			on    bool
		}{
			{"Search objects and files", lucide.FileCode, q.category != quickFileContent && !q.source.on},
			{"Search file contents", lucide.Search, q.category == quickFileContent},
		} {
			ui.KeyInt(i)
			button := ui.ButtonBase(tr(mode.label)).Size(28, 28).Center().Radius(4).Focus(focusLook()).Tooltip(tr(mode.label))
			tint := mutedInk
			if mode.on {
				button.Background(paper)
				tint = ink
			}
			button.Children(func() { ui.Icon(mode.icon).Size(16, 16).Color(tint) })
			if button.Clicked() {
				category := allQuick
				if i == 1 {
					category = quickFileContent
				}
				ui.After(func() { q.choose(category) })
			}
		}
	})
	button := ui.ButtonBase(tr("Search settings")).Size(28, 28).Center().Radius(6).Focus(focusLook()).Hover(ui.Look{}.Background(muted)).Tooltip(tr("Search settings"))
	button.Children(func() { ui.Icon(lucide.SlidersHorizontal).Size(16, 16).Color(mutedInk) })
	if button.Clicked() {
		ui.After(func() { w.openSearchFolders() })
	}
}

func (w *workspace) openSearchFolders() {
	c := &w.quick.content
	w.background.run(func() func() {
		var folders searchFolders
		err := w.core.call("search.folders", struct{}{}, &folders)
		return func() {
			if err != nil {
				w.report(err)
				return
			}
			c.setting, c.folders, c.extensions = true, folders, strings.Join(folders.Extensions, ", ")
		}
	})
}

func (w *workspace) leaveSearchFolders() {
	w.quick.content.setting, w.quick.source.typing = false, true
}

// keepSearchFolders saves the folders and shows them as they were kept.
func (w *workspace) keepSearchFolders(folders searchFolders) {
	c := &w.quick.content
	w.background.run(func() func() {
		var kept searchFolders
		err := w.core.call("search.keepFolders", folders, &kept)
		return func() {
			if err != nil {
				w.report(err)
				return
			}
			c.folders, c.extensions, c.asked = kept, strings.Join(kept.Extensions, ", "), false
		}
	})
}

// extensionList is what was typed for the kinds of file.
func extensionList(typed string) []string {
	return strings.FieldsFunc(typed, func(r rune) bool { return r == ',' || r == ' ' || r == ';' })
}

// declareSearchFolders is the part "File search" of the web client's search settings
// (GlobalSearchSettingsPanel.vue), which is all of them that this client has.
func (q *quickOpen) declareSearchFolders(w *workspace, height float32) {
	c := &q.content
	ui.Row().FillWidth().Height(52).Shrink(0).PadX(16).PadBottom(1).Gap(12).Items(ui.Center).Draw(drawLineBelow).Children(func() {
		if backupIcon("Back to search", lucide.ArrowLeft, 32, true).Clicked() {
			w.leaveSearchFolders()
		}
		ui.Icon(lucide.SlidersHorizontal).Size(16, 16).Color(mutedInk)
		ui.Text(tr("Search settings")).FontSize(16).Weight(gfx.WeightMedium).Color(ink)
	})
	ui.Scroll().FillWidth().Height(height).Children(func() {
		ui.Column().FillWidth().Pad(16).Gap(12).Children(func() {
			c.declareDirectories(w)
			rule()
			ui.Text(tr("File extensions")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				field := ui.TextField(&c.extensions, tr("File extensions"), tr("e.g. sql, txt, md")).Basis(0).Grow(1).Height(32).FontSize(14)
				dirty := !slices.Equal(extensionList(c.extensions), c.folders.Extensions)
				apply := enabled(textButton("Apply", primaryButton, nil), dirty).Clicked()
				if dirty && (apply || field.Submitted()) {
					w.keepSearchFolders(searchFolders{c.folders.Roots, extensionList(c.extensions)})
				}
			})
			ui.Wrap(tr("Separate extensions with commas or spaces. Leave empty to default to sql.")).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
		})
	})
	ui.Row().FillWidth().Height(53).Shrink(0).PadX(16).PadTop(1).Gap(12).Items(ui.Center).Draw(func(d *ui.DrawContext) {
		d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: d.Rect.Width, Height: 1}, hairline)
	}).Children(func() {
		if textButton("Reset Defaults", outlineButton, nil).Clicked() {
			w.keepSearchFolders(searchFolders{}) // the core makes it SQL files in no folder
		}
		ui.Text(tr("Changes are saved and applied immediately.")).FontSize(12).Color(mutedInk).Ellipsis().Basis(0).Grow(1)
		if textButton("Back to search", primaryButton, nil).Clicked() {
			w.leaveSearchFolders()
		}
	})
}

func (c *quickContent) declareDirectories(w *workspace) {
	ui.Row().FillWidth().Gap(12).Items(ui.Start).Children(func() {
		ui.Column().Basis(0).Grow(1).Gap(4).Children(func() {
			ui.Text(tr("Search directories")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
			ui.Wrap(tr("Configure where SQL, Markdown, and text files are searched.")).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
		})
		if textButton("Add directory", outlineButton, &lucide.FolderPlus).Clicked() {
			ui.After(func() {
				directory, err := app.OpenDirectory(app.OpenDirectoryOptions{Title: tr("Add directory")})
				switch {
				case errors.Is(err, app.ErrCanceled) || err == nil && directory == "":
				case err != nil:
					w.report(err)
				default:
					w.keepSearchFolders(searchFolders{append(slices.Clone(c.folders.Roots), directory), c.folders.Extensions})
				}
			})
		}
	})
	if len(c.folders.Roots) == 0 {
		ui.Text(tr("No search directories configured")).FontSize(12).Color(mutedInk).FillWidth().TextCenter().PadY(24).Radius(6).Border(1, hairline)
	}
	for i, root := range c.folders.Roots {
		ui.KeyInt(i)
		ui.Row().FillWidth().PadX(12).PadY(8).Gap(8).Items(ui.Center).Radius(6).Border(1, hairline).Background(barFill).Children(func() {
			ui.Text(root).FontSize(12).Mono().Color(ink).Ellipsis().Basis(0).Grow(1)
			if backupIcon("Remove", lucide.Trash2, 28, true).Clicked() {
				others := slices.DeleteFunc(slices.Clone(c.folders.Roots), func(other string) bool { return other == root })
				w.keepSearchFolders(searchFolders{others, c.folders.Extensions})
			}
		})
	}
}
