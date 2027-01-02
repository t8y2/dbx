package main

import (
	"cmp"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

type accessLevel string

const (
	readWriteLevel accessLevel = "readWrite"
	readOnlyLevel  accessLevel = "readOnly"
	ddlLevel       accessLevel = "ddl"
	dmlLevel       accessLevel = "dml"
	customLevel    accessLevel = "custom"
)

var levelNames = map[accessLevel]string{readWriteLevel: "Read/Write", readOnlyLevel: "Read Only", ddlLevel: "DDL Only", dmlLevel: "DML Only", customLevel: "Custom"}

// everywhere is the name of all databases in the statements of MySQL.
var everywhere = accessDatabase{Database: "*"}

// accessDatabase is a database a user can be let to.
type accessDatabase struct {
	Catalog  string `json:"catalog,omitempty"` // of StarRocks
	Database string `json:"database"`
}

func (d accessDatabase) label() string {
	if d.Catalog == "" {
		return d.Database
	}
	return d.Catalog + " / " + d.Database
}

// is reports whether both are the same database. A grant of StarRocks does not always name the
// catalog that is there from the start.
func (d accessDatabase) is(other accessDatabase) bool {
	catalog := func(name string) string { return cmp.Or(name, "default_catalog") }
	return d.Database == other.Database && catalog(d.Catalog) == catalog(other.Catalog)
}

// accessTable is a table a user can be let to, or a view of StarRocks.
type accessTable struct {
	Schema     string `json:"schema"`
	Name       string `json:"name"`
	Type       string `json:"type,omitempty"`       // of an object of Oracle
	ObjectType string `json:"objectType,omitempty"` // VIEW or MATERIALIZED_VIEW
}

func (t accessTable) label() string {
	if t.Type != "" {
		return t.Name + " · " + t.Type
	}
	name := t.Name
	if t.Schema != "" {
		name = t.Schema + "." + name
	}
	if t.ObjectType != "" {
		name += " · " + strings.Replace(t.ObjectType, "_", " ", 1)
	}
	return name
}

// databaseAccess is what a user gets in a database.
type databaseAccess struct {
	accessDatabase
	Level      accessLevel   `json:"level"`
	Privileges []string      `json:"privileges"`       // of customLevel
	Tables     []accessTable `json:"tables,omitempty"` // with single, only these

	single bool
}

// ready reports whether enough was chosen to write a statement.
func (a *databaseAccess) ready() bool {
	return (!a.single || len(a.Tables) > 0) && (a.Level != customLevel || len(a.Privileges) > 0)
}

// grantTables is the list of the tables of a database, which is read when it is needed.
type grantTables struct {
	tables  []accessTable
	loading bool
	read    bool
	failure string
	open    bool
	search  string
}

// accessEditor chooses databases, their tables and what may be done there. It follows
// AuthorizationScopeEditor.vue.
type accessEditor struct {
	page      *usersPage
	narrow    bool // in the panel beside the grants, which also has all databases at once
	databases []accessDatabase
	loading   bool
	asked     bool
	failure   string
	loads     int // tells the reply of the last load from one it replaced
	search    string
	chosen    map[accessDatabase]*databaseAccess
	choices   map[accessDatabase]*grantTables
	// What the user of StarRocks was granted, which is chosen when nothing else is.
	granted *grantedAccess
}

// grantedAccess is the access of a user as it was granted.
type grantedAccess struct {
	Access []struct {
		accessDatabase
		Privileges []string      `json:"privileges"`
		Tables     []accessTable `json:"tables"`
	} `json:"access"`
	Grantable bool `json:"grantable"` // all of it can be passed on
}

func (e *accessEditor) start(page *usersPage, narrow bool) {
	*e = accessEditor{page: page, narrow: narrow, loads: e.loads}
	e.clear()
	e.load()
}

func (e *accessEditor) load() {
	e.loads++
	e.loading, e.asked, e.failure = true, true, ""
	load, w, at := e.loads, e.page.workspace, e.page.at
	objects := e.page.isOracle() // its objects are chosen by their owner
	current := ""
	if objects && len(e.page.roles) > 0 {
		current = e.page.roles[0].Name
	}
	w.background.run(func() func() {
		var databases []accessDatabase
		var err error
		if objects {
			var schemas []treeSchema
			err = w.core.call("tree.schemas", at, &schemas)
			for _, schema := range schemas {
				databases = append(databases, accessDatabase{Database: schema.Name})
			}
			// The schema of whoever is signed in comes first, as the web client has it.
			if i := slices.IndexFunc(databases, func(d accessDatabase) bool { return d.Database == current }); i > 0 {
				databases = slices.Concat([]accessDatabase{databases[i]}, databases[:i], databases[i+1:])
			}
		} else {
			err = w.core.call("roles.databases", at, &databases)
		}
		return func() {
			if e.loads != load {
				return
			}
			e.loading = false
			if err != nil {
				e.failure = trf("Could not load databases: %s", err.Error())
				return
			}
			e.databases = databases
			e.adopt()
		}
	})
}

// clear forgets what was chosen.
func (e *accessEditor) clear() {
	e.chosen, e.choices, e.granted = map[accessDatabase]*databaseAccess{}, map[accessDatabase]*grantTables{}, nil
}

// adopt chooses what was granted, once it and the databases are both there, and unless the
// user chose something already.
func (e *accessEditor) adopt() {
	if e.granted == nil || len(e.chosen) > 0 {
		return
	}
	for _, granted := range e.granted.Access {
		i := slices.IndexFunc(e.databases, granted.is)
		if i < 0 {
			continue
		}
		access := &databaseAccess{accessDatabase: e.databases[i], Level: customLevel, Privileges: granted.Privileges}
		if granted.Tables != nil {
			access.single, access.Tables = true, granted.Tables
			e.loadTables(access.accessDatabase)
		}
		e.chosen[access.accessDatabase] = access
		e.page.grantable = e.granted.Grantable
	}
}

func (e *accessEditor) tables(database accessDatabase) *grantTables {
	choice := e.choices[database]
	if choice == nil {
		choice = new(grantTables)
		e.choices[database] = choice
	}
	return choice
}

func (e *accessEditor) loadTables(database accessDatabase) {
	choice := e.tables(database)
	if choice.read || choice.loading {
		return
	}
	choice.loading, choice.failure = true, ""
	w, at := e.page.workspace, target{ConnectionID: e.page.at.ConnectionID, Database: database.Database}
	objects := e.page.isOracle()
	w.background.run(func() func() {
		var tables []accessTable
		var err error
		if objects {
			err = w.core.askOracle(e.page.at, "grantObjects", map[string]any{"owner": database.Database}, &tables)
		} else {
			err = w.core.call("roles.tables", struct {
				target
				Catalog string `json:"catalog,omitempty"`
			}{at, database.Catalog}, &tables)
		}
		return func() {
			choice.loading = false
			if err != nil {
				choice.failure = err.Error()
				return
			}
			choice.tables, choice.read = tables, true
		}
	})
}

// access is what was chosen, in the order of the databases.
func (e *accessEditor) access() []databaseAccess {
	access := []databaseAccess{}
	for _, name := range append([]accessDatabase{everywhere}, e.databases...) {
		if chosen := e.chosen[name]; chosen != nil {
			one := *chosen
			if !one.single {
				one.Tables = nil
			}
			if one.Privileges == nil {
				one.Privileges = []string{}
			}
			access = append(access, one)
		}
	}
	return access
}

func (e *accessEditor) ready() bool {
	for _, access := range e.chosen {
		if !access.ready() {
			return false
		}
	}
	return true
}

// privileges are what can be granted where access is for.
func (e *accessEditor) privileges(access *databaseAccess) []string {
	abilities := e.page.abilities
	if !access.single {
		return abilities.Privileges
	}
	if !abilities.starrocks() || len(access.Tables) == 0 {
		return abilities.TablePrivileges
	}
	// Views of StarRocks have other privileges than tables.
	var names []string
	for _, table := range access.Tables {
		of := abilities.TablePrivileges
		switch table.ObjectType {
		case "VIEW":
			of = abilities.ViewPrivileges
		case "MATERIALIZED_VIEW":
			of = abilities.MaterializedView
		}
		for _, name := range of {
			if !slices.Contains(names, name) {
				names = append(names, name)
			}
		}
	}
	return names
}

func (e *accessEditor) toggle(database accessDatabase) {
	if e.chosen[database] != nil {
		delete(e.chosen, database)
		return
	}
	e.chosen[database] = &databaseAccess{accessDatabase: database, Level: readOnlyLevel, Privileges: []string{e.page.abilities.DefaultPrivilege}}
	if e.page.isOracle() {
		e.chosen[database].single = true
		e.loadTables(database)
	}
}

func (e *accessEditor) declare() {
	ui.Key("access")
	all := ui.Column().FillWidth().Gap(8)
	if e.narrow {
		all.Basis(0).Grow(1)
	}
	all.Children(func() {
		if !e.narrow {
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				ui.Column().Basis(0).Grow(1).Gap(2).Children(func() {
					formHeading("Database access")
					ui.Wrap(tr("Select databases and configure a separate permission level for each one.")).FontSize(11).LineHeight(15).Color(mutedInk).FillWidth()
				})
				outlineBadge(trf("%d databases", len(e.chosen)))
			})
		}
		if e.failure != "" {
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				ui.Wrap(e.failure).FontSize(11).LineHeight(15).Color(danger).Basis(0).Grow(1)
				if wordButton("Retry", 11).Clicked() {
					ui.After(e.load)
				}
			})
		}
		hint := "Search databases"
		if e.page.isOracle() {
			hint = "Search owner/schema"
		}
		ui.TextField(&e.search, tr(hint), tr(hint)).Icon(lucide.Search).FillWidth().Height(32).FontSize(12)
		search := strings.ToLower(strings.TrimSpace(e.search))
		shown := slices.DeleteFunc(slices.Clone(e.databases), func(d accessDatabase) bool { return !strings.Contains(strings.ToLower(d.label()), search) })
		if e.narrow && e.page.abilities.mysql() {
			shown = append([]accessDatabase{everywhere}, shown...) // whatever is searched for
		}
		frame := ui.Column().FillWidth().Radius(6).Border(1, hairline).Clip()
		if e.narrow {
			frame.Basis(0).Grow(1)
		}
		frame.Children(func() {
			switch {
			case e.loading:
				ui.Row().Gap(8).Margin(12).Items(ui.Center).Children(func() {
					ui.Spinner().Size(14, 14)
					ui.Text(tr("Loading databases...")).FontSize(12).Color(mutedInk)
				})
			case len(shown) == 0:
				ui.Text(tr("No databases found")).FontSize(12).Color(mutedInk).Margin(12)
			case e.narrow:
				ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() { e.declareDatabases(shown) })
			default: // the dialog scrolls
				e.declareDatabases(shown)
			}
		})
	})
}

func (e *accessEditor) declareDatabases(shown []accessDatabase) {
	ui.Column().FillWidth().Children(func() {
		for i, name := range shown {
			ui.Key(name.label())
			part := ui.Column().FillWidth().Shrink(0).Pad(8).Gap(8)
			if e.narrow || i < len(shown)-1 {
				part.DrawOver(drawLowerEdge).PadBottom(9)
			}
			part.Children(func() { e.declareDatabase(name) })
		}
	})
}

func (e *accessEditor) declareDatabase(name accessDatabase) {
	access := e.chosen[name]
	label := name.label()
	if name == everywhere {
		label = tr("Global (*.*)")
	}
	head := ui.Row().FillWidth().Gap(8).Items(ui.Center)
	if access != nil {
		head.MinHeight(32)
	}
	head.Children(func() {
		on := access != nil
		line := ui.ToggleBase(&on, label).Row().Basis(0).Grow(1).MinHeight(16).Gap(8).Items(ui.Center).Justify(ui.Start).Focus(focusLook())
		line.Children(func() {
			tickBox(on)
			ui.Text(label).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
		})
		if line.Changed() {
			ui.After(func() { e.toggle(name) })
		}
		if access != nil {
			// The web's trigger keeps its default height of 32 over the h-7 it is given.
			width := float32(128)
			if e.narrow {
				width = 112
			}
			ui.Select(&access.Level, []accessLevel{readWriteLevel, readOnlyLevel, ddlLevel, dmlLevel, customLevel}, func(l accessLevel) string { return tr(levelNames[l]) }).
				Label(trf("Privileges on %s", label)).Width(width).Height(32).FontSize(12)
		}
	})
	if access == nil {
		return
	}
	indent := float32(22)
	if e.narrow {
		indent = 0
	}
	if name != everywhere && e.page.abilities.TableScope {
		ui.Flow().FillWidth().PadLeft(indent).Gap(8).Items(ui.Center).Children(func() {
			if !e.narrow {
				ui.Text(tr("Table scope")).FontSize(11).Color(mutedInk)
			}
			if !e.page.isOracle() {
				e.declareScope(access)
			}
			if access.single {
				e.declareTables(access)
			}
		})
	}
	warning := func(text string) {
		ui.Wrap(tr(text)).FontSize(11).LineHeight(15).Color(danger).FillWidth().PadLeft(indent)
	}
	if access.single && len(access.Tables) == 0 && !e.page.isOracle() {
		warning("Select at least one table.")
	}
	if access.Level == customLevel {
		names, columns := e.privileges(access), 3
		if e.narrow {
			columns = 2
		}
		ui.Column().FillWidth().PadLeft(indent).Children(func() {
			privilegeChips(names, columns, false, func(name string) bool { return slices.Contains(access.Privileges, name) }, func(name string, on bool) {
				access.Privileges = slices.DeleteFunc(access.Privileges, func(other string) bool { return other == name })
				if on {
					access.Privileges = append(access.Privileges, name)
				}
			})
		})
		if len(access.Privileges) == 0 {
			warning("Select at least one privilege.")
		}
	}
	if access.Level == ddlLevel && !e.page.abilities.Accounts {
		ui.Wrap(tr("PostgreSQL grants CREATE on the database/schema. Altering or dropping objects still requires ownership.")).FontSize(11).LineHeight(16).Color(mutedInk).FillWidth().PadLeft(indent)
	}
}

// declareScope chooses between all tables and some.
func (e *accessEditor) declareScope(access *databaseAccess) {
	single := access.single
	ui.Row().Height(28).Shrink(0).Pad(2).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
		for i, name := range []string{"All tables", "Specific tables"} {
			ui.KeyInt(i)
			half := ui.TabBase(&single, i == 1, tr(name)).FillHeight().PadX(8).Radius(4).Center().Focus(focusLook())
			tint := mutedInk
			if access.single == (i == 1) {
				tint = ink
				half.Background(paper)
			}
			half.Children(func() { ui.Text(tr(name)).FontSize(11).Color(tint) })
			if half.Changed() {
				ui.After(func() { e.narrowTo(access, i == 1) })
			}
		}
	})
}

// narrowTo chooses single tables or all of a database. Some privileges are only for a whole
// one.
func (e *accessEditor) narrowTo(access *databaseAccess, single bool) {
	access.single = single
	if !single {
		return
	}
	allowed := e.page.abilities.TablePrivileges
	access.Privileges = slices.DeleteFunc(access.Privileges, func(name string) bool { return !slices.Contains(allowed, name) })
	if access.Level == ddlLevel && !e.page.abilities.Accounts { // PostgreSQL has none for a table
		access.Level = readOnlyLevel
	}
	e.loadTables(access.accessDatabase)
}

func (e *accessEditor) declareTables(access *databaseAccess) {
	choice := e.tables(access.accessDatabase)
	text := tr("Choose tables")
	if n := len(access.Tables); n > 0 {
		text = trf("%d tables selected", n)
	}
	if e.page.isOracle() {
		text = tr("Choose objects") + " (" + strconv.Itoa(len(access.Tables)) + ")"
	}
	button := ui.ButtonBase(text).Height(28).MinWidth(180).PadX(8).Gap(6).Radius(6).Border(1, hairline).Background(paper).Items(ui.Center).Justify(ui.Start).
		Hover(ui.Look{}.Background(accent)).Focus(focusLook())
	size := float32(11)
	if e.narrow {
		// The web's h-9 gives way to flex-1 in its column, which leaves a line of text.
		button.FillWidth().Height(18)
		size = 12
	}
	button.Children(func() {
		ui.Icon(lucide.Table2).Size(14, 14).Color(mutedInk)
		ui.Text(text).FontSize(size).Color(ink).Ellipsis().Basis(0).Grow(1)
		if choice.loading {
			ui.Spinner().Size(14, 14)
		} else {
			ui.Icon(lucide.ChevronDown).Size(14, 14).Color(mutedInk)
		}
	})
	if button.Clicked() {
		choice.open = !choice.open
	}
	ui.Popover(button, &choice.open, ui.PopoverSpec{Width: 288, Align: ui.End, Offset: 4, Padding: 1, Instant: true, Radius: 6}, func() { e.declareTableList(access, choice) })
}

func (e *accessEditor) declareTableList(access *databaseAccess, choice *grantTables) {
	chosen := func(table accessTable) bool { return slices.Contains(access.Tables, table) }
	all := len(choice.tables) > 0 && !slices.ContainsFunc(choice.tables, func(table accessTable) bool { return !chosen(table) })
	ui.Row().FillWidth().Pad(8).PadBottom(9).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		hint := "Search tables"
		if e.page.isOracle() {
			hint = "Search objects"
		}
		ui.TextField(&choice.search, tr(hint), tr(hint)).Icon(lucide.Search).Basis(0).Grow(1).Height(28).FontSize(11).AutoFocus()
		name := "Select all"
		if all {
			name = "Clear"
		}
		if enabled(wordButton(name, 11), len(choice.tables) > 0).Clicked() {
			access.Tables = nil
			if !all {
				access.Tables = slices.Clone(choice.tables)
			}
		}
	})
	search := strings.ToLower(strings.TrimSpace(choice.search))
	shown := slices.DeleteFunc(slices.Clone(choice.tables), func(table accessTable) bool { return !strings.Contains(strings.ToLower(table.label()), search) })
	note := func(text string, color gfx.Color) {
		ui.Row().FillWidth().PadX(12).PadY(20).Center().Children(func() { ui.Wrap(text).FontSize(12).LineHeight(16).Color(color) })
	}
	switch {
	case choice.loading:
		note(tr("Loading tables..."), mutedInk)
	case choice.failure != "":
		note(trf("Could not load tables: %s", choice.failure), danger)
		ui.Row().FillWidth().PadBottom(12).Center().Children(func() {
			if wordButton("Retry", 12).Clicked() {
				ui.After(func() { e.loadTables(access.accessDatabase) })
			}
		})
	case len(shown) == 0:
		note(tr("No tables found"), mutedInk)
	default:
		ui.Scroll().FillWidth().MaxHeight(224).Children(func() {
			ui.Column().FillWidth().Pad(4).Children(func() {
				for _, table := range shown {
					ui.Key(table.label())
					on := chosen(table)
					row := ui.ToggleBase(&on, table.label()).Row().FillWidth().Height(32).Shrink(0).PadX(8).Gap(8).Radius(4).Items(ui.Center).Justify(ui.Start).
						Hover(ui.Look{}.Background(accent)).Focus(focusLook())
					row.Children(func() {
						checkMark(on)
						ui.Text(table.label()).FontSize(12).Color(ink).Ellipsis()
					})
					if row.Changed() {
						access.Tables = slices.DeleteFunc(access.Tables, func(other accessTable) bool { return other == table })
						if on {
							access.Tables = append(access.Tables, table)
						}
					}
				}
			})
		})
	}
}

// wordButton is a button that is only its name.
func wordButton(label string, size float32) ui.Box {
	return ui.ButtonBase(tr(label)).Shrink(0).Radius(4).Focus(focusLook()).Children(func() { ui.Text(tr(label)).FontSize(size).Color(primaryInk) })
}

// privilegeChips are privileges to choose from, in columns.
func privilegeChips(names []string, columns int, boxes bool, chosen func(name string) bool, choose func(name string, on bool)) {
	ui.Column().FillWidth().Gap(6).Children(func() {
		for i := 0; i < len(names); i += columns {
			ui.KeyInt(i)
			ui.Row().FillWidth().Gap(6).Children(func() {
				line := names[i:min(i+columns, len(names))]
				for _, name := range line {
					ui.Key(name)
					on := chosen(name)
					chip := ui.ToggleBase(&on, name).Row().Basis(0).Grow(1).MinWidth(0).Height(28).PadX(8).Gap(6).Radius(6).Border(1, hairline).Background(paper).
						Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(accent)).Focus(focusLook())
					if on {
						chip.Border(1, primaryInk).Background(primaryInk.WithAlpha(0.1))
					}
					chip.Children(func() {
						if boxes {
							checkMark(on)
						} else if on {
							ui.Icon(lucide.Check).Size(12, 12).Color(primaryInk)
						}
						ui.Text(name).FontSize(11).Color(ink).Ellipsis().EllipsisTooltip(true)
					})
					if chip.Changed() {
						choose(name, on)
					}
				}
				for range columns - len(line) {
					ui.Column().Basis(0).Grow(1)
				}
			})
		}
	})
}

// accountLimits is how much an account of MySQL may use. Zero is as much as everyone.
type accountLimits struct {
	Connections uint32 `json:"connections"`
	Connects    uint32 `json:"connects"`
	Queries     uint32 `json:"queries"`
	Updates     uint32 `json:"updates"`
}

// limitFields are such limits as typed.
type limitFields [4]string

var limitNames = []string{"Concurrent connections", "Connections per hour", "Queries per hour", "Updates per hour"}

func (l accountLimits) fields() (fields limitFields) {
	for i, limit := range []uint32{l.Connections, l.Connects, l.Queries, l.Updates} {
		fields[i] = strconv.FormatUint(uint64(limit), 10)
	}
	return fields
}

// limits reports also whether all are numbers the server takes.
func (f *limitFields) limits() (accountLimits, bool) {
	var limits [4]uint32
	for i, typed := range f {
		limit, err := strconv.ParseUint(strings.TrimSpace(typed), 10, 32)
		if err != nil {
			return accountLimits{}, false
		}
		limits[i] = uint32(limit)
	}
	return accountLimits{limits[0], limits[1], limits[2], limits[3]}, true
}

func (f *limitFields) declare() {
	ui.Column().FillWidth().Gap(12).Children(func() {
		for i, name := range limitNames {
			ui.KeyInt(i)
			ui.Row().FillWidth().Gap(12).Items(ui.Center).Children(func() {
				ui.Text(tr(name)).FontSize(14).Color(ink).Basis(0).Grow(1)
				ui.TextField(&f[i], tr(name), "").Width(128).Height(32)
			})
		}
		ui.Wrap(tr("Zero uses the global max_user_connections setting for concurrent connections and removes hourly limits.")).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
		if _, ok := f.limits(); !ok {
			ui.Wrap(tr("Enter a whole number from 0 to 4294967295.")).FontSize(12).LineHeight(16).Color(danger).FillWidth()
		}
	})
}

// limitsForm changes the limits of an account.
type limitsForm struct {
	open   bool
	page   *usersPage
	role   roleID
	before accountLimits
	fields limitFields
}

func (f *limitsForm) show(page *usersPage) {
	w, role := page.workspace, page.selected
	page.limiting = true
	w.background.run(func() func() {
		var limits accountLimits
		err := w.core.call("roles.limits", roleRequest{page.at, role}, &limits)
		return func() {
			page.limiting = false
			switch {
			case page.selected != role:
			case err != nil:
				w.reportOperation(err)
			default:
				*f = limitsForm{open: true, page: page, role: role, before: limits, fields: limits.fields()}
			}
		}
	})
}

func (f *limitsForm) declare(*workspace) {
	if !f.open {
		return
	}
	ui.Key("limits form")
	cancel, agreed := false, false
	limits, ok := f.fields.limits()
	dismissed, closed := dialog{name: "limits", title: tr("Resource limits") + " · " + f.role.label(), width: 448, fills: true}.declare(f.fields.declare, func() {
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		agreed = enabled(textButton(tr("Preview SQL"), primaryButton, nil), ok && limits != f.before).Clicked()
	})
	switch {
	case agreed && f.page.selected == f.role:
		ui.After(func() { f.page.change(roleChange{Change: "limits", Limits: &limits, Before: &f.before}, true) })
	case cancel || dismissed || closed:
		*f = limitsForm{}
	}
}
