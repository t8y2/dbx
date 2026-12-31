package main

import (
	"fmt"
	"slices"
	"strings"

	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// libraryPanel lists the saved queries in their folders. What it shows and how it behaves
// follows SqlLibraryPanel.vue.
type libraryPanel struct {
	workspace *workspace
	tree      ui.TreeState
	chosen    ui.Selection
	rows      []libraryRow
	made      libraryView // what the rows were made for
	keys      map[string]int
	active    string // the row last pressed
	menu      bool
	sorting   bool
	more      bool
	order     libraryOrder
	field     ui.Field
	content   bool
	scopeOpen bool
	shown     string // to scroll to in the next paint

	renaming string // the row whose name is a field
	name     ui.Field
	typing   bool // the field has had the keyboard

	question deleteQuestion
}

// libraryView is what the rows depend on besides the library itself.
type libraryView struct {
	version  int
	order    libraryOrder
	search   librarySearch
	expanded string
}

const (
	libraryRowHeight = 31.5
	matchHeight      = 20.5
)

func (p *libraryPanel) init(w *workspace) {
	p.workspace, p.keys = w, map[string]int{}
	t := &p.tree
	t.Node = func(i int) ui.TreeNode {
		row := p.rows[i]
		height := float32(libraryRowHeight)
		if n := len(row.matches); n > 0 {
			height += float32(n)*matchHeight + 4
			if row.total > n {
				height += 18
			}
		}
		return ui.TreeNode{Depth: row.depth, Branch: row.folder != nil, Expanded: p.expanded(row.id()), Selected: row.id() == p.active, Height: height}
	}
	t.Key = func(i int) int { return p.key(p.rows[i].id()) }
	t.Selection = &p.chosen
	t.Indent, t.Inset = 16, 8
	t.Disclosure = &components.TreeDisclosure{Hidden: true} // the folder says whether it is open
	t.Highlight = p.paintRow
	t.CanDrop = p.canDrop
}

// key names a row in the tree.
func (p *libraryPanel) key(id string) int {
	key, ok := p.keys[id]
	if !ok {
		key = len(p.keys) + 1
		p.keys[id] = key
	}
	return key
}

func (p *libraryPanel) expanded(id string) bool {
	return slices.Contains(strings.Fields(p.workspace.panes.layout.LibraryFolders), id)
}

// expand opens or closes folders and keeps that.
func (p *libraryPanel) expand(id string, open bool) {
	p.workspace.keepLayout(func(l *layout) {
		folders := slices.DeleteFunc(strings.Fields(l.LibraryFolders), func(other string) bool { return other == id })
		if open {
			folders = append(folders, id)
		}
		l.LibraryFolders = strings.Join(folders, " ")
	})
}

// find makes the rows again when something they depend on changed.
func (p *libraryPanel) find() {
	view := libraryView{
		version: p.workspace.library.version, order: p.order, expanded: p.workspace.panes.layout.LibraryFolders,
		search: librarySearch{strings.ToLower(strings.TrimSpace(p.field.Text())), p.content},
	}
	if view != p.made {
		p.made = view
		p.rows = p.workspace.library.rows(p.order, view.search, p.expanded)
	}
}

func (p *libraryPanel) declare(w *workspace) {
	p.use(w)
	p.find()
	p.declareHeader()
	p.declareSearch()
	p.find()
	p.declareTree()
}

func (p *libraryPanel) declareHeader() {
	w := p.workspace
	ui.Row().FillWidth().Height(35).Shrink(0).PadX(8).Gap(4).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
		ui.Text(tr("SQL Library")).FontSize(13).Weight(gfx.WeightMedium).Color(ink)
		ui.Row().Size(16, 16).Center().Hit(ui.ID(), tr("About the SQL library")).
			Tooltip(tr("SQL Library content is stored in DBX app data, not as standalone .sql files on disk.")).Children(func() {
			ui.Icon(lucide.CircleQuestionMark).Size(14, 14).Color(mutedInk)
		})
		if n := p.chosen.Len(); n > 1 {
			ui.Text(fmt.Sprintf("(%d)", n)).FontSize(12).Color(mutedInk)
		}
		ui.Spacer()
		if enabled(dockButton("Collapse all", lucide.ChevronsDownUp), len(w.library.Folders) > 0).Clicked() {
			w.keepLayout(func(l *layout) { l.LibraryFolders = "" })
		}
		p.declareOrder()
		locate := ui.ButtonBase(tr("Locate current file")).Size(24, 24).Shrink(0).Radius(6).Border(1, hairline).Center().
			Hover(ui.Look{}.Background(accent)).Focus(focusLook()).Tooltip(tr("Locate current file"))
		locate.Children(func() { ui.Icon(lucide.LocateFixed).Size(14, 14).Color(mutedInk) })
		tab := w.tab()
		if enabled(locate, tab != nil && tab.savedQuery() != nil).Clicked() {
			p.locate(tab.savedID)
		}
		more := dockButton("More", lucide.Ellipsis)
		if more.Clicked() {
			p.more = !p.more
		}
		ui.Menu(more, &p.more, func(menu *ui.MenuItems) {
			menu.Align(ui.End)
			p.menuItem(menu, "New SQL Folder", lucide.FolderPlus, func() { p.addFolder("") })
			p.menuItem(menu, "New Query", lucide.FilePlus2, func() { p.addQuery("") })
		})
		if dockButton("Close", lucide.X).Clicked() {
			ui.After(func() { w.openDock(noDock) })
		}
	})
	rule()
}

func (p *libraryPanel) menuItem(menu *ui.MenuItems, label string, icon gfx.Icon, act func()) {
	menu.RowHeight(24)
	menu.FontSize(13)
	if menu.Item(tr(label)).Icon(icon).Clicked() {
		ui.After(act)
	}
}

var libraryOrders = []struct {
	label string
	icon  *gfx.Icon
}{
	orderByHand:     {"Manual order", &lucide.GripVertical},
	orderByName:     {"Name (A to Z)", &lucide.ArrowDownAZ},
	orderByNameDown: {"Name (Z to A)", &lucide.ArrowUpAZ},
	orderByCreation: {"Sort by Date Created", &lucide.Calendar},
	orderByChange:   {"Sort by Date Modified", &lucide.Clock},
}

func (p *libraryPanel) declareOrder() {
	now := libraryOrders[p.order]
	button := dockButton(now.label, *now.icon)
	if button.Clicked() {
		p.sorting = !p.sorting
	}
	ui.Menu(button, &p.sorting, func(menu *ui.MenuItems) {
		menu.Align(ui.End)
		menu.RowHeight(28)
		for order, choice := range libraryOrders {
			if menu.Item(tr(choice.label)).Icon(*choice.icon).Chosen(p.order == libraryOrder(order)).Clicked() {
				p.order = libraryOrder(order)
				ui.Canvas().RequestFrame()
			}
		}
	})
}

func (p *libraryPanel) declareSearch() {
	ui.Row().FillWidth().Height(33).Shrink(0).PadX(8).Gap(4).Items(ui.Center).Children(func() {
		scope, placeholder := "File", "Search file names..."
		if p.content {
			scope, placeholder = "Content", "Search file contents..."
		}
		button := ui.ButtonBase(tr("Search scope")).Height(24).Shrink(0).PadX(6).Gap(6).Radius(6).Border(1, hairline).Items(ui.Center).
			Hover(ui.Look{}.Background(muted)).Focus(focusLook())
		button.Children(func() {
			ui.Text(tr(scope)).FontSize(12).Color(ink)
			ui.Icon(lucide.ChevronDown).Size(16, 16).Color(mutedInk)
		})
		if button.Clicked() {
			p.scopeOpen = !p.scopeOpen
		}
		ui.Menu(button, &p.scopeOpen, func(menu *ui.MenuItems) {
			smallMenu(menu)
			for _, content := range []bool{false, true} {
				label := "File"
				if content {
					label = "Content"
				}
				if menu.Item(tr(label)).Chosen(p.content == content).Clicked() {
					p.content = content
					ui.Canvas().RequestFrame()
				}
			}
		})
		field := ui.Row().Basis(0).Grow(1).MinWidth(0).Height(24).Radius(6).Border(1, hairline).Background(paper).PadLeft(7).PadRight(5).Items(ui.Center)
		field.Children(func() {
			ui.Icon(lucide.Search).Size(12, 12).Shrink(0).Color(mutedInk)
			ui.TextFieldBase(&p.field, tr(placeholder), tr(placeholder)).Basis(0).Grow(1).FillHeight().FontSize(13).MarginLeft(8).PlaceholderColor(mutedInk)
			if p.field.Text() != "" && clearChip("Clear") {
				p.field.SetText("")
			}
		})
	})
	rule()
}

func (p *libraryPanel) declareTree() {
	w := p.workspace
	if len(p.rows) == 0 {
		text := "Loading..."
		if w.library.loaded {
			text = "No saved queries yet"
			if p.made.search.query != "" {
				text = "No matches"
			}
		}
		empty := ui.Column().FillWidth().Basis(0).Grow(1).Gap(8).Center().HitWith(ui.ID(), "SQL Library", gfx.HitOptions{Presentational: true})
		empty.Children(func() {
			if w.library.loaded {
				ui.Icon(lucide.Library).Size(32, 32).Color(mutedInk.WithAlpha(0.3))
			} else {
				ui.Spinner().Size(24, 24)
			}
			ui.Text(tr(text)).FontSize(13).Color(mutedInk)
		})
		ui.ContextMenu(empty, p.panelMenu)
		return
	}
	if p.shown != "" {
		if i := slices.IndexFunc(p.rows, func(row libraryRow) bool { return row.id() == p.shown }); i >= 0 {
			p.tree.ScrollIntoView(i)
			p.shown = ""
		}
	}
	area := ui.Column().FillWidth().Basis(0).Grow(1).PadY(4).HitWith(ui.ID(), "SQL Library", gfx.HitOptions{Presentational: true})
	area.Children(func() {
		ui.Tree(&p.tree, len(p.rows), func(i int) string { return p.rows[i].name() }, p.declareRow).Fill()
	})
	ui.ContextMenu(area, p.panelMenu)
	if p.renaming == "" && area.Shortcut(0, "f2") {
		p.rename(p.active)
	}
	if p.renaming == "" && area.Shortcut(0, "delete") {
		p.askDelete(p.active)
	}
	if i, ok := p.tree.Toggled(); ok {
		row := p.rows[i]
		ui.After(func() { p.toggle(row) })
	}
	if i, ok := p.tree.Chosen(); ok {
		p.choose(p.rows[i])
	}
	if move, ok := p.tree.Dropped(); ok {
		from, to := p.rows[move.From], p.rows[move.To]
		ui.After(func() { p.drop(from, to, move.Where) })
	}
}

func (p *libraryPanel) toggle(row libraryRow) {
	if row.folder != nil && p.made.search.query == "" { // a search opens what it found
		p.expand(row.id(), !p.expanded(row.id()))
	}
}

// choose is a click on a row, or Enter. One that adds to the selection does no more.
func (p *libraryPanel) choose(row libraryRow) {
	p.active = row.id()
	click, _ := ui.Canvas().ClickInfo()
	if p.chosen.Len() > 1 || p.renaming == row.id() || click.Clicks > 1 {
		return
	}
	if row.folder != nil {
		ui.After(func() { p.toggle(row) })
		return
	}
	file := *row.file
	ui.After(func() { p.workspace.openSaved(file, false) })
}

// paintRow is what is under a row: a wash, and a line for the row it is dragged to.
func (p *libraryPanel) paintRow(canvas *gfx.Canvas, row gfx.Rect, i int, look ui.TreeHighlight) {
	switch id := p.rows[i].id(); {
	case id == p.active || p.chosen.Has(p.key(id)):
		canvas.Fill(row, accent)
	case look.Hovered:
		canvas.Fill(row, accent.WithAlpha(accent.Alpha*0.4))
	}
}

func (p *libraryPanel) declareRow(i int) {
	row := p.rows[i]
	content := ui.Column().Basis(0).Grow(1).MinWidth(0).FillHeight().LabelFor(p.tree.RowID(i))
	content.Children(func() {
		line := ui.Row().FillWidth().Height(libraryRowHeight).Shrink(0).Gap(4).Items(ui.Center)
		line.Children(func() {
			if row.folder != nil {
				p.declareFolder(row)
			} else {
				p.declareFile(row.file)
			}
		})
		p.declareMatches(row)
	})
	ui.ContextMenu(content, func(menu *ui.MenuItems) { p.rowMenu(menu, row) })
}

func (p *libraryPanel) declareFolder(row libraryRow) {
	icon := lucide.FolderClosed
	if p.expanded(row.id()) || p.made.search.query != "" {
		icon = lucide.FolderOpen
	}
	ui.Icon(icon).Size(16, 16).Shrink(0).Color(amber500)
	if p.renaming == row.id() {
		p.declareRename()
		return
	}
	ui.Row().Basis(0).Grow(1).MinWidth(0).Gap(7).Children(func() {
		ui.Text(row.folder.Name).FontSize(13).Color(ink).Ellipsis().Shrink(1).MinWidth(0)
		ui.Text(fmt.Sprintf("(%d)", row.files)).FontSize(13).Color(mutedInk).Shrink(0)
	})
	p.declareColor(row.folder.ConnectionID)
	id := row.id()
	add := ui.ButtonBase(tr("New Subfolder")).Size(20, 20).Shrink(0).Radius(4).Center().Hover(ui.Look{}.Background(accent)).Focus(focusLook()).
		Tooltip(tr("New Subfolder")).TooltipOn(ui.TooltipLeft)
	add.Children(func() { ui.Icon(lucide.FolderPlus).Size(14, 14).Color(mutedInk.WithAlpha(0.7)) })
	if add.Clicked() {
		ui.After(func() { p.addFolder(id) })
	}
}

func (p *libraryPanel) declareFile(file *savedFile) {
	w := p.workspace
	ui.Icon(lucide.FileText).Size(14, 14).Shrink(0).Color(blue400)
	if p.renaming == file.ID {
		p.declareRename()
		return
	}
	name := ui.Text(file.Name)
	if slices.ContainsFunc(w.queryTabs(), func(tab *queryTab) bool { return tab.savedID == file.ID && tab.sqlChanged() }) {
		name = ui.Text("* " + file.Name).Bold().Italic()
	}
	name.FontSize(13).Color(ink).Ellipsis().Basis(0).Grow(1).MinWidth(0)
	p.declareColor(file.ConnectionID)
	place, color := tr("Connection deleted"), mutedInk
	if c := w.connection(file.ConnectionID); c != nil {
		place = c.Name
	} else if file.ConnectionID == "" {
		place = tr("Unassociated")
	}
	if file.ID == p.active {
		color = ink
	}
	ui.Text("[" + place + "]").FontSize(13).Color(color).Ellipsis().Shrink(1).MinWidth(0).MaxWidthPercent(45)
}

func (p *libraryPanel) declareColor(connection string) {
	if c := p.workspace.connection(connection); c != nil {
		if color, ok := parseColor(c.Color); ok {
			ui.Row().Size(6, 6).Shrink(0).Radius(3).Background(color)
		}
	}
}

// declareMatches shows the lines of a file that a search in the SQL found. A press opens
// the file there.
func (p *libraryPanel) declareMatches(row libraryRow) {
	if len(row.matches) == 0 {
		return
	}
	ui.Column().FillWidth().PadLeft(16).Gap(2).Children(func() {
		for _, match := range row.matches {
			ui.KeyInt(match.line)
			line := ui.ButtonBase(match.text).FillWidth().Height(18.5).Shrink(0).Gap(6).Items(ui.Center).Radius(4).Hover(ui.Look{}.Background(accent.WithAlpha(accent.Alpha * 0.6)))
			line.Children(func() {
				ui.Text(trf("L%d", match.line)).FontSize(10).Mono().Color(mutedInk.WithAlpha(0.7)).Shrink(0)
				ui.Text(match.text).FontSize(11).Mono().Color(mutedInk).Ellipsis().Basis(0).Grow(1).MinWidth(0).Highlight(p.made.search.query, matchedInk)
			})
			if line.Clicked() {
				file, number := *row.file, match.line
				ui.After(func() {
					p.active = file.ID
					p.workspace.openSaved(file, false).editor.revealLine(number)
				})
			}
		}
		if more := row.total - len(row.matches); more > 0 {
			ui.Text(trf("+ %d more matches", more)).FontSize(11).Color(mutedInk)
		}
	})
}

var matchedInk gfx.Color

var _ = themed(func(pick shades) { matchedInk = pick(gfx.RGBA(255, 210, 48, 0.8), gfx.RGBA(254, 154, 0, 0.4)) })

// revealLine puts the caret at the start of a line, counted from one.
func (e *sqlEditor) revealLine(line int) {
	at := 0
	for range line - 1 {
		next := strings.IndexByte(e.text()[at:], '\n')
		if next < 0 {
			break
		}
		at += next + 1
	}
	e.selectBytes(at, at)
	e.view.Code.Reveal(at)
	e.focus = true
}

// rename makes the name of a row a field with the name selected.
func (p *libraryPanel) rename(id string) {
	library := &p.workspace.library
	name := ""
	if folder := library.folder(id); folder != nil {
		name = folder.Name
	} else if file := library.file(id); file != nil {
		name = sqlSuffix.ReplaceAllString(file.Name, "")
	} else {
		return
	}
	p.renaming, p.active, p.shown, p.typing = id, id, id, false
	p.chosen.Clear()
	p.name.SetText(name)
	p.name.Select(0, len(name))
}

func (p *libraryPanel) declareRename() {
	field := ui.TextFieldBase(&p.name, tr("Name"), "").Basis(0).Grow(1).MinWidth(0).Height(21).FontSize(13).PadX(4).Radius(4).Border(1, primaryInk.WithAlpha(0.5)).
		AutoFocus().OnKey(func(event gfx.KeyEvent) gfx.EventResult {
		if event.Release || event.Key != gfx.KeyEscape {
			return gfx.EventResult{}
		}
		p.renaming = ""
		return gfx.EventResult{Handled: true, Repaint: true}
	})
	focused := p.name.HasEditFocus()
	left := p.typing && !focused
	p.typing = p.typing || focused
	if field.Submitted() || left {
		p.finishRename()
		ui.Canvas().RequestFrame()
	}
}

func (p *libraryPanel) finishRename() {
	w, id, name := p.workspace, p.renaming, strings.TrimSpace(p.name.Text())
	p.renaming = ""
	if name == "" {
		return
	}
	if w.library.folder(id) == nil {
		w.renameSaved(id, name)
		return
	}
	w.changeLibrary(func(library *savedLibrary) error {
		folder := library.folder(id)
		if folder == nil || folder.Name == name {
			return nil
		}
		folder.Name, folder.Updated = name, timestamp()
		return w.core.saveLibrary(savedLibrary{Folders: []savedFolder{*folder}})
	}, nil)
}

// addFolder makes a folder, in another one or at the top, and asks for its name.
func (p *libraryPanel) addFolder(parent string) {
	w := p.workspace
	connection := ""
	if folder := w.library.folder(parent); folder != nil {
		connection = folder.ConnectionID
		p.expand(parent, true)
	} else if len(w.connections) > 0 {
		connection = w.connections[0].ID
	}
	var made savedFolder
	w.changeLibrary(func(library *savedLibrary) error {
		made = library.newFolder(connection, parent, "New Folder")
		return w.core.saveLibrary(savedLibrary{Folders: []savedFolder{made}})
	}, func(err error) {
		if err != nil {
			w.toaster.Show(trf("Failed to create folder: %s", err.Error()), "", ui.ToastError)
			return
		}
		p.field.SetText("")
		p.rename(made.ID)
	})
}

// addQuery makes an empty saved query in a folder, opens it and asks for its name.
func (p *libraryPanel) addQuery(parent string) {
	w := p.workspace
	at := target{}
	if tab := w.tab(); tab != nil {
		at = target{ConnectionID: tab.at.ConnectionID, Database: tab.at.Database}
	} else if len(w.connections) > 0 {
		at = target{ConnectionID: w.connections[0].ID, Database: w.connections[0].Database}
	}
	if folder := w.library.folder(parent); folder != nil {
		p.expand(parent, true)
		if folder.ConnectionID != at.ConnectionID {
			at = target{ConnectionID: folder.ConnectionID}
			if c := w.connection(folder.ConnectionID); c != nil {
				at.Database = c.Database
			}
		}
	}
	file := savedFile{Name: "new_query.sql", ConnectionID: at.ConnectionID, Database: at.Database, FolderID: parent, HasSQL: true}
	w.changeLibrary(func(library *savedLibrary) error {
		if taken, ok := library.checkName(file).(nameTaken); ok {
			file.Name = taken.free
		}
		file = library.addFile(file)
		file.Updated = file.Created
		return w.core.saveLibrary(savedLibrary{Files: []savedFile{file}})
	}, func(err error) {
		if err != nil {
			w.toaster.Show(trf("Failed to save SQL: %s", err.Error()), "", ui.ToastError)
			return
		}
		w.openSaved(file, false).editor.focus = false // the name has the keyboard
		p.field.SetText("")
		p.rename(file.ID)
	})
}

// locate shows a file in the list, opening the folders it is in.
func (p *libraryPanel) locate(id string) {
	library := &p.workspace.library
	file := library.file(id)
	if file == nil {
		return
	}
	p.field.SetText("")
	for folder := library.folder(file.FolderID); folder != nil && !p.expanded(folder.ID); folder = library.folder(folder.ParentID) {
		p.expand(folder.ID, true)
	}
	p.active, p.shown = id, id
}

// selection is the files and folders an action on a row is for: all that are chosen when
// it is one of them.
func (p *libraryPanel) selection(id string) (files, folders []string) {
	library := &p.workspace.library
	if p.chosen.Len() < 2 || !p.chosen.Has(p.key(id)) {
		if library.folder(id) != nil {
			return nil, []string{id}
		}
		return []string{id}, nil
	}
	for _, file := range library.Files {
		if p.chosen.Has(p.key(file.ID)) {
			files = append(files, file.ID)
		}
	}
	for _, folder := range library.Folders {
		if p.chosen.Has(p.key(folder.ID)) {
			folders = append(folders, folder.ID)
		}
	}
	return files, folders
}

func (p *libraryPanel) panelMenu(menu *ui.MenuItems) {
	p.menuItem(menu, "New SQL Folder", lucide.FolderPlus, func() { p.addFolder("") })
	p.menuItem(menu, "New Query", lucide.FilePlus2, func() { p.addQuery("") })
}

func (p *libraryPanel) rowMenu(menu *ui.MenuItems, row libraryRow) {
	w, id := p.workspace, row.id()
	files, folders := p.selection(id)
	if p.active != id && len(files)+len(folders) == 1 {
		p.active = id
		p.chosen.Clear()
		ui.Canvas().RequestFrame()
	}
	if n := len(files) + len(folders); n > 1 {
		moving := slices.Clone(files)
		for _, folder := range folders {
			for _, file := range w.library.filesWithin(folder) {
				if !slices.Contains(moving, file.ID) {
					moving = append(moving, file.ID)
				}
			}
		}
		if len(moving) > 0 {
			menu.Sub(trf("Move %d SQL to Folder...", len(moving)), func(targets *ui.MenuItems) { p.moveMenu(targets, moving) }).Icon(lucide.FolderClosed)
			menu.Separator()
		}
		p.dangerItem(menu, "Batch Delete", func() { p.askDelete(id) })
		menu.Separator()
		p.menuItem(menu, "Clear Selection", lucide.X, p.chosen.Clear)
		return
	}
	if row.folder != nil {
		p.menuItem(menu, "New Subfolder", lucide.FolderPlus, func() { p.addFolder(id) })
		p.menuItem(menu, "New Query", lucide.FilePlus2, func() { p.addQuery(id) })
		menu.Separator()
		p.menuItem(menu, "Rename Folder", lucide.Pencil, func() { p.rename(id) })
		menu.Separator()
		p.dangerItem(menu, "Delete Folder", func() { p.askDelete(id) })
		return
	}
	file := *row.file
	p.menuItem(menu, "Open SQL", lucide.FileText, func() { w.openSaved(file, false) })
	if menu.Item(tr("Open in Current Database")).Icon(lucide.Play).Disabled(w.tab() == nil).Clicked() {
		ui.After(func() { w.openSaved(file, true) })
	}
	menu.Sub(tr("Move to Folder..."), func(targets *ui.MenuItems) { p.moveMenu(targets, []string{id}) }).Icon(lucide.FolderClosed)
	menu.Separator()
	p.menuItem(menu, "Rename SQL", lucide.Pencil, func() { p.rename(id) })
	menu.Separator()
	p.dangerItem(menu, "Delete SQL", func() { p.askDelete(id) })
}

func (p *libraryPanel) dangerItem(menu *ui.MenuItems, label string, act func()) {
	if menu.Item(tr(label)).Icon(lucide.Trash2).Destructive().Clicked() {
		ui.After(act)
	}
}

// moveMenu lists where files can go.
func (p *libraryPanel) moveMenu(menu *ui.MenuItems, files []string) {
	library := &p.workspace.library
	all := func(folder string) bool {
		return !slices.ContainsFunc(files, func(id string) bool {
			file := library.file(id)
			return file != nil && file.FolderID != folder
		})
	}
	menu.RowHeight(24)
	menu.FontSize(13)
	if menu.Item(tr("Unfiled")).Icon(lucide.FolderOpen).Disabled(all("")).Clicked() {
		ui.After(func() { p.move(files, "") })
	}
	if len(library.Folders) > 0 {
		menu.Separator()
	}
	for _, folder := range library.Folders {
		if menu.Item(library.path(folder.ID, " / ")).Icon(lucide.FolderClosed).Disabled(all(folder.ID)).Clicked() {
			ui.After(func() { p.move(files, folder.ID) })
		}
	}
}

func (p *libraryPanel) move(files []string, folder string) {
	w := p.workspace
	w.changeLibrary(func(library *savedLibrary) error {
		return w.core.saveLibrary(savedLibrary{Files: library.place(files, folder, "")})
	}, func(err error) {
		if err != nil {
			w.toaster.Show(trf("Failed to move SQL: %s", err.Error()), "", ui.ToastError)
			return
		}
		p.chosen.Clear()
		w.toaster.Show(trf("Moved %d SQL file(s)", len(files)), "", ui.ToastDefault)
	})
}

// canDrop tells where a row can be dragged. The order inside a folder is only the user's
// while nothing else sorts it.
func (p *libraryPanel) canDrop(from, to int, where ui.TreeDrop) bool {
	source, goal := p.rows[from], p.rows[to]
	if p.chosen.Len() > 1 || p.renaming != "" {
		return false
	}
	if where == ui.TreeDropInside {
		return goal.folder != nil && !(source.folder != nil && p.workspace.library.within(goal.id(), source.id()))
	}
	if p.order != orderByHand || p.made.search.query != "" || (source.folder != nil) != (goal.folder != nil) {
		return false
	}
	return source.folder == nil || !p.workspace.library.within(goal.folder.ParentID, source.id())
}

func (p *libraryPanel) drop(source, goal libraryRow, where ui.TreeDrop) {
	w := p.workspace
	w.changeLibrary(func(library *savedLibrary) error {
		id, parent, before := source.id(), goal.id(), ""
		if where != ui.TreeDropInside {
			parent = goal.parent()
			before = library.beside(source, goal, where == ui.TreeDropAfter)
		}
		if source.folder != nil {
			return w.core.saveLibrary(savedLibrary{Folders: library.placeFolder(id, parent, before)})
		}
		return w.core.saveLibrary(savedLibrary{Files: library.place([]string{id}, parent, before)})
	}, func(err error) {
		if err != nil {
			w.toaster.Show(trf("Failed to move SQL: %s", err.Error()), "", ui.ToastError)
		}
	})
}

func (r libraryRow) parent() string {
	if r.folder != nil {
		return r.folder.ParentID
	}
	return r.file.FolderID
}

// beside is the row that source goes in front of when it is dropped before or after goal,
// or "" for the end.
func (l *savedLibrary) beside(source, goal libraryRow, after bool) string {
	if !after {
		return goal.id()
	}
	var ids []string
	if goal.folder != nil {
		folders := slices.DeleteFunc(slices.Clone(l.Folders), func(f savedFolder) bool { return f.ParentID != goal.parent() || f.ID == source.id() })
		slices.SortFunc(folders, foldersByOrder)
		for _, folder := range folders {
			ids = append(ids, folder.ID)
		}
	} else {
		files := slices.DeleteFunc(slices.Clone(l.Files), func(f savedFile) bool { return f.FolderID != goal.parent() || f.ID == source.id() })
		slices.SortFunc(files, byOrder)
		for _, file := range files {
			ids = append(ids, file.ID)
		}
	}
	if i := slices.Index(ids, goal.id()) + 1; i < len(ids) {
		return ids[i]
	}
	return ""
}

// deleteQuestion asks before saved queries are deleted.
type deleteQuestion struct {
	open           bool
	title, message string
	files, folders []string
	then           func()
}

func (p *libraryPanel) askDelete(id string) {
	library := &p.workspace.library
	files, folders := p.selection(id)
	q := deleteQuestion{open: true, files: files, folders: folders, then: p.chosen.Clear}
	switch folder, file := library.folder(id), library.file(id); {
	case len(files)+len(folders) > 1:
		n := len(files) + len(folders)
		q.title = "Batch Delete"
		q.message = trf("Are you sure you want to delete %d selected items? This action cannot be undone.", n)
		q.then = func() {
			p.chosen.Clear()
			p.workspace.toaster.Show(trf("Successfully deleted %d items", n), "", ui.ToastDefault)
		}
	case folder != nil:
		q.title, q.message = "Delete Folder", trf("Delete “%s” and the SQL files inside it?", folder.Name)
	case file != nil:
		q.title, q.message = "Delete SQL", trf("Delete “%s”?", file.Name)
	default:
		return
	}
	p.question = q
}

func (q *deleteQuestion) declare(w *workspace) {
	if !q.open {
		return
	}
	ui.Key("delete saved")
	ui.Part("cancel")
	cancelID := ui.ID()
	cancel, confirmed := false, false
	dismissed, closed := dialog{title: tr(q.title), width: 380, focus: cancelID}.declare(func() {
		ui.Wrap(tr(q.message)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
	}, func() {
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		confirmed = textButton(tr("Confirm Delete"), dangerButton, nil).Clicked()
	})
	if cancel || confirmed || dismissed || closed {
		q.open = false
	}
	if confirmed {
		w.deleteSaved(q.files, q.folders, q.then)
	}
}

// ask asks whether to delete a saved query, also while the panel is closed.
func (p *libraryPanel) ask(w *workspace, id string) {
	p.use(w)
	p.askDelete(id)
}

// renameIn shows a saved query in the panel with its name to be changed.
func (p *libraryPanel) renameIn(w *workspace, id string) {
	p.use(w)
	p.locate(id)
	p.rename(id)
}

func (p *libraryPanel) use(w *workspace) {
	if p.workspace == nil {
		p.init(w)
	}
}
