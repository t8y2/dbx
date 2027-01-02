package main

import (
	"errors"
	"slices"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// timeLimits are the time limits a connection can have of its own or follow the global
// ones with. They have the names of timeouts.rs.
type timeLimits struct {
	loaded  bool
	globals map[string]int
	before  map[string]int // the globals as they are stored
	follows map[string]bool
	// What the core tells along with them: see savedDraft.
	paged, documented []string
}

type timeLimit struct {
	name, label, about, globalAbout string
	least, most                     int
	of                              func(*connectionConfig) *int
}

var timeLimitFields = []timeLimit{
	{"connect", "Connection Timeout (seconds)", "", "Range: 1 to 300 seconds", 1, 300, func(c *connectionConfig) *int { return &c.ConnectTimeout }},
	{"query", "Query Timeout (seconds)", "", "Range: 0 to 3600 seconds. Set to 0 for no timeout.", 0, 3600, func(c *connectionConfig) *int { return &c.QueryTimeout }},
	{"write", "Write Timeout (seconds)", "0 = no limit (recommended). When set, the client stops waiting but never cancels the statement — check the data before retrying.",
		"Range: 0 to 3600 seconds. Set to 0 for no timeout.", 0, 3600, func(c *connectionConfig) *int { return &c.WriteTimeout }},
	{"idleDisconnect", "Auto-disconnect when idle (seconds)", "0 disables this. The connection's pool is closed automatically after this many seconds without any query activity; unlike the “Idle Timeout” above, which only reclaims idle physical connections inside the pool.",
		"Range: 0 to 86400 seconds. Set to 0 to disable auto-disconnect. Already-open connections use the new value after reconnect.", 0, 86400, func(c *connectionConfig) *int { return &c.IdleDisconnect }},
	{"keepalive", "Keepalive Interval (seconds)", "", "Range: 0 to 3600 seconds. Set to 0 to disable keepalive.", 0, 3600, func(c *connectionConfig) *int { return &c.Keepalive }},
}

// load takes up the limits of a connection. One of its own that follows a global one
// shows that.
func (l *timeLimits) load(config *connectionConfig, draft savedDraft) {
	*l = timeLimits{loaded: true, globals: map[string]int{}, before: draft.Globals, follows: map[string]bool{}, paged: draft.Paged, documented: draft.Documented}
	for _, limit := range timeLimitFields {
		l.globals[limit.name] = draft.Globals[limit.name]
		if l.follows[limit.name] = slices.Contains(draft.Follows, limit.name); l.follows[limit.name] {
			*limit.of(config) = draft.Globals[limit.name]
		}
	}
}

// draft is what the core gets of a connection with these limits.
func (l *timeLimits) draft(config *connectionConfig) (connectionDraft, error) {
	if !l.loaded {
		return connectionDraft{}, errors.New(tr("The connection is still loading"))
	}
	draft := connectionDraft{Config: *config, Follows: []string{}, Globals: map[string]int{}}
	for _, limit := range timeLimitFields {
		own := limit.of(&draft.Config)
		*own = min(max(*own, limit.least), limit.most)
		if l.follows[limit.name] {
			draft.Follows = append(draft.Follows, limit.name)
		}
		if global := min(max(l.globals[limit.name], limit.least), limit.most); global != l.before[limit.name] {
			draft.Globals[limit.name] = global
		}
	}
	return draft, nil
}

// section is a part of the advanced settings in a frame of its own.
func section(title string, content func()) {
	ui.Column().FillWidth().Shrink(0).PadSides(15, 17, 17, 17).Gap(16).Radius(8).Border(1, hairline).Children(func() {
		ui.Text(tr(title)).FontSize(16).LineHeight(24).Bold().Color(ink)
		content()
	})
}

func (w *workspace) declareAdvanced() {
	d := &w.dialog
	if d.kind.isNacos() {
		d.declareNacosAdvanced()
	}
	if d.kind.isType("elasticsearch") {
		d.declareElasticCheck()
	}
	if d.kind.isType("gaussdb") {
		w.declareGaussDB()
	}
	section("Connection behavior", d.declareBehavior)
	section("Watermark", d.declareWatermark)
	section("Access and protection", func() {
		advancedGrid.explained(trIn("connection.readOnly", "Read Only"), "Read-only mode directly blocks writes on this connection. You must temporarily unlock writes before changing data.", ui.Center, func() {
			checkRow(&d.config.ReadOnly, "Read Only", "Block all write operations (INSERT, UPDATE, DELETE, etc.)")
		})
		if !d.kind.isPlugin() { // it is about SQL and data
			w.declareProduction()
		}
		d.declareAdministrator()
	})
	if d.kind.isRedis() {
		section("Object browsing", w.declareRedisBrowsing)
	} else if d.kind.hidesSystem() || d.kind.showsUsers() || hasLinks(d.config.DatabaseType) || d.pagesTables() || d.hasNotesFile() {
		section("Object browsing", func() {
			defer d.declareTree()
			if !d.kind.hidesSystem() {
				return
			}
			label, about := "Show System Databases", "Show built-in system databases (information_schema, performance_schema, mysql, sys) in the sidebar and database pickers for this connection."
			if d.kind.hasSchemas() {
				label, about = "Show System Schemas", "Show built-in and metadata schemas in the sidebar and schema pickers for this connection."
			}
			advancedGrid.row(tr(label), func() { checkRow(&d.config.ShowSystem, label, about) })
		})
	}
}

// pagesTables reports whether the tree reads the tables page by page.
func (d *connectionDialog) pagesTables() bool {
	return slices.Contains(d.limits.paged, d.config.DatabaseType)
}

// hasNotesFile reports whether the documentation of its databases takes notes.
func (d *connectionDialog) hasNotesFile() bool {
	return slices.Contains(d.limits.documented, d.config.DatabaseType)
}

// declareNotesFile is where those notes are.
func (d *connectionDialog) declareNotesFile() {
	if !d.hasNotesFile() {
		return
	}
	advancedGrid.tall("Notes file", func() {
		lineField(&d.config.NotesFile, "Notes file", "docs/dbx-docs.json").FillWidth()
		hint(tr("Where documentation notes are stored. Leave empty to keep them in the app data directory, or point this at a file in your repository to review schema documentation in pull requests."))
	})
}

// declareTree is what the sidebar has of the server.
func (d *connectionDialog) declareTree() {
	config := &d.config
	if hasLinks(config.DatabaseType) {
		advancedGrid.row(tr("Show Database Links"), func() {
			shows := config.ShowLinks == nil || *config.ShowLinks
			if checkRow(&shows, "Show Database Links", "Show the database links entry in the sidebar for this connection.").Changed() {
				if config.ShowLinks = &shows; shows {
					config.ShowLinks = nil
				}
			}
		})
	}
	if d.kind.showsUsers() {
		advancedGrid.row(tr("Show Users & Privileges"), func() {
			shows := config.ShowUsers == nil || *config.ShowUsers
			if checkRow(&shows, "Show Users & Privileges", "Show the users and privileges entry in the sidebar for this connection.").Changed() {
				if config.ShowUsers = &shows; shows {
					config.ShowUsers = nil
				}
			}
		})
	}
	if d.pagesTables() {
		advancedGrid.tall("Table loading", func() {
			ui.Row().Gap(8).Items(ui.Center).Children(func() {
				settingSwitch("Load all tables automatically", &config.LoadsAll, 32, 18)
				ui.Text(tr("Load all tables automatically")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
			})
			hint("In Advanced sidebar view, opening a Tables group loads every page for this connection so table-name filtering covers all tables. Large schemas may take longer.")
		})
	}
	d.declareNotesFile()
}

func (d *connectionDialog) declareBehavior() {
	config, grid := &d.config, advancedGrid
	limit := func(limit timeLimit) {
		grid.explained(tr(limit.label), limit.about, ui.Center, func() {
			d.declareLimit(limit)
			if limit.name == "idleDisconnect" {
				idle, keepalive := d.effective("idleDisconnect"), d.effective("keepalive")
				if idle > 0 && keepalive > 0 && idle <= keepalive {
					caution("Not larger than the keepalive interval, so keepalive probes will not take effect; increase this value.")
				}
			}
		})
	}
	if d.kind.isPlugin() {
		limit(timeLimitFields[0]) // the others are for queries
	} else {
		for _, l := range timeLimitFields[:3] {
			limit(l)
		}
		grid.row(tr("Schema Changes"), func() {
			hint(tr("No timeout applies. CREATE/ALTER/DROP keep running until they finish or you cancel them."))
		})
	}
	if d.kind.hasConnectionLimit() {
		grid.explained(tr("Maximum connections"), "0 keeps the default behavior. Set 1–100 to share a pool across tabs and metadata queries after reconnecting. Use 1 for serial access or 3 for low concurrency. Temporary tables and session variables do not persist between runs. Use manual transactions, which reserve one connection.", ui.Start, func() {
			d.number("connections", "Maximum connections", &config.ConnectionLimit).FillWidth()
			hint(tr("Reduces the number of local ports used to access the database."))
		})
	}
	if d.kind.hasIdleTimeout() {
		grid.tall("Idle Timeout (seconds)", func() {
			d.number("idle", "Idle Timeout (seconds)", &config.IdleTimeout).FillWidth()
			hint(tr("Only applies to MySQL-family and MongoDB: reclaims idle physical connections inside the pool without changing the connection state (it stays connected)."))
		})
	}
	if slices.Contains(transactional, config.DatabaseType) {
		grid.tall("Transaction Idle Timeout (seconds)", func() {
			d.number("transaction", "Transaction Idle Timeout (seconds)", &config.TransactionTimeout).FillWidth()
			hint(trf("A manual transaction with no statement executed for this long is rolled back automatically. Allowed range: %d–%d seconds.",
				leastTransactionTimeout, mostTransactionTimeout))
		})
	}
	for _, l := range timeLimitFields[3:] {
		limit(l)
	}
	d.declareLegacyCharset()
	if d.kind.isEtcd() {
		d.declareMessageSize()
	}
}

func (d *connectionDialog) effective(name string) int {
	if d.limits.follows[name] {
		return d.limits.globals[name]
	}
	i := slices.IndexFunc(timeLimitFields, func(l timeLimit) bool { return l.name == name })
	return *timeLimitFields[i].of(&d.config)
}

func caution(text string) {
	ui.Wrap(tr(text)).FontSize(12).LineHeight(20).Color(warningInk).FillWidth().MarginTop(8).PadX(8).PadY(4).Radius(6).
		Background(warning.WithAlpha(0.05)).Border(1, warning.WithAlpha(0.3))
}

// declareLimit chooses between the global limit and one of the connection.
func (d *connectionDialog) declareLimit(limit timeLimit) {
	if !d.limits.loaded {
		ui.Slot().Height(42)
		return
	}
	follows := d.limits.follows[limit.name]
	ui.Row().FillWidth().Gap(8).Children(func() {
		for _, global := range []bool{true, false} {
			name, chosen := "Connection", follows == global
			value := limit.of(&d.config)
			if global {
				name = "Global"
				own := d.limits.globals[limit.name]
				value = &own
			}
			ui.Key(limit.name + name)
			box := ui.Row().Basis(0).Grow(1).Height(42).PadX(8).Gap(8).Items(ui.Center).Radius(4).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3))
			tint := mutedInk
			if chosen {
				tint = ink
				box.Border(1, primaryInk.WithAlpha(0.6)).Background(raised)
			}
			box.Children(func() {
				radioDot(&follows, global, limit.label+" · "+name)
				ui.Row().Shrink(0).Gap(4).Items(ui.Center).Children(func() {
					said := trIn("connection.useConnectionQueryTimeout", "Connection")
					if global {
						said = tr("Global")
					}
					ui.Text(said).FontSize(14).Color(tint)
					if global {
						help(limit.globalAbout)
					}
				})
				field := d.number(limit.name+name, limit.label, value).Basis(0).Grow(1).MinWidth(0).MarginLeft(2).Height(28)
				if !chosen {
					off(field)
				}
			})
			if global {
				d.limits.globals[limit.name] = *value
			}
		}
	})
	d.limits.follows[limit.name] = follows
}

// radioDot is one of a few choices.
func radioDot[T comparable](value *T, option T, label string) ui.Box {
	return ui.RadioBase(value, option, label).Size(14, 14).Shrink(0).Radius(7).Focus(focusLook()).Draw(func(d *ui.DrawContext) {
		r := d.Rect
		if *value == option {
			d.Canvas.RoundedBorder(r, 7, 1.5, primaryInk, raised)
			d.Canvas.Rounded(gfx.Rect{X: r.X + 3, Y: r.Y + 3, Width: 8, Height: 8}, 4, primaryInk)
			return
		}
		d.Canvas.RoundedBorder(r, 7, 1, mutedInk, raised)
	})
}

var warningInk, productionInk, productionFill, productionEdge gfx.Color

var _ = themed(func(pick shades) {
	warningInk = pick(gfx.RGB(187, 77, 0), gfx.RGB(255, 185, 0))
	productionInk = pick(gfx.RGB(193, 0, 7), gfx.RGB(255, 162, 162))
	productionFill, productionEdge = gfx.RGBA(251, 44, 54, 0.035), gfx.RGBA(251, 44, 54, 0.25)
})

var badgeScopes = words{{"connection", "Connection"}, {"database", "Database / schema (default)"}, {"table", "Table / object"}}

var badgeScopeHints = map[string]string{
	"connection": "Show PROD on connection rows, and keep it on pinned objects while scrolling.",
	"database":   "Show PROD on connection, database, and schema rows, including the pinned header.",
	"table":      "Show PROD on connections, databases, schemas, and object rows.",
}

// productionWords are the texts about what of a connection is in production.
type productionWords struct{ disabled, some, all, whole, choose, chosen, title, about, search, failed, none, empty string }

func productionWordsOf(databaseType string) productionWords {
	if databaseType == "nacos" {
		return productionWords{
			disabled: "Enable this to protect every namespace or selected namespaces.",
			some:     "Selected namespaces", all: "All namespaces",
			whole:  "Every namespace on this connection uses production safeguards.",
			choose: "Choose the namespaces that need production safeguards. The first selection includes all namespaces.",
			chosen: "Production namespaces", title: "Select production namespaces",
			about:  "Choose the namespaces on \"%s\" that need production safeguards.",
			search: "Search namespaces...", failed: "Could not load namespaces: %s",
			none: "Select at least one namespace.", empty: "No namespaces are available to select.",
		}
	}
	return productionWords{
		disabled: "Enable this to protect every database or selected databases.",
		some:     "Selected databases", all: "All databases",
		whole:  "Every database on this connection uses production safeguards.",
		choose: "Choose the databases that need production safeguards. The first selection includes all databases.",
		chosen: "Production databases", title: "Select production databases",
		about:  "Choose the databases on \"%s\" that need production safeguards.",
		search: "Search databases...", failed: "Could not load databases: %s",
		none: "Select at least one database.", empty: "No databases are available to select.",
	}
}

func (w *workspace) declareProduction() {
	d := &w.dialog
	config := &d.config
	words := productionWordsOf(config.DatabaseType)
	ui.Row().FillWidth().Gap(16).PadX(13).PadY(11).Radius(6).Border(1, productionEdge).Background(productionFill).Children(func() {
		ui.Row().Width(120).Shrink(0).Height(20).Gap(4).Items(ui.Center).Children(func() {
			ui.Icon(lucide.ShieldAlert).Size(14, 14).Color(productionInk)
			ui.Text(tr("PROD")).FontSize(14).Weight(gfx.WeightMedium).Color(productionInk)
			help("Production protection: writes, DDL, imports, exports, and other changes on production databases require an extra confirmation before they run. Ordinary queries are unaffected. It does not make the connection read-only.")
		})
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(8).Children(func() {
			ui.Row().FillWidth().Items(ui.Center).Children(func() {
				ui.Text(tr("Enable production safeguards")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
				ui.Spacer()
				if settingSwitch("Enable production safeguards", &d.protects, 32, 18).Changed() {
					config.Production, config.ProductionDatabases = d.protects, nil
				}
			})
			if !d.protects {
				hint(tr(words.disabled))
				return
			}
			w.declareProductionScope()
			ui.Text(tr("PROD badge display scope")).FontSize(12).Weight(gfx.WeightMedium).Color(ink).MarginTop(4)
			ui.Row().Children(func() {
				config.BadgeScope, _ = choose("PROD badge display scope", config.BadgeScope, badgeScopes.options())
			})
			hint(tr(badgeScopeHints[config.BadgeScope]))
			hint(tr("Only affects sidebar badges; production protection rules stay unchanged."))
		})
	})
}

func (w *workspace) declareProductionScope() {
	d := &w.dialog
	config := &d.config
	words := productionWordsOf(config.DatabaseType)
	single := d.kind.singleDatabase()
	if single {
		config.Production = true
	}
	ui.Text(tr("Protection scope")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
	ui.Row().FillWidth().Height(32).Pad(3).Radius(6).Background(muted).Children(func() {
		for _, all := range []bool{true, false} {
			name := words.some
			if all {
				name = words.all
			}
			ui.Key(name)
			tab := ui.TabBase(&config.Production, all, name).Basis(0).Grow(1).FillHeight().Items(ui.Center).Justify(ui.Center).Radius(4).Focus(focusLook())
			if config.Production == all {
				tab.Background(paper).Shadow(gfx.ShadowSM)
			}
			if !all && single {
				tab.Disabled(true).Opacity(0.5).Tooltip(tr("This database type supports connection-level production safeguards only."))
			}
			tab.Children(func() { ui.Text(tr(name)).FontSize(12).Weight(gfx.WeightMedium).Color(ink) })
		}
	})
	if config.Production {
		config.ProductionDatabases = nil
		hint(tr(words.whole))
		return
	}
	hint(tr(words.choose))
	ui.Row().FillWidth().Children(func() {
		ui.Text(tr(words.chosen)).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
		ui.Spacer()
		summary := "No databases selected"
		if n := len(config.ProductionDatabases); n > 0 {
			summary = trf("%d selected", n)
		}
		ui.Text(tr(summary)).FontSize(12).Color(mutedInk)
	})
	button := compactButton(words.title, &lucide.ListFilter).FillWidth()
	if enabled(button, d.busy == noWork).Clicked() {
		w.pickProductionDatabases()
	}
}
