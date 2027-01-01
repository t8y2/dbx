package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const solrKind tabKind = "solr-admin"

// solrPage is the administration of a Solr server, as SolrAdmin.vue: its views on the left,
// those of the server and those of one of its cores.
type solrPage struct {
	serverPage
	view    string
	core    string
	cores   []solrCore
	shown   *solrView
	of      string // the view that is shown
	failure string
	loading bool
	loads   int
	tree    jsonTree

	analysis solrAnalysisForm
	query    solrQuery
	actions  solrActions
}

// solrView is what the core tells for a view; see solr.rs. Each view has a part of it.
type solrView struct {
	Status       int     `json:"status"`
	Milliseconds float64 `json:"milliseconds"`
	Body         string  `json:"body"`

	System      solrSystem       `json:"system"`
	Outdated    bool             `json:"outdated"`
	Properties  [][2]string      `json:"properties"`
	Loggers     []solrLogger     `json:"loggers"`
	Cores       []solrCore       `json:"cores"`
	Stats       solrStats        `json:"stats"`
	Replication *solrReplication `json:"replication"`
	Follower    [][2]string      `json:"follower"`
	Ping        string           `json:"ping"`
	Directory   string           `json:"cwd"`
	Schema      solrSchema       `json:"schema"`
	Segments    []solrSegment    `json:"segments"`
	Paramsets   []string         `json:"paramsets"`
	Analysis    solrAnalysis     `json:"analysis"`
}

type solrSystem struct {
	Mode       string   `json:"mode"`
	Home       string   `json:"solrHome"`
	CoreRoot   string   `json:"coreRoot"`
	Started    string   `json:"startTime"`
	Uptime     *float64 `json:"uptimeMs"`
	Solr       string   `json:"solrSpec"`
	SolrBuild  string   `json:"solrImpl"`
	Lucene     string   `json:"luceneSpec"`
	LuceneMade string   `json:"luceneImpl"`
	Runtime    string   `json:"jvmRuntime"`
	Processors *int     `json:"processors"`
	Args       []string `json:"args"`

	HeapPercent   *float64 `json:"jvmMemUsedPct"`
	HeapUsed      string   `json:"jvmMemUsed"`
	HeapTotal     string   `json:"jvmMemTotal"`
	MemoryPercent *float64 `json:"physMemUsedPct"`
	MemoryUsed    float64  `json:"physMemUsed"`
	MemoryTotal   float64  `json:"physMemTotal"`
	SwapPercent   *float64 `json:"swapUsedPct"`
	SwapUsed      float64  `json:"swapUsed"`
	SwapTotal     float64  `json:"swapTotal"`
	FilesUsed     *float64 `json:"fdUsed"`
	FilesMost     float64  `json:"fdMax"`
}

type solrLogger struct {
	Name  string `json:"name"`
	Level string `json:"level"`
	Set   bool   `json:"set"`
}

type solrCore struct {
	Name      string   `json:"name"`
	Directory string   `json:"instanceDir"`
	Data      string   `json:"dataDir"`
	Uptime    *float64 `json:"uptime"`
	Documents *int64   `json:"numDocs"`
	Deleted   *int64   `json:"deletedDocs"`
	Size      *float64 `json:"sizeInBytes"`
	Segments  *int64   `json:"segmentCount"`
}

type solrStats struct {
	Modified  string `json:"lastModified"`
	Documents *int64 `json:"numDocs"`
	Most      *int64 `json:"maxDoc"`
	Deleted   *int64 `json:"deletedDocs"`
	Version   *int64 `json:"version"`
	Segments  *int64 `json:"segmentCount"`
	Current   bool   `json:"current"`
	Directory string `json:"directoryImpl"`
}

type solrReplication struct {
	Leader            bool     `json:"isLeader"`
	Size              string   `json:"indexSize"`
	Path              string   `json:"indexPath"`
	Version           string   `json:"indexVersion"`
	Generation        *int64   `json:"generation"`
	ReplicableVersion *int64   `json:"replicableVersion"`
	ReplicableGen     *int64   `json:"replicableGeneration"`
	Enabled           bool     `json:"replicationEnabled"`
	After             []string `json:"replicateAfter"`
}

type solrSchema struct {
	Key     string      `json:"uniqueKey"`
	Fields  []solrField `json:"fields"`
	Dynamic []solrField `json:"dynamicFields"`
	Copies  []struct {
		From string `json:"source"`
		To   string `json:"dest"`
	} `json:"copyFields"`
	Types int `json:"fieldTypeCount"`
}

type solrField struct {
	Name     string `json:"name"`
	Type     string `json:"type"`
	Indexed  bool   `json:"indexed"`
	Stored   bool   `json:"stored"`
	Required bool   `json:"required"`
	Many     bool   `json:"multiValued"`
	Values   bool   `json:"docValues"`
}

// flags are the letters for what a field is.
func (f *solrField) flags() string {
	var flags []string
	for _, flag := range []struct {
		on     bool
		letter string
	}{{f.Indexed, "I"}, {f.Stored, "S"}, {f.Required, "R"}, {f.Many, "M"}, {f.Values, "D"}} {
		if flag.on {
			flags = append(flags, flag.letter)
		}
	}
	return strings.Join(flags, " ")
}

type solrSegment struct {
	Name      string   `json:"name"`
	Documents string   `json:"docs"`
	Deleted   string   `json:"deleted"`
	Size      *float64 `json:"size"`
	Age       string   `json:"age"`
	Source    string   `json:"source"`
}

type solrAnalysis struct {
	Index []solrStage `json:"index"`
	Query []solrStage `json:"query"`
}

type solrStage struct {
	Name   string   `json:"name"`
	Tokens []string `json:"tokens"`
}

type solrAnalysisForm struct {
	field, text, query string
	busy               bool
	failure            string
	result             *solrAnalysis
}

// solrEntry is a view of the list on the left.
type solrEntry struct {
	id, label string
	icon      *gfx.Icon
}

func (e *solrEntry) name() string {
	if e.id == "schema" {
		return trIn("solrAdmin.views.schema", "Schema")
	}
	return tr(e.label)
}

var solrServerViews = []solrEntry{
	{"dashboard", "Dashboard", &lucide.Gauge}, {"logging", "Logging", &lucide.ScrollText}, {"javaProps", "Java Properties", &lucide.Settings2},
	{"threads", "Thread Dump", &lucide.Activity}, {"coreAdmin", "Core Admin", &lucide.Boxes}, {"metrics", "Metrics", &lucide.Gauge},
}

var solrCoreViews = []solrEntry{
	{"overview", "Overview", &lucide.Layers}, {"analysis", "Analysis", &lucide.Search}, {"documents", "Documents", &lucide.FileText},
	{"paramsets", "Paramsets", &lucide.Settings2}, {"files", "Files", &lucide.FileText}, {"ping", "Ping", &lucide.Activity},
	{"plugins", "Plugins / Stats", &lucide.Boxes}, {"query", "Query", &lucide.Play}, {"replication", "Replication", &lucide.Network},
	{"schema", "Schema", &lucide.Database}, {"segments", "Segments info", &lucide.Layers},
}

func (p *solrPage) entry() (entry solrEntry, ofCore bool) {
	for _, entry := range solrCoreViews {
		if entry.id == p.view {
			return entry, true
		}
	}
	for _, entry := range solrServerViews {
		if entry.id == p.view {
			return entry, false
		}
	}
	return solrServerViews[0], false
}

func (w *workspace) openSolr(connectionID string) {
	showPage(w, target{ConnectionID: connectionID}, func() *solrPage { return w.newSolrPage(target{ConnectionID: connectionID}) })
}

func (w *workspace) newSolrPage(at target) *solrPage {
	p := &solrPage{serverPage: w.serverPage(at), view: solrServerViews[0].id}
	p.query.init(p)
	return p
}

func (*solrPage) kind() tabKind               { return solrKind }
func (*solrPage) icon() (gfx.Icon, gfx.Color) { return lucide.CodeXml, otherTabInk }
func (p *solrPage) closed()                   { p.loads++; p.query.rows.closed() }
func (p *solrPage) baseTitle() string {
	return cmp.Or(p.title, p.workspace.connectionName(p.at.ConnectionID)+" - "+tr("Solr Admin"))
}

type solrState struct {
	View string `json:"view"`
	Core string `json:"core,omitempty"`
}

func (p *solrPage) snapshot() savedTab {
	state, _ := json.Marshal(solrState{p.view, p.core})
	return savedTab{State: state}
}

func (w *workspace) reopenSolr(saved savedTab) tabPage {
	p := w.newSolrPage(target{ConnectionID: saved.ConnectionID})
	var state solrState
	_ = json.Unmarshal(saved.State, &state) // the first view is as good
	p.title, p.view, p.core = saved.Title, cmp.Or(state.View, p.view), state.Core
	return p
}

// ask reads a view with what it is asked with, and hands it to done.
func (p *solrPage) ask(view string, with map[string]string, done func(shown *solrView, err error)) {
	w := p.workspace
	request := map[string]string{"connectionId": p.at.ConnectionID, "database": elasticPlace, "view": view, "core": p.core}
	for name, value := range with {
		request[name] = value
	}
	w.background.run(func() func() {
		shown := new(solrView)
		err := w.core.call("solr.view", request, shown)
		return func() { done(shown, err) }
	})
}

// open loads the page for the first time: the cores, and then the view.
func (p *solrPage) open() {
	p.asked, p.loading = true, true
	p.loadCores(p.load)
}

func (p *solrPage) loadCores(then func()) {
	p.ask("cores", nil, func(shown *solrView, err error) {
		p.workspace.noteOpenConnections()
		if err == nil { // without them there are still the views of the server
			p.takeCores(shown.Cores)
		}
		then()
	})
}

func (p *solrPage) takeCores(cores []solrCore) {
	p.cores = cores
	for _, core := range cores {
		if core.Name == p.core {
			return
		}
	}
	if p.core = ""; len(cores) > 0 {
		p.core = cores[0].Name
	}
}

// load reads the view that is chosen.
func (p *solrPage) load() {
	p.loads++
	p.loading, p.failure = false, ""
	if _, ofCore := p.entry(); ofCore && p.core == "" || p.view == "analysis" {
		p.shown, p.of = nil, p.view
		return
	}
	p.loading = true
	load, view := p.loads, p.view
	p.ask(view, nil, func(shown *solrView, err error) {
		p.workspace.noteOpenConnections()
		if p.loads != load {
			return
		}
		if p.loading = false; err != nil {
			p.shown, p.failure = nil, err.Error()
			return
		}
		p.shown, p.of = shown, view
		if view == "coreAdmin" {
			p.takeCores(shown.Cores)
		}
		if view == "query" {
			p.query.paramsets = shown.Paramsets
			return
		}
		depth := 1
		if _, drawn := solrBodies[view]; !drawn || view == "ping" {
			depth = 2
		}
		p.tree.show(shown.Body, depth)
	})
}

func (p *solrPage) choose(view string) {
	if view == "documents" {
		p.workspace.openDocuments(objectRequest{target: target{ConnectionID: p.at.ConnectionID, Database: elasticPlace}, Name: p.core, Kind: collectionKind, TableType: "SEARCH_INDEX"}, false)
		return
	}
	if p.view != view {
		p.view, p.shown = view, nil
		p.load()
	}
}

func (p *solrPage) chooseCore(core string) {
	p.core = core
	p.analysis = solrAnalysisForm{field: p.analysis.field, text: p.analysis.text, query: p.analysis.query}
	p.query.forget()
	if _, ofCore := p.entry(); ofCore {
		p.load()
	}
}

// names are those of the cores to choose from, and "" while none is chosen.
func (p *solrPage) names(chosen string) []string {
	var names []string
	if chosen == "" {
		names = append(names, "")
	}
	for _, core := range p.cores {
		names = append(names, core.Name)
	}
	return names
}

func (p *solrPage) analyse() {
	a := &p.analysis
	if a.busy || strings.TrimSpace(a.field) == "" || a.text == "" {
		return
	}
	a.busy, a.failure = true, ""
	core := p.core
	p.ask("analyse", map[string]string{"field": strings.TrimSpace(a.field), "text": a.text, "query": a.query}, func(shown *solrView, err error) {
		if a.busy = false; p.core != core {
			return
		}
		if a.result = nil; err != nil {
			a.failure = err.Error()
			return
		}
		a.result = &shown.Analysis
	})
}

// The commands for cores.

type solrAction struct {
	id, label string
	danger    bool
}

func (a *solrAction) name() string {
	if a.id == "SWAP" {
		return trIn("solrAdmin.actions.swap", "Swap")
	}
	return tr(a.label)
}

var (
	solrReload, solrUnload = solrAction{"RELOAD", "Reload", false}, solrAction{"UNLOAD", "Unload", true}
	solrRename, solrSwap   = solrAction{"RENAME", "Rename", false}, solrAction{"SWAP", "Swap", false}
	solrDisable            = solrAction{"disablereplication", "Disable Replication", true}
	solrEnable             = solrAction{"enablereplication", "Enable Replication", false}
)

// solrActions are the dialogs for the cores: one that asks before a command, and one that
// makes a core.
type solrActions struct {
	open    bool
	action  solrAction
	core    string
	other   string // the new name, or the core to swap with
	busy    bool
	failure string

	creating             bool
	name, set, directory string
}

func (p *solrPage) askCommand(action solrAction, core string) {
	p.actions = solrActions{open: true, action: action, core: core}
}

// solrCommand is the path of a command for a core.
func solrCommand(action solrAction, core, other string) string {
	if action == solrDisable || action == solrEnable {
		return fmt.Sprintf("/%s/replication?command=%s", url.PathEscape(core), action.id)
	}
	query := url.Values{"action": {action.id}, "core": {core}}
	if action == solrRename || action == solrSwap {
		query.Set("other", other)
	}
	return "/admin/cores?" + query.Encode()
}

func (p *solrPage) send(path, done string) {
	a, w := &p.actions, p.workspace
	at := target{ConnectionID: p.at.ConnectionID, Database: elasticPlace}
	w.guardMongo(at, "Solr Admin", "GET "+path, func() {
		a.busy, a.failure = true, ""
		w.background.run(func() func() {
			err := w.core.call("solr.command", struct {
				target
				Path string `json:"path"`
			}{at, path}, new(any))
			return func() {
				if a.busy = false; err != nil {
					a.failure = trf("Core admin action failed: %s", err.Error())
					return
				}
				a.open, a.creating = false, false
				w.toast(done)
				w.metadata.forget(at.ConnectionID)
				w.sidebar.schemaChanged(target{ConnectionID: at.ConnectionID})
				p.loadCores(p.load)
			}
		})
	})
}

func (p *solrPage) run() {
	a := &p.actions
	p.send(solrCommand(a.action, a.core, strings.TrimSpace(a.other)), trf(`%s on "%s" succeeded`, a.action.name(), a.core))
}

func (p *solrPage) create() {
	a := &p.actions
	name := strings.TrimSpace(a.name)
	query := url.Values{"action": {"CREATE"}, "name": {name}, "configSet": {firstText(strings.TrimSpace(a.set), "_default")}}
	if directory := strings.TrimSpace(a.directory); directory != "" {
		query.Set("instanceDir", directory)
	}
	p.send("/admin/cores?"+query.Encode(), trf(`%s on "%s" succeeded`, tr("Create Core"), name))
}

func (a *solrActions) declare(p *solrPage) {
	switch {
	case a.open:
		a.declareCommand(p)
	case a.creating:
		a.declareCreation(p)
	}
}

func (a *solrActions) declareCommand(p *solrPage) {
	cancelID := dialogPart("solr command", "cancel")
	needs := a.action == solrRename || a.action == solrSwap
	usable := !a.busy && (!needs || strings.TrimSpace(a.other) != "")
	shown := dialog{name: "solr command", title: a.action.name(), icon: &lucide.TriangleAlert, width: 384, fills: needs}
	if !needs {
		shown.focus = cancelID // the others begin with what is asked for
	}
	cancel, agreed := false, false
	dismissed, closed := shown.declare(func() {
		ui.Column().FillWidth().PadY(12).Gap(12).Children(func() {
			ui.Wrap(trf(`Run %s on core "%s"?`, a.action.name(), a.core)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			switch a.action {
			case solrRename:
				titled("New core name", func() {
					agreed = ui.TextField(&a.other, tr("New core name"), a.core).FillWidth().Height(32).Mono().FontSize(12).Submitted()
				}).FillWidth()
			case solrSwap:
				names := slices.DeleteFunc(p.names(a.other), func(name string) bool { return name == a.core })
				titled("Swap with core", func() {
					ui.Select(&a.other, names, func(name string) string { return firstText(name, tr("Select core")) }).Label(tr("Swap with core")).FillWidth().Height(32)
				}).FillWidth()
			}
			a.declareFailure()
		})
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Hit(cancelID, tr("Cancel")).Disabled(a.busy).Clicked()
		kind := primaryButton
		if a.action.danger {
			kind = dangerButton
		}
		agreed = enabled(textButton(a.action.name(), kind, nil), usable).Clicked() || agreed
	})
	if agreed && usable {
		ui.After(p.run)
	}
	if (cancel || dismissed || closed) && !a.busy {
		a.open = false
	}
}

func (a *solrActions) declareFailure() {
	if a.failure != "" {
		ui.Wrap(a.failure).FontSize(12).LineHeight(16).Color(danger).FillWidth()
	}
}

func (a *solrActions) declareCreation(p *solrPage) {
	cancel, agreed := false, false
	dismissed, closed := dialog{title: tr("Create Core"), width: 384, fills: true}.declare(func() {
		ui.Column().FillWidth().PadY(12).Gap(12).Children(func() {
			field := func(caption string, value *string, example string) {
				ui.Column().FillWidth().Gap(4).Children(func() {
					fieldLabel(caption)
					if ui.TextField(value, caption, example).FillWidth().Height(32).Mono().FontSize(12).Submitted() {
						agreed = true
					}
				})
			}
			field(trIn("solrAdmin.core.name", "Core"), &a.name, "new_core")
			field("configSet", &a.set, "_default")
			field(fmt.Sprintf("instanceDir (%s)", tr("optional")), &a.directory, "")
			a.declareFailure()
		})
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Disabled(a.busy).Clicked()
		agreed = enabled(textButton("Create Core", primaryButton, nil), !a.busy && strings.TrimSpace(a.name) != "").Clicked() || agreed
	})
	if agreed && !a.busy && strings.TrimSpace(a.name) != "" {
		ui.After(p.create)
	}
	if (cancel || dismissed || closed) && !a.busy {
		a.creating = false
	}
}

// solrAgo is how long ago a time was.
func solrAgo(text string, now time.Time) string {
	at, err := time.Parse(time.RFC3339, text)
	if err != nil {
		return firstText(text, "-")
	}
	switch gone := max(now.Sub(at), 0); {
	case gone < time.Minute:
		return tr("just now")
	case gone < time.Hour:
		return trf("about %d minutes ago", int(gone.Minutes()))
	case gone < 48*time.Hour:
		return trf("about %d hours ago", int(gone.Hours()))
	default:
		return trf("about %d days ago", int(gone.Hours()/24))
	}
}

// solrDuration is a number of milliseconds in its two largest units.
func solrDuration(ms *float64) string {
	if ms == nil {
		return "-"
	}
	seconds := int(*ms / 1000)
	days, hours, minutes := seconds/86400, seconds%86400/3600, seconds%3600/60
	switch {
	case days > 0:
		return fmt.Sprintf("%dd %dh", days, hours)
	case hours > 0:
		return fmt.Sprintf("%dh %dm", hours, minutes)
	case minutes > 0:
		return fmt.Sprintf("%dm %ds", minutes, seconds%60)
	}
	return fmt.Sprintf("%ds", seconds)
}

func solrSize(bytes *float64) string {
	if bytes == nil || *bytes < 0 {
		return "-"
	}
	units := []string{"B", "KB", "MB", "GB", "TB"}
	size, unit := *bytes, 0
	for ; size >= 1024 && unit < len(units)-1; unit++ {
		size /= 1024
	}
	if unit == 0 {
		return fmt.Sprintf("%.0f B", size)
	}
	return fmt.Sprintf("%.1f %s", size, units[unit])
}

func solrCount(n *int64) string {
	if n == nil {
		return "-"
	}
	return fmt.Sprint(*n)
}
