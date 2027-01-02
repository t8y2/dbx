package main

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sync"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// The limits of the web client's splitters: usePanelResize.ts, and the shared result
// pane of SqlEditorWorkspace.vue as shares of the room below the toolbar.
const (
	sidebarMin, sidebarMax, sidebarDefault = 240, 800, 260
	resultMin, resultDefault, resultMax    = 0.12, 0.32, 0.80
	splitterThickness                      = 3
)

// layout is how the user arranged the window. It is kept between runs.
type layout struct {
	Window        windowPlace `json:"window"`
	SidebarWidth  float32     `json:"sidebarWidth"`
	SidebarHidden bool        `json:"sidebarHidden"`
	ResultShare   float32     `json:"resultShare"`
	ToolbarLabels bool        `json:"toolbarLabels"`
	TabSort       tabSort     `json:"tabSort"`
	TabMaxWidth   float32     `json:"tabMaxWidth"`
	FullTabTitles bool        `json:"fullTabTitles"`
	TabsAtBottom  bool        `json:"tabsAtBottom"`

	// NameFilters choose what the groups of the sidebar list, and Aliases are other names of
	// databases and schemas there. Both are stored under the keys of the web client.
	NameFilters map[string]objectFilter `json:"sidebarTableNameFilters,omitempty"`
	Aliases     map[string]string       `json:"sidebarDatabaseAliases,omitempty"`

	TabGrouping tabGrouping             `json:"tabGroupMode"`
	TabGroups   map[string]tabGroupLook `json:"tabGroupCustomizations,omitempty"` // by what the tabs have in common

	// TabGroupOrders are the keys of the tab groups in the order they were dragged to.
	TabGroupOrders map[tabGrouping][]string `json:"tabGroupOrders,omitempty"`
	TabMenu        menuArrangement          `json:"tabMenuPreferences"`

	QuickRecent []quickItem `json:"quickOpenRecent,omitempty"` // from the last one on

	LibraryOpen  bool    `json:"libraryOpen"`
	LibraryWidth float32 `json:"libraryWidth"`
	AIWidth      float32 `json:"aiWidth,omitempty"`
	WebSearch    bool    `json:"aiWebSearch,omitempty"` // while it stays on

	PluginOrder     string `json:"pluginOrder,omitempty"`
	PluginList      bool   `json:"pluginList,omitempty"` // in place of cards
	UnsignedPlugins bool   `json:"unsignedPlugins,omitempty"`

	// TableDefaults are the conditions tables open with, by rowKeyOf.
	TableDefaults map[string]tableQuery `json:"tableQueryDefaults,omitempty"`

	// LibraryFolders are the IDs of the open folders between spaces, so layouts compare.
	LibraryFolders string `json:"libraryFolders"`

	// ObjectColumns is the choice of columns of the object browsers, as JSON for the same
	// reason.
	ObjectColumns string `json:"objectColumns"`
	// Export are the last options of a database export.
	Export *dumpOptions `json:"export,omitempty"`
	// BackupDirectory is where the last backup went.
	BackupDirectory string  `json:"backupDirectory,omitempty"`
	TransferStays   bool    `json:"transferStays"` // the dialog of a transfer, once that runs
	TableInfoWidth  float32 `json:"tableInfoWidth"`

	Chart chartLooks `json:"chart"`

	RedisCompact  bool                `json:"redisCompactTree,omitempty"`
	RedisSearches map[string][]string `json:"redisSearches,omitempty"` // of each database, the last one first
	RedisChannels map[string][]string `json:"redisChannels,omitempty"`
	RedisValues   valuePrefs          `json:"redisValues"`

	NacosListShare float32                     `json:"nacosListShare,omitempty"`
	NacosPageSize  int                         `json:"nacosPageSize,omitempty"`
	NacosPins      map[string][]nacosConfigKey `json:"nacosPins,omitempty"`     // by connection and namespace
	Mq             string                      `json:"messageQueues,omitempty"` // an mqLayout, as JSON for the same reason
}

// windowPlace is where the window was. Its size is 0 before it was ever open.
type windowPlace struct {
	X         float32 `json:"x"`
	Y         float32 `json:"y"`
	Width     int     `json:"width"`
	Height    int     `json:"height"`
	Maximized bool    `json:"maximized,omitempty"`
}

// withDefaults fills in what a file does not have and brings the rest into range.
func (l layout) withDefaults() layout {
	if l.SidebarWidth == 0 {
		l.SidebarWidth = sidebarDefault
	}
	if l.ResultShare == 0 {
		l.ResultShare = resultDefault
	}
	l.SidebarWidth = min(max(l.SidebarWidth, sidebarMin), sidebarMax)
	l.ResultShare = min(max(l.ResultShare, resultMin), resultMax)
	if l.TabSort != sortByCreation && l.TabSort != sortByUse && l.TabSort != sortByTitle {
		l.TabSort = manualOrder
	}
	if !slices.Contains([]tabGrouping{byDatabaseType, byDatabase, byConnection, byTree}, l.TabGrouping) {
		l.TabGrouping = noGrouping
	}
	l.TabMaxWidth = max(l.TabMaxWidth, 0)
	if l.Chart.Unit == "" {
		l.Chart.Unit = autoUnit
	}
	return l
}

// layoutFile keeps the layout in the state directory. The other clients keep theirs in
// the browser's storage, so there is nothing of the core's to share.
type layoutFile struct {
	path   string
	mutex  sync.Mutex
	latest layout
}

func (f *layoutFile) load() (layout, error) {
	var l layout
	data, err := os.ReadFile(f.path)
	if err == nil {
		err = json.Unmarshal(data, &l)
	} else if errors.Is(err, fs.ErrNotExist) {
		err = nil
	}
	return l.withDefaults(), err
}

// write stores the last layout given to set. Two writes at once store it twice, never
// an older one last.
func (f *layoutFile) write() error {
	f.mutex.Lock()
	defer f.mutex.Unlock()
	data, err := json.Marshal(f.latest)
	if err != nil {
		return err
	}
	return os.WriteFile(f.path, data, 0o600)
}

func (f *layoutFile) set(l layout) {
	f.mutex.Lock()
	f.latest = l
	f.mutex.Unlock()
}

func newLayoutFile(stateDir string) *layoutFile {
	return &layoutFile{path: filepath.Join(stateDir, "viva-layout.json")}
}

// panes are the splitters of the window and what they last reported.
type panes struct {
	layout          layout
	file            *layoutFile
	sidebar, result ui.SplitterState
	results         gfx.Rect // where the results are shown
	resizing        bool
	// full is the tab whose results fill the window.
	full *queryTab
}

func (p *panes) restore(l layout) {
	p.layout = l
	p.sidebar.Pos = l.SidebarWidth
	p.result.Ratio = 1 - l.ResultShare
}

// keepLayout stores the layout after change.
func (w *workspace) keepLayout(change func(*layout)) {
	change(&w.panes.layout)
	w.panes.file.set(w.panes.layout)
	w.background.run(func() func() {
		err := w.panes.file.write()
		return func() { w.report(err) }
	})
}

// keepSplitters stores the panes' sizes when a drag of a splitter ends.
func (w *workspace) keepSplitters() {
	p := &w.panes
	resizing := p.sidebar.Dragging() || p.result.Dragging()
	if p.resizing && !resizing {
		w.keepLayout(func(l *layout) { l.SidebarWidth, l.ResultShare = p.sidebar.Pos, 1-p.result.Ratio })
	}
	p.resizing = resizing
}

func (w *workspace) showSidebar(show bool) {
	w.keepLayout(func(l *layout) { l.SidebarHidden = !show })
}

// declareSidebarSplitter is the web client's panel-resize-handle: the last three pixels
// of the sidebar, with a line and three dots.
func (p *panes) declareSidebarSplitter() {
	ui.SplitterBase(&p.sidebar).Mins(sidebarMin, 0).Maxs(sidebarMax, 0).Label(tr("Resize sidebar")).
		SplitterThickness(splitterThickness).MarginLeft(-splitterThickness).Draw(drawSidebarSplitter)
}

func drawSidebarSplitter(d *ui.DrawContext) {
	r, dots := d.Rect, mutedInk.WithAlpha(0.75)
	if d.State.Hovered || d.State.Pressed {
		d.Canvas.Fill(r, ring)
		dots = ring
	}
	if d.State.Pressed {
		dots = primaryInk
	}
	d.Canvas.Fill(gfx.Rect{X: r.X + r.Width - 1, Y: r.Y, Width: 1, Height: r.Height}, hairline)
	for i := range 3 {
		d.Canvas.Rounded(gfx.Rect{X: r.X, Y: r.Y + r.Height/2 - 1.5 + float32(i)*5, Width: 3, Height: 3}, 1.5, dots)
	}
}

// declareResultSplitter is the splitpanes__splitter between the editor and its results.
func (p *panes) declareResultSplitter() {
	room := p.result.Span - splitterThickness
	ui.SplitterBase(&p.result).Mins(room*(1-resultMax), room*resultMin).Label(tr("Resize results")).
		SplitterThickness(splitterThickness).Draw(func(d *ui.DrawContext) { drawPaneSplitter(d, true) })
}

// drawPaneSplitter draws a splitter between panes that are below each other or not.
func drawPaneSplitter(d *ui.DrawContext, below bool) {
	line := d.Rect
	if below {
		line.Height = 1
	} else {
		line.Width = 1
	}
	if d.State.Hovered || d.State.Pressed {
		d.Canvas.Fill(d.Rect, ring)
	}
	d.Canvas.Fill(line, hairline)
}
