package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// connectionDialog adds and edits connections. Its parts are in connection_basic.go,
// connection_tls.go, connection_tunnel.go and connection_advanced.go, one for each tab.
type connectionDialog struct {
	open      bool
	editing   bool // a saved connection, whose type is given
	filtering bool // only what of the connection shows is being chosen
	picking   bool // the type of a new one is being chosen
	picker    kindPicker
	tab       connectionTab
	kind      *connectionKind
	config    connectionConfig
	limits    timeLimits
	fieldStates
	meili meiliAddress

	salesforce salesforceSignIn

	url        string               // pasted, to fill in the connection from
	applied    string               // the last one that was
	markCustom *ui.ColorPickerState // for the watermark
	custom     *ui.ColorPickerState // outlives the dialog, which closes while it is painted
	layer      string               // the ID of the one being edited
	agent      agentKeys
	profiles   []transportLayer
	drag       ui.DragState
	protects   bool // production safeguards are on, also while no database is chosen

	parameters     parameterEditor
	databases      databasePicker
	scope          scopePicker
	everyNamespace bool // of Nacos shows, also those that come later

	task      int // tells the reply of the last test or save from one it replaced
	busy      dialogWork
	group     string // that a new connection goes in
	otherPort int    // of the other mode of an Elasticsearch connection
	byURL     bool   // a MongoDB server is entered as a connection string
	showNotes bool   // of all connections, in the sidebar
	tested    []byte // the connection that its information is about
	outcome   string // what the last work said
	failed    bool
	outcomes  []byte // the connection it was said about
	explain   bool   // the error is shown in full
	again     bool   // it was read: the keyboard goes to the button that tests
	showsInfo bool   // the information about the server is shown in full

	needs    neededDriver
	hosts    hostList          // of a cluster
	away     bool              // while the driver manager is shown in its place
	asked    bool              // for the JDBC drivers there are
	manual   bool              // the files of the driver are shown
	kerberos bool              // chosen, while there is no principal yet
	spanner  string            // how the database is named
	urls     map[string]string // of the other modes of a product
	builder  urlBuilder

	mq   mqSettings // what the form of a message queue edits
	mqtt mqttSettings

	provider *pluginProvider // of a connection of a plugin that is installed
	plugin   *pluginValues

	deleting     []connection // asked about
	redisPreview *string      // the limit as it is typed, nil until the field was there
}

type connectionTab string

const (
	basicTab    connectionTab = "Connection"
	tlsTab      connectionTab = "TLS/SSL"
	tunnelTab   connectionTab = "Tunnel / Proxy"
	advancedTab connectionTab = "Advanced"
)

type dialogWork uint8

const (
	noWork dialogWork = iota
	testWork
	tunnelWork
	databaseWork
	actionWork // of a plugin
	saveWork
)

// newConnection opens the dialog on the choice of a type.
func (w *workspace) newConnection() { w.newConnectionOf(nil) }

// newConnectionOf opens it on the form of a type of a plugin, if there is one given.
func (w *workspace) newConnectionOf(provider *pluginProvider) {
	d := &w.dialog
	*d = connectionDialog{open: true, picking: true, task: d.task + 1, profiles: d.profiles}
	d.begin(&connectionKinds[0], newConfig(&connectionKinds[0]))
	d.picker.begin()
	d.group = w.sidebar.selectedGroup()
	if provider != nil {
		d.picker.plugins, d.picking = w.plugins.providers, false
		d.choose(&provider.connectionKind)
		d.picker.show(d.kind)
	}
	w.fillDialog("")
}

// editConnection opens the dialog on a saved connection.
func (w *workspace) editConnection(id string) { w.fillDialog(id) }

// fillDialog reads what the dialog needs of the core: the connection to edit, or for a
// new one the time limits it starts with.
func (w *workspace) fillDialog(id string) { w.fillDialogThen(id, nil) }

// fillDialogThen calls then once the dialog has it.
func (w *workspace) fillDialogThen(id string, then func()) {
	task := w.dialog.task
	w.background.run(func() func() {
		draft, err := w.core.connectionDraft(id)
		var config connectionConfig
		if err == nil && id != "" {
			config, err = decodeConfig(draft.Config)
		}
		return func() {
			d := &w.dialog
			switch {
			case err != nil:
				w.report(err)
			case id != "":
				if w.showConnection(config, draft) && then != nil {
					then()
				}
			case d.task == task:
				d.limits.load(&d.config, draft)
				if then != nil {
					then()
				}
			}
		}
	})
	w.readTunnels()
}

// readTunnels reads what the page for tunnels offers.
func (w *workspace) readTunnels() {
	w.background.run(func() func() {
		profiles, err := w.core.tunnelProfiles()
		return func() {
			w.report(err)
			w.dialog.profiles = profiles
		}
	})
	w.loadSSHHosts()
}

// showConnection opens the dialog on a connection, and reports whether there is a form for it.
func (w *workspace) showConnection(config connectionConfig, draft savedDraft) bool {
	d := &w.dialog
	kind := kindOf(config.DatabaseType, config.DriverProfile)
	if config.DatabaseType == pluginDatabase {
		kind = w.plugins.pluginKindOf(&config)
	}
	if kind == nil {
		w.toaster.Show(trf("This client cannot edit %s connections", firstText(config.DriverLabel, config.DatabaseType)), "", ui.ToastWarning)
		return false
	}
	*d = connectionDialog{open: true, editing: true, task: d.task + 1, profiles: d.profiles}
	d.begin(kind, config)
	if d.provider = w.plugins.provider(kind); d.provider != nil {
		d.plugin = newPluginValues(d.provider.of)
		d.plugin.take(&d.config)
	}
	d.limits.load(&d.config, draft)
	return true
}

func (d *connectionDialog) begin(kind *connectionKind, config connectionConfig) {
	d.kind, d.config, d.tab = kind, config, basicTab
	d.byURL = config.ConnectionString != ""
	d.salesforce.leave()
	d.beginMq()
	d.markCustom = new(ui.ColorPickerState)
	d.fieldStates, d.custom, d.urls = newFieldStates(), new(ui.ColorPickerState), map[string]string{}
	d.tested, d.showNotes = d.config.tested(), prefs.ConnectionNotes
	d.everyNamespace = d.editing && len(config.VisibleDatabases) == 0 && len(config.nacos().Managed) == 0
	d.protects = config.Production || len(config.ProductionDatabases) > 0
	if len(config.Layers) > 0 {
		d.layer = config.Layers[0].ID
	}
}

// deleteConnections asks before it deletes connections and closes their tabs.
func (w *workspace) deleteConnections(ids []string) {
	w.dialog.deleting = nil
	for _, id := range ids {
		if c := w.connection(id); c != nil {
			w.dialog.deleting = append(w.dialog.deleting, *c)
		}
	}
}

func (d *connectionDialog) choose(kind *connectionKind) {
	if d.kind != kind {
		d.kind = kind
		d.config.become(kind)
		d.otherPort = 0
		d.beginMq()
		d.fieldStates, d.urls, d.builder = newFieldStates(), map[string]string{}, urlBuilder{}
		d.manual, d.kerberos, d.spanner = false, false, ""
		if kind.isPlugin() {
			d.becomePlugin(kind)
		} else if d.plugin != nil {
			d.provider, d.plugin, d.config.Name = nil, nil, ""
		}
		d.forget()
	}
}

// forget drops what the last work said, and its reply when it is still under way.
func (d *connectionDialog) forget() {
	d.task++
	d.busy, d.outcome, d.failed = noWork, "", false
}

// said shows what work with the connection as it is now came to.
func (d *connectionDialog) said(text string, failed bool) {
	d.outcome, d.failed, d.explain = text, failed, failed
	d.outcomes, _ = json.Marshal(d.config)
}

// outdated reports whether the connection has changed since the last outcome.
func (d *connectionDialog) outdated() bool {
	now, _ := json.Marshal(d.config)
	return !bytes.Equal(now, d.outcomes)
}

// ready is the connection as it is entered, checked and complete.
func (d *connectionDialog) ready() (connectionDraft, error) {
	if d.kind.isPlugin() {
		return d.readyPlugin(true)
	}
	if err := d.takeURL(); err != nil {
		return connectionDraft{}, err
	}
	if err := d.takeMq(); err != nil {
		return connectionDraft{}, err
	}
	config := d.config
	config.Info = d.verified()
	if d.kind.isMongo() {
		config.completeMongo(d.byURL)
	}
	if d.kind.isType(meiliStore) {
		if d.meili.typed != d.meili.of {
			if err := d.meili.take(&config); err != nil {
				return connectionDraft{}, err
			}
		}
		config.Username, config.Password = "", strings.TrimSpace(config.Password)
	}
	if d.kind.isType("elasticsearch") {
		config.completeElastic()
	}
	if d.kind.isType(dynamoStore) {
		if problem := config.completeDynamo(); problem != "" {
			return connectionDraft{}, errors.New(problem)
		}
	}
	if speaksElastic(config.DatabaseType) && (strings.TrimSpace(config.ClientCert) == "") != (strings.TrimSpace(config.ClientKey) == "") {
		return connectionDraft{}, errors.New(tr("Client certificate and private key must be provided together."))
	}
	config.Layers = append([]transportLayer{}, d.config.Layers...)
	config.ProductionDatabases = append([]string{}, d.config.ProductionDatabases...)
	if d.kerberos && d.kind.isHive() && config.hiveLogin().principal == "" {
		return connectionDraft{}, errors.New(tr("Kerberos principal is required"))
	}
	if err := config.complete(); err != nil {
		return connectionDraft{}, err
	}
	return d.limits.draft(&config)
}

// attempt runs work with the connection and hands its result to done, unless the dialog
// has gone on to something else by then.
func (w *workspace) attempt(kind dialogWork, work func(connectionDraft) (apply func(), err error)) {
	d := &w.dialog
	draft, err := d.ready()
	if err != nil {
		d.said(err.Error(), true)
		return
	}
	d.forget()
	d.busy = kind
	task := d.task
	run := func() { w.runAttempt(kind, task, draft, work) }
	if kind == tunnelWork {
		run()
		return
	}
	w.withDriver(map[string]any{"draft": draft}, run, func(message string) {
		if d.task == task {
			d.busy = noWork
			d.said(message, message != "")
			d.explain = false // the installation has shown it
		}
	})
}

func (w *workspace) runAttempt(kind dialogWork, task int, draft connectionDraft, work func(connectionDraft) (apply func(), err error)) {
	d := &w.dialog
	w.background.run(func() func() {
		apply, err := work(draft)
		return func() {
			if d.task != task {
				return
			}
			d.busy = noWork
			if err != nil {
				d.said(d.config.failure(err.Error(), d.profiles), true)
				if kind == testWork && passwordExpired(d.config.DatabaseType, err.Error()) {
					d.explain = false // the question says it too, and what to do
					w.renewDraftPassword(draft)
				}
				return
			}
			apply()
		}
	})
}

// passed is what the core says of a test that went well, in the language of the client.
func passed(message string) string {
	switch message {
	case "Connection successful":
		return tr("Connection successful")
	case "SSH tunnel connection successful":
		return tr("SSH tunnel connection successful")
	}
	return message
}

func (w *workspace) testConnection() {
	w.attempt(testWork, func(draft connectionDraft) (func(), error) {
		message, info, err := w.core.testConnection(draft)
		if info == nil {
			info = &databaseInfo{Product: draft.Config.DriverLabel, Database: draft.Config.Database}
		}
		return func() {
			w.dialog.config.Info, w.dialog.tested = info, w.dialog.config.tested()
			w.dialog.said(passed(message), false)
		}, err
	})
}

func (w *workspace) testTunnel() {
	w.attempt(tunnelWork, func(draft connectionDraft) (func(), error) {
		message, err := w.core.testTunnel(draft)
		return func() { w.dialog.said(passed(message), false) }, err
	})
}

func (w *workspace) saveConnection() {
	if !w.dialog.scoped() {
		w.pickNamespaces(false)
		return
	}
	connect := !w.dialog.editing
	reaches := connect && !w.dialog.kind.isType("jdbc") // which the web client leaves to the user
	w.attempt(saveWork, func(draft connectionDraft) (func(), error) {
		saved, err := w.core.saveConnection(draft)
		return func() {
			if w.putConnection(saved); w.dialog.filtering {
				w.sidebar.reread(saved.ID)
			}
			w.showNotes(w.dialog.showNotes)
			w.keepRedisPreview(w.dialog.redisPreview)
			if connect { // the storage does not keep the order without a layout
				w.sidebar.putInGroup(w.dialog.group, saved.ID)
			}
			w.closeDialog()
			if reaches {
				w.connect(saved.ID)
			}
		}, err
	})
}

func (w *workspace) closeDialog() {
	w.dialog.salesforce.leave()
	w.dialog = connectionDialog{task: w.dialog.task + 1}
}

func (w *workspace) declareConnectionDialog() {
	d := &w.dialog
	if len(d.deleting) > 0 {
		w.declareDeleteQuestion()
	}
	if d.away && !w.drivers.front {
		d.away, d.needs, d.asked = false, neededDriver{}, false
	}
	if !d.open || d.away {
		return
	}
	ui.Key("connection dialog")
	switch {
	case d.filtering:
		w.declareFilter()
	case d.parameters.open:
		d.parameters.declare(d)
	case d.picking:
		if dismissed, closed := w.declarePicker(); dismissed || closed {
			ui.After(w.closeDialog)
		}
	default:
		dismissed, closed := w.declareConnectionForm()
		switch {
		case closed, dismissed && d.editing:
			ui.After(w.closeDialog) // what was declared is still to be painted
		case dismissed:
			d.pickAgain()
		}
	}
}

func (d *connectionDialog) pickAgain() {
	d.picking = true
	d.picker.show(d.kind)
	d.salesforce.leave()
	d.forget()
}

func (d *connectionDialog) tabs() []connectionTab {
	tabs := []connectionTab{basicTab}
	if d.kind.hasTLS() {
		tabs = append(tabs, tlsTab)
	}
	if d.hasTunnels() {
		tabs = append(tabs, tunnelTab)
	}
	return append(tabs, advancedTab)
}

// hasTunnels reports whether the server can be behind others.
func (d *connectionDialog) hasTunnels() bool {
	return !d.kind.isType("duckdb", "access", "cloudflare-d1") && !d.config.isH2File() && !(d.kind.isType("oracle") && d.config.oracleMode() == oracleTNS)
}

func (w *workspace) declareConnectionForm() (dismissed, closed bool) {
	d := &w.dialog
	title := "New Connection"
	if d.editing {
		title = "Edit Connection"
	}
	if d.outcome != "" && d.outdated() {
		d.forget()
	}
	room := float32(0) // for the longer name of the button for namespaces
	if d.kind.isNacos() {
		room = 120 + max(wider("Detect and select accessible namespaces"), 0)
	}
	return dialog{title: tr(title), width: 660 + room + widerLabels() + max(wider("Back", "Select Visible Databases", "Test", "Save & Connect"), 0), height: 800}.declare(func() {
		d.declareTabs()
		ui.Key(string(d.tab))
		ui.Scroll().FillWidth().Basis(0).Grow(1).MarginRight(-17).Children(func() {
			ui.Column().FillWidth().PadSides(24, 48, 24, 0).Gap(16).Children(func() {
				switch d.tab {
				case basicTab:
					w.declareBasics()
				case tlsTab:
					d.declareTLS()
				case tunnelTab:
					w.declareTunnels()
				case advancedTab:
					w.declareAdvanced()
				}
			})
		})
		if d.explain {
			w.declareFailure()
		}
		d.databases.declare(d)
		d.scope.declare(w)
	}, w.declareConnectionButtons)
}

func (d *connectionDialog) declareTabs() {
	ui.Row().FillWidth().Shrink(0).Height(40).Children(func() {
		ui.Row().Height(32).Pad(3).Radius(6).Background(muted).Items(ui.Center).Children(func() {
			for _, tab := range d.tabs() {
				name := tr(string(tab))
				if tab == basicTab {
					name = trIn("connection.basicTab", "Connection")
				}
				ui.Key(string(tab))
				tint := ink.WithAlpha(0.6 * ink.Alpha)
				button := ui.TabBase(&d.tab, tab, name).Height(26).PadX(7).Items(ui.Center).Radius(4).Focus(focusLook())
				if d.tab == tab {
					tint = ink
					button.Background(paper).Shadow(gfx.ShadowSM)
				} else if button.State().Hovered {
					tint = ink
				}
				button.Children(func() { ui.Text(name).FontSize(14).Weight(gfx.WeightMedium).Color(tint) })
			}
		})
	})
	ui.Slot().FillWidth().Height(1).Shrink(0).Background(hairline)
}

func (w *workspace) declareConnectionButtons() {
	d := &w.dialog
	if !d.editing && enabled(textButton("Previous", outlineButton, &lucide.ArrowLeft), d.busy != saveWork).Clicked() {
		d.pickAgain()
	}
	ui.Row().Basis(0).Grow(1).MinWidth(0).Gap(8).Items(ui.Center).Children(func() {
		if d.busy == actionWork {
			turning(14, mutedInk)
		}
		if d.outcome == "" {
			return
		}
		tint := success
		if d.failed {
			tint = danger
		}
		text, _, _ := strings.Cut(d.outcome, "\n")
		ui.Text(text).FontSize(12).Color(tint).Ellipsis()
		if d.failed && glyphButton("Copy test result", 20, lucide.Copy, 12).Clicked() {
			w.copyText(d.outcome)
		}
	})
	if d.kind.isPlugin() {
		w.declarePluginButtons()
		return
	}
	complete := strings.TrimSpace(d.config.Host) != "" || strings.TrimSpace(d.url) != "" ||
		(d.kind.isType("jdbc", "goldendb") && strings.TrimSpace(d.config.ConnectionString) != "") || d.kind.isType("oracle", "spanner")
	idle := d.busy == noWork
	if d.kind.choosesDatabases() {
		button := textButton(d.config.visibleSummary(d.databases.names), outlineButton, &lucide.ListFilter)
		if enabled(button, idle && complete).Clicked() {
			w.pickVisibleDatabases()
		}
	}
	if d.kind.isNacos() && enabled(textButton(tr(scopeTitle(&d.config)), outlineButton, &lucide.ListFilter), idle && complete).Clicked() {
		ui.After(func() { w.pickNamespaces(false) })
	}
	label := "Test"
	if d.busy == testWork {
		label = "Testing..."
	}
	test := enabled(textButton(label, outlineButton, nil), idle)
	if d.again && !d.explain {
		// The keyboard would be on the button that closes the form, and Enter would take what
		// was entered along.
		d.again = false
		test.RequestFocus()
	}
	if test.Clicked() {
		w.testConnection()
	}
	label = "Save & Connect"
	if d.editing || d.kind.isType("jdbc") {
		label = "Save"
	}
	if d.busy == saveWork {
		label = "Loading..."
	}
	if enabled(textButton(label, primaryButton, nil), d.busy != saveWork && d.busy != tunnelWork && complete).Clicked() {
		w.saveConnection()
	}
}

func (w *workspace) declareFailure() {
	d := &w.dialog
	ui.Key("connection failure")
	tab, driver, fixable := driverForFailure(d.outcome, &d.config)
	action := ""
	if fixable {
		action = "Driver Manager"
	}
	done, fix := declareErrorText("Connection failed", d.outcome, action)
	if done {
		d.explain, d.again = false, true
		ui.Canvas().RequestFrame()
	}
	if fix {
		ui.After(func() { w.visitDrivers(tab, driver) })
	}
}

// declareErrorText shows an error in full. It reports when the user has seen it, and when
// the user wants what the action does about it, if there is one.
func declareErrorText(title, text, action string) (done, acted bool) {
	dismissed, closed := dialog{title: tr(title), width: 680}.declare(func() {
		ui.Text(tr("Full error message")).FontSize(14).Color(mutedInk)
		ui.Scroll().FillWidth().MaxHeight(288).MarginTop(8).Pad(12).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3)).
			Children(func() {
				ui.Wrap(text).FontSize(12).LineHeight(20).Mono().Color(danger).FillWidth()
			})
	}, func() {
		ui.Spacer()
		if textButton("Copy error", outlineButton, &lucide.Copy).Clicked() {
			_ = app.SetClipboardText(text)
		}
		if action != "" {
			acted = textButton(action, outlineButton, &lucide.FolderOpen).Clicked()
		}
		done = textButton("Close", primaryButton, nil).Clicked()
	})
	return done || dismissed || closed, acted
}

func (w *workspace) declareDeleteQuestion() {
	asked := w.dialog.deleting
	title, about := "Delete Connection", trf("Are you sure you want to delete %q? This cannot be undone.", asked[0].Name)
	if n := len(asked); n > 1 {
		title = trf("Delete Selected %d Connections", n)
		about = trf("Are you sure you want to delete the selected %d connections? This cannot be undone.", n)
	}
	ui.Key("delete connection")
	ui.Part("cancel")
	cancelID := ui.ID()
	cancel, confirmed := false, false
	dismissed, closed := dialog{title: tr("Delete Connection"), width: 400, focus: cancelID}.declare(func() {
		paragraph(about)
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		confirmed = textButton(title, dangerButton, nil).Clicked()
	})
	if !cancel && !confirmed && !dismissed && !closed {
		return
	}
	w.dialog.deleting = nil
	if !confirmed {
		return
	}
	w.background.run(func() func() {
		var err error
		var gone []string
		for _, c := range asked {
			if err = w.core.deleteConnection(c.ID); err != nil {
				break
			}
			gone = append(gone, c.ID)
		}
		return func() {
			w.report(err)
			for _, id := range gone {
				w.forgetConnection(id)
			}
			w.sidebar.picks.clear()
		}
	})
}
