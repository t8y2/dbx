package main

import (
	"encoding/json"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// tabKind tells the kinds of tabs apart, under the names of the web client's tab modes.
type tabKind string

const (
	queryKind     tabKind = "query"
	dataKind      tabKind = "data"
	structureKind tabKind = "structure"
)

// tabPage is a tab of the window with the page it shows. The tab bar, closing, reopening and
// restoring know tabs only through it. A new kind embeds a tabHead, which has the answers
// most kinds give, adds what is missing, gets a case in reopen, and is opened with
// insertTab.
type tabPage interface {
	head() *tabHead
	kind() tabKind
	place() target     // what it works on, for its color and its connection
	baseTitle() string // the name before it is told from others: the one it was given, or else the page's
	icon() (gfx.Icon, gfx.Color)
	facts() [][2]string // the lines of the card under the tab
	declare()           // the page, below the tab bar

	changed() bool // its text is nowhere else: the star before the name
	unsaved() bool // closing it loses something
	// save stores what closing would lose. The tab is on screen, to ask and to show an
	// error.
	save(done func(saved bool))
	// drafted reports changes for the database, which the session does not keep, and
	// saveDrafts writes them there as save does.
	drafted() bool
	saveDrafts(done func(saved bool))
	discardDrafts()
	// takeKeyboard has the page take the keyboard when it is next shown, and reports
	// whether it does. Otherwise the page before it only loses it.
	takeKeyboard() bool
	load()              // it was opened again and may read what it shows
	closed()            // it was taken out of the window
	snapshot() savedTab // what only the page knows of it; see saveTab
}

// tabHead is what every tab has: its name and its place in the window.
type tabHead struct {
	workspace *workspace
	id        int
	title     string // the name it was given, or "" for the page's

	number   int    // tells it from other tabs named numbered
	numbered string // the name number was given for
	suffix   string // takes the place of the number
	hit      gfx.ID // its place in the tab bar

	group  *editorGroup
	pinned bool
}

func (h *tabHead) head() *tabHead           { return h }
func (*tabHead) facts() [][2]string         { return nil }
func (*tabHead) changed() bool              { return false }
func (*tabHead) unsaved() bool              { return false }
func (*tabHead) save(done func(bool))       { done(true) }
func (*tabHead) drafted() bool              { return false }
func (*tabHead) saveDrafts(done func(bool)) { done(true) }
func (*tabHead) discardDrafts()             {}
func (*tabHead) takeKeyboard() bool         { return false }
func (*tabHead) load()                      {}
func (*tabHead) closed()                    {}
func (*tabHead) snapshot() savedTab         { return savedTab{} }

// savedTab is what it takes to open a tab again, after closing it or in the next run.
type savedTab struct {
	Kind         tabKind `json:"mode"`
	ID           int     `json:"id"` // in the order the tabs were opened
	Title        string  `json:"title,omitempty"`
	Suffix       string  `json:"titleSuffix,omitempty"`
	Pinned       bool    `json:"pinned,omitempty"`
	Group        int     `json:"group,omitempty"` // its place in session.Groups
	ConnectionID string  `json:"connectionId"`
	Database     string  `json:"database"`
	Schema       string  `json:"schema,omitempty"`
	SQL          string  `json:"sql"`
	// Original is the SQL that is not a change, when it is not SQL.
	Original *string `json:"originalSql,omitempty"`
	SavedID  string  `json:"savedSqlId,omitempty"`
	Path     string  `json:"externalSqlPath,omitempty"`
	Language string  `json:"mongoQueryLanguage,omitempty"` // "sql" in place of the MongoDB shell
	// Object is what the sidebar opened the tab on.
	Object *treeObject `json:"object,omitempty"`
	// Selection is in characters, from where it began to the caret, and Scroll across
	// and down.
	Selection [2]int     `json:"editorSelection"`
	Scroll    [2]float32 `json:"editorViewport"`
	Bookmarks []int      `json:"editorBookmarks,omitempty"` // lines, from one
	// State is what only the tab's own kind knows.
	State json.RawMessage `json:"state,omitempty"`

	number int
}

func (s savedTab) place() target {
	return target{ConnectionID: s.ConnectionID, Database: s.Database, Schema: s.Schema}
}

// reopen makes the tab again. It runs nothing: a page that shows data waits to be asked
// for it. A kind this client does not have is nil.
func (w *workspace) reopen(saved savedTab) tabPage {
	var tab tabPage
	switch saved.Kind {
	case queryKind:
		tab = w.reopenQuery(saved)
	case dataKind, structureKind:
		tab = w.reopenTable(saved)
	case searchKind:
		tab = w.reopenSearch(saved)
	case documentsKind:
		tab = w.reopenDocuments(saved)
	case vectorsKind:
		tab = w.reopenVectors(saved)
	case hbaseKind:
		tab = w.reopenHBase(saved)
	case meiliKind:
		tab = w.reopenMeili(saved)
	case meiliSysKind:
		tab = w.reopenMeiliServer(saved)
	case solrKind:
		tab = w.reopenSolr(saved)
	case bucketsKind, bucketKind:
		if tab = w.reopenStored(saved); tab == nil {
			return nil
		}
	case keysKind:
		tab = w.reopenKeys(saved)
	case etcdDashboardKind:
		tab = w.reopenEtcdDashboard(saved)
	case etcdUsersKind:
		tab = w.reopenEtcdUsers(saved)
	case redisKind:
		tab = w.reopenRedis(saved)
	case redisDashboardKind:
		tab = w.reopenRedisDashboard(saved)
	case consulKind:
		tab = w.reopenConsul(saved)
	case consulOverviewKind:
		tab = w.reopenConsulOverview(saved)
	case nacosKind:
		tab = w.reopenNacos(saved)
	case nacosDashboardKind:
		tab = w.reopenNacosDashboard(saved)
	case nacosAccessKind:
		tab = w.reopenNacosAccess(saved)
	case mqKind:
		tab = w.reopenMq(saved)
	case mqttKind:
		tab = w.reopenMqtt(saved)
	case pluginKind:
		if tab = w.reopenPluginView(saved); tab == nil {
			return nil
		}
	case filesKind:
		if tab = w.reopenFiles(saved); tab == nil {
			return nil
		}
	case objectsKind, databasesKind, usersKind, sessionsKind, dashboardKind:
		tab = w.reopenPage(saved)
	default:
		return nil
	}
	tab.head().suffix, tab.head().pinned = saved.Suffix, saved.Pinned
	return tab
}

// saveTab is the tab as its page describes it, with what every tab has.
func saveTab(page tabPage) savedTab {
	saved, h := page.snapshot(), page.head()
	saved.Kind, saved.ID, saved.Title, saved.number = page.kind(), h.id, h.title, h.number
	saved.ConnectionID, saved.Database, saved.Schema = page.place().ConnectionID, page.place().Database, page.place().Schema
	saved.Suffix, saved.Pinned = h.suffix, h.pinned
	saved.Group = max(slices.Index(h.workspace.groups, h.group), 0)
	return saved
}

// tabSuffix is what tells a tab from others of the same name: the suffix it was given, its
// number, or "".
func tabSuffix(page tabPage) string {
	h := page.head()
	if h.suffix != "" {
		return h.suffix
	}
	if h.number == 0 || h.numbered != page.baseTitle() {
		return ""
	}
	return strconv.Itoa(h.number)
}

func fullTitle(page tabPage) string {
	return strings.TrimSuffix(page.baseTitle()+" "+tabSuffix(page), " ")
}

// kindIcon is the picture of a kind of tab.
func kindIcon(kind tabKind) gfx.Icon {
	switch kind {
	case dataKind:
		return lucide.Table
	case documentsKind:
		return lucide.Table
	case vectorsKind:
		return lucide.TableProperties
	case structureKind:
		return lucide.PencilRuler
	case searchKind:
		return lucide.Search
	case bucketsKind, bucketKind:
		return lucide.Archive
	case keysKind:
		return lucide.KeyRound
	case redisKind:
		return lucide.Database
	case nacosKind:
		return lucide.Network
	}
	if page, ok := pageKinds[kind]; ok {
		return *page.icon
	}
	return lucide.FileCode
}

// kindLabel is the name of a kind of tab.
func kindLabel(kind tabKind) string {
	switch kind {
	case dataKind:
		return "Table"
	case documentsKind:
		return "MongoDB"
	case vectorsKind:
		return "Vector"
	case structureKind:
		return "Edit Structure"
	case searchKind:
		return "Search Database"
	case bucketsKind, bucketKind:
		return "GridFS"
	case keysKind:
		return "Keys"
	case redisKind:
		return "Redis"
	case nacosKind:
		return "Nacos"
	}
	if page, ok := pageKinds[kind]; ok {
		return page.label
	}
	return "SQL"
}

// connectionName is the name of a connection, or its ID when it is gone.
func (w *workspace) connectionName(id string) string {
	if connection := w.connection(id); connection != nil {
		return connection.Name
	}
	return id
}
