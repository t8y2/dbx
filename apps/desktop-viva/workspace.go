package main

import (
	"encoding/json"
	"slices"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// connection is a saved DBX connection: what the interface reads of its
// ConnectionConfig.
type connection struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	DatabaseType string `json:"db_type"`
	Database     string `json:"database"`
	Host         string `json:"host"`
	Port         int    `json:"port"`
	Username     string `json:"username"`

	DriverProfile string `json:"driver_profile"`
	DriverLabel   string `json:"driver_label"`
	PluginID      string `json:"plugin_id"`
	Provider      string `json:"plugin_connection_provider"` // which of the plugin's
	ProviderType  string `json:"plugin_connection_type"`
	DefaultSchema string `json:"default_schema"`
	// Shown changes with the databases and schemas that are to be shown.
	Shown      string `json:"shown"`
	HidesUsers bool   `json:"hides_users"`
	HidesLinks bool   `json:"hides_links"`
	LoadsAll   bool   `json:"loads_all"` // all tables of a database at once
	connectionLook
}

// connectionLook is how a connection shows, which has nothing to do with its content.
type connectionLook struct {
	Color               string `json:"color"`
	Note                string `json:"note"`
	ReadOnly            bool   `json:"read_only"`
	Decoded             bool   `json:"decoded"` // read-only for its character set
	Production          bool   `json:"is_production"`
	ProductionDatabases string `json:"production_databases"` // one on a line
	BadgeScope          string `json:"production_badge_scope"`
	Redis               string `json:"redis"`     // a redisLook as JSON
	Consul              string `json:"consul"`    // consulSettings as JSON
	Nacos               string `json:"nacos"`     // a nacosLook
	Mq                  string `json:"mq"`        // an mqLook as JSON
	Watermark           string `json:"watermark"` // a watermark as JSON
}

// workspace is the window: the connections beside the open tabs. Each area keeps its
// own state in its own file and reaches the others only through the methods here.
type workspace struct {
	core        *coreSession
	background  background
	web         app.WebHost  // for the pages of plugins
	webReady    bool         // it takes pages, which is after the first paint
	outside     app.Delivery // takes what opens a dialog of the system and no click has asked for
	connections []connection
	open        []string // the connections in use, as of the last look
	resultFile  string

	metadata       metadata
	conditions     conditionHistory
	parameters     parameterHistory
	rowKeys        map[string][]string // the columns that tell rows apart, by rowKeyOf
	sidebar        sidebar
	asideFront     string // the page beside the tabs that was drawn last
	backups        backups
	tabs           []tabPage // of all groups
	groups         []*editorGroup
	focused        *editorGroup // the one in use; see group
	nextGroup      int
	stacked        bool   // the groups are below each other
	pressing       bool   // the pointer was down in the last paint
	keyboard       gfx.ID // what had the keyboard in the last paint
	keyboardLeaves bool   // the page that has the keyboard is not the one in use any more
	keyboardMoved  bool
	nextTab        int
	recent         []tabPage // in the order they were last shown
	visits         tabVisits
	closed         []closedTab
	closing        []tabPage // asked to close, waiting for an answer
	quit           quitting
	tray           trayState
	asked          bool // this run was started with something to show
	trace          *trace

	look         appearance
	watching     bool // the system's look
	panes        panes
	tabDrag      tabDrag
	renaming     tabRename
	switcher     tabSwitcher
	quick        quickOpen
	native       *app.Window // once it is open
	recents      recents
	tools        bool // the menu of the toolbar is open
	squeeze      int  // how far the right side of a narrow toolbar has given way
	groupEditor  tabGroupEditor
	menuEditor   menuEditor
	groupDrag    tabGroupDrag
	suffixEditor suffixEditor
	dialog       connectionDialog
	sshHosts     []sshHost
	questions    serverQuestions
	passwords    passwordQuestions
	transfer     connectionTransfer
	unlocks      writeUnlocks
	batch        *batchTest
	copying      connectionCopy
	dock         dock
	ai           assistant
	library      sqlLibrary
	settings     settingsPage
	drivers      driverStore
	plugins      pluginStore
	sessionFile  *sessionFile
	toaster      ui.Toaster
	changes      changes
	routine      routineDialog
	links        linkDialog // of Oracle
	mongo        mongoParts
	elastic      elasticParts
	meili        meiliIndexForm
	hbase        hbaseTableForm
	fanOut       fanOut
	redis        redisDialogs
	nacos        nacosDialogs
	keysAccess   map[string]keysAccess // of the users of etcd, by connection
	admin        adminForms
	height       float32 // of the window, for dialogs that fill it

	tasks          taskList
	dump           databaseExport
	tableDump      tableDump
	tableForms     tableForms
	dictionary     dataDictionary
	imports        tableImport
	script         sqlFileRun
	resultTransfer resultTransfer
	dataTransfer   dataTransfer
	diagram        schemaDiagram
	diagrams       *arrangementFile
	gate           writeGate
	comparable     comparableConnections
	dataCompare    dataCompare
	schemaCompare  schemaCompare
	mcp            mcpAsking
}

func (w *workspace) connection(id string) *connection {
	for i := range w.connections {
		if w.connections[i].ID == id {
			return &w.connections[i]
		}
	}
	return nil
}

// page is the active tab, or nil when none is open.
func (w *workspace) page() tabPage { return w.group().active }

// tab is the active tab when it has an editor or the rows of a table, and else nil.
func (w *workspace) tab() *queryTab {
	tab, _ := w.page().(*queryTab)
	return tab
}

// queryTabs are the tabs with an editor or the rows of a table.
func (w *workspace) queryTabs() []*queryTab {
	var tabs []*queryTab
	for _, page := range w.tabs {
		if tab, ok := page.(*queryTab); ok {
			tabs = append(tabs, tab)
		}
	}
	return tabs
}

func (w *workspace) newTab(title string, at target, sql string) *queryTab {
	w.nextTab++
	tab := newQueryTab(w, w.nextTab, title, at)
	tab.editor.setText(sql)
	tab.saved = sql
	return tab
}

// openQuery opens a tab on a database with sql in its editor and shows it. A tab
// without a title is named after its connection.
func (w *workspace) openQuery(title string, at target, sql string) *queryTab {
	tab := w.newTab(title, at, sql)
	w.insertTab(len(w.tabs), tab)
	return tab
}

// forgetConnection drops a deleted connection and closes its tabs.
func (w *workspace) forgetConnection(id string) {
	w.connections = slices.DeleteFunc(w.connections, func(c connection) bool { return c.ID == id })
	w.closed = slices.DeleteFunc(w.closed, func(tab closedTab) bool { return tab.ConnectionID == id })
	var tabs []tabPage
	for _, tab := range w.tabs {
		if tab.place().ConnectionID == id {
			tabs = append(tabs, tab)
		}
	}
	w.closeTabs(tabs)
	w.metadata.forget(id)
}

// report shows an error the user did not see happen. It ignores nil.
func (w *workspace) report(err error) {
	if err != nil && !isCancelled(err) {
		w.toaster.Show(said(err.Error()), "", ui.ToastError)
	}
}

func (w *workspace) view() {
	w.background.apply()
	w.refreshRestored()
	w.followSystemLook()
	w.declareShortcuts()
	page := ui.Column().Fill().Background(paper)
	page.Draw(func(d *ui.DrawContext) { w.height = d.Rect.Height })
	page.Children(func() {
		if tab := w.fullResults(); tab != nil {
			ui.KeyInt(tab.id)
			ui.Column().Fill().Children(func() { tab.results.declare(tab) })
			return
		}
		w.declareToolbar()
		ui.Row().FillWidth().Basis(0).Grow(1).Children(func() {
			w.declareShortcutRail("left")
			if !w.panes.layout.SidebarHidden {
				ui.Column().Width(w.panes.sidebar.Pos).Shrink(0).FillHeight().Children(func() { w.sidebar.declare(w) })
				w.panes.declareSidebarSplitter()
			}
			w.declareDock(w.declareContent)
			w.declareShortcutRail("right")
		})
	})
	w.declareTabGhost()
	w.recents.declare(w)
	w.quick.declare(w)
	w.switcher.declare(w)
	w.groupEditor.declare(w)
	w.menuEditor.declare(w)
	w.suffixEditor.declare(w)
	w.declareConnectionDialog()
	w.declareDriverPrompt()
	w.declareDatabaseExport()
	w.declareTableExport()
	w.tableForms.declare(w)
	w.dictionary.declare(w)
	w.declareImport()
	w.declareBackupForm()
	w.declareBackupNaming()
	w.declareBackupDeletion()
	w.declareScheduleDeletion()
	w.declareScript()
	w.declareDataTransfer()
	w.resultTransfer.declare(w)
	w.declareSchemaCompare()
	w.declareDataCompare()
	w.declareDiagram()
	w.mongo.declare(w)
	w.elastic.declare(w)
	w.meili.declare(w)
	w.hbase.declare(w)
	w.gate.declare(w)
	w.admin.declare(w)
	w.fanOut.declare(w)
	w.changes.declare(w)
	w.routine.declare(w)
	w.links.declare(w)
	w.redis.declare(w)
	w.nacos.declare(w)
	// What a connection asks is over the dialog that opened it.
	w.declareApproval()
	w.declareServerQuestion()
	w.declarePasswordQuestion()
	w.declareReconnectQuestion()
	w.sidebar.customizer.declare(w)
	w.sidebar.ddl.declare(&w.sidebar)
	w.sidebar.source.declare(w)
	w.declareTransfer()
	w.declareUnlockQuestion()
	w.declareBatchTest()
	w.declareCopyQuestion()
	w.declareCloseQuestion()
	w.declareBackupQuestion()
	w.declareCloseChoice()
	w.library.saving.declare(w)
	w.library.panel.question.declare(w)
	w.declareSettingsQuestion()
	w.declareSyncChoice()
	w.declarePutBack()
	ui.Toasts(&w.toaster)
	w.tasks.answerToasts(w)
	w.keepSplitters()
	w.keepSession()
	w.trace.record(w)
}

// declareContent is the page beside the sidebar: the groups of tabs, over the results of
// the query in use once it has any.
func (w *workspace) declareContent() {
	page := w.page()
	if w.asideOpen() && (w.aside() || page == nil) {
		if !w.aside() {
			switch {
			case w.drivers.open:
				w.showAside(&w.drivers.front)
			case w.plugins.open:
				w.showAside(&w.plugins.front)
			default:
				w.showAside(&w.settings.front)
			}
		}
		w.declareSettingsPage()
		return
	}
	if page == nil {
		w.declareWelcome()
		return
	}
	tab := w.outputTab()
	if tab != nil && tab.hidden {
		tab = nil
	}
	w.followPointer(tab)
	output := tab != nil
	box := ui.Column().FillWidth()
	if output {
		box.Height(w.panes.result.Pos).Shrink(0)
	} else {
		box.Basis(0).Grow(1)
	}
	box.Children(func() { w.declareGroups(slices.Clone(w.groups)) })
	w.keyboardLeaves = false
	if output {
		w.panes.declareResultSplitter()
		ui.KeyInt(tab.id)
		ui.Column().FillWidth().Basis(0).Grow(1).Draw(func(d *ui.DrawContext) { w.panes.results = d.Rect }).
			Children(func() { tab.results.declare(tab) })
	}
}

// followSystemLook watches the system's light or dark look for the theme that follows
// it. It starts here because the watch belongs to the running window.
func (w *workspace) followSystemLook() {
	if !w.watching {
		w.watching = true
		app.WatchSystemAppearance(w.background.invalidate.Invalidate)
	}
	dark := w.look.dark
	if w.look.use(w.look.mode); w.look.dark != dark {
		ui.Canvas().RequestFrame()
	}
}

// parseConnections reads one ConnectionConfig or an array of them.
func parseConnections(data []byte) ([]json.RawMessage, []connection, error) {
	var configs []json.RawMessage
	if err := json.Unmarshal(data, &configs); err != nil {
		configs = []json.RawMessage{data}
	}
	connections := make([]connection, len(configs))
	for i, config := range configs {
		if err := json.Unmarshal(config, &connections[i]); err != nil {
			return nil, nil, err
		}
	}
	return configs, connections, nil
}
