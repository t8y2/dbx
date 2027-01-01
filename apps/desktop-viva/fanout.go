package main

import (
	"cmp"
	"encoding/json"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/ui"
)

// fanOut is the dialog that runs the SQL of a tab on several databases
// (MultiDbExecuteDialog.vue).
type fanOut struct {
	open bool
	tab  *queryTab // whose SQL it is
	sql  string
	kind string // the type of the databases

	search   ui.Field
	unfolded map[target]bool   // connections, and databases that have schemas
	names    map[target]*names // what is in those
	chosen   []target
	checked  map[target]string // what is wrong with a chosen one, or ""; none while it waits
	checks   int               // tells the reply of the last check from one it replaced
	checking bool
	touched  bool // the choice was changed since it was last saved or taken from a group
	parallel bool

	groups   targetGroups
	question fanQuestion
	batch    *fanBatch
}

// names are the databases of a connection or the schemas of a database.
type names struct {
	list    []string
	loaded  bool
	loading bool
	failure string
	waiting []func()
}

// showFanOut opens the dialog for the SQL that would run now. One that is at work comes back.
func (w *workspace) showFanOut(tab *queryTab, sql string) {
	f := &w.fanOut
	if f.batch != nil && f.batch.running() {
		f.open = true
		return
	}
	*f = fanOut{open: true, tab: tab, sql: sql, kind: tab.databaseType(), checks: f.checks + 1, unfolded: map[target]bool{}, names: map[target]*names{}, checked: map[target]string{}}
	at := tab.at
	if f.single() {
		at = target{ConnectionID: at.ConnectionID}
	} else if !w.targetsSchemas(at.ConnectionID) {
		at.Schema = ""
	}
	f.chosen = []target{at}
	f.unfold(w, target{ConnectionID: at.ConnectionID})
	f.check(w, nil)
}

// runOnSeveral opens the dialog for what the editor would run.
func (e *sqlEditor) runOnSeveral() {
	sql, start, ok := e.current()
	if selected, _ := e.selected(); selected == "" && (!ok || prefs.ExecuteMode == executeAll) {
		sql = strings.TrimSpace(e.text())
		start = strings.Index(e.text(), sql)
	}
	w := e.tab.workspace
	show := func(filled string) { w.showFanOut(e.tab, filled) }
	switch {
	case e.shell(), e.tab.speaksRedis(), isRequest(sql) && takesRequests(e.tab.databaseType()):
		show(sql) // which has no parameters
	case e.tab.speaksMongo():
		e.translate(sql, show)
	default:
		e.parameters.ask(e.tab, e.tab.at, sql, e.text()[:start+len(sql)], show)
	}
}

// single reports whether all of a server is one target.
func (f *fanOut) single() bool {
	return takesRequests(f.kind) || vectorProducts[f.kind] != "" || f.kind == dynamoStore
}

// targetsSchemas reports whether the schemas of a connection are targets, and not its
// databases.
func (w *workspace) targetsSchemas(connectionID string) bool {
	c := w.connection(connectionID)
	if c == nil {
		return false
	}
	if kind := kindOf(c.DatabaseType, c.DriverProfile); kind != nil {
		return kind.hasSchemas()
	}
	return w.hasSchemas(connectionID)
}

// usable are the connections the SQL can run on, by their names.
func (f *fanOut) usable(w *workspace) []*connection {
	var usable []*connection
	for i := range w.connections {
		if c := &w.connections[i]; c.DatabaseType == f.kind {
			usable = append(usable, c)
		}
	}
	slices.SortStableFunc(usable, func(a, b *connection) int { return compareNames(a.Name, b.Name) })
	return usable
}

// load reads what is in a connection or database once, and then calls then.
func (f *fanOut) load(w *workspace, place target, then func()) {
	found := f.names[place]
	if found == nil {
		found = &names{}
		f.names[place] = found
	}
	if found.loaded {
		then()
		return
	}
	if found.waiting = append(found.waiting, then); found.loading {
		return
	}
	found.loading, found.failure = true, ""
	w.background.run(func() func() {
		read := w.core.databases
		if place.Database != "" {
			read = w.core.schemas
		}
		list, err := read(place)
		return func() {
			found.loading = false
			if err != nil {
				found.failure = said(err.Error())
			} else {
				found.list, found.loaded = list, true
			}
			waiting := found.waiting
			found.waiting = nil
			for _, then := range waiting {
				then()
			}
		}
	})
}

// unfold shows what is in a place, or hides it.
func (f *fanOut) unfold(w *workspace, place target) {
	if f.unfolded[place] = !f.unfolded[place]; f.unfolded[place] && !f.single() {
		f.load(w, place, func() {})
	}
}

// databases are those of a connection. A server that tells none has the one the connection
// names, or one without a name.
func (f *fanOut) databases(w *workspace, connectionID string) []string {
	found := f.names[target{ConnectionID: connectionID}]
	if found == nil || !found.loaded {
		return nil
	}
	if len(found.list) == 0 {
		if c := w.connection(connectionID); c != nil {
			return []string{c.Database}
		}
	}
	return found.list
}

// targetsIn are the targets in a connection or a database that the search finds and that
// are known.
func (f *fanOut) targetsIn(w *workspace, place target) []target {
	c := w.connection(place.ConnectionID)
	switch {
	case c == nil:
		return nil
	case place.Schema != "" || f.single():
		if f.finds(c, place.Database, place.Schema) {
			return []target{place}
		}
		return nil
	case place.Database == "" && len(f.databases(w, c.ID)) > 0 && f.databases(w, c.ID)[0] != "":
		var found []target
		for _, database := range f.databases(w, c.ID) {
			found = append(found, f.targetsIn(w, target{ConnectionID: c.ID, Database: database})...)
		}
		return found
	case place.Database == "" && f.databases(w, c.ID) == nil:
		return nil
	}
	if schemas := f.names[place]; w.targetsSchemas(c.ID) && schemas != nil && len(schemas.list) > 0 {
		var found []target
		for _, schema := range schemas.list {
			found = append(found, f.targetsIn(w, target{ConnectionID: c.ID, Database: place.Database, Schema: schema})...)
		}
		return found
	}
	if f.finds(c, place.Database) {
		return []target{place}
	}
	return nil
}

// finds reports whether the search is in the name of a connection or of what is in it.
func (f *fanOut) finds(c *connection, inside ...string) bool {
	query := strings.ToLower(strings.TrimSpace(f.search.Text()))
	return query == "" || slices.ContainsFunc(append(inside, c.Name), func(name string) bool { return strings.Contains(strings.ToLower(name), query) })
}

// toggle chooses all targets in a place, or none when all were chosen. It reads what is in
// the place first.
func (f *fanOut) toggle(w *workspace, place target) {
	choose := func() {
		inside := f.targetsIn(w, place)
		if len(inside) == 0 {
			return
		}
		if all := !slices.ContainsFunc(inside, func(at target) bool { return !slices.Contains(f.chosen, at) }); all {
			f.chosen = slices.DeleteFunc(slices.Clone(f.chosen), func(at target) bool { return slices.Contains(inside, at) })
		} else {
			for _, at := range inside {
				if !slices.Contains(f.chosen, at) {
					f.chosen = append(f.chosen, at)
				}
			}
		}
		f.touched = true
		f.check(w, nil)
	}
	schemas := w.targetsSchemas(place.ConnectionID)
	switch {
	case f.single() || place.Schema != "" || place.Database != "" && !schemas:
		choose()
	case place.Database != "":
		f.load(w, place, choose)
	default:
		f.load(w, place, func() {
			left := f.databases(w, place.ConnectionID)
			if !schemas || len(left) == 0 {
				choose()
				return
			}
			waits := len(left)
			for _, database := range left {
				f.load(w, target{ConnectionID: place.ConnectionID, Database: database}, func() {
					if waits--; waits == 0 {
						choose()
					}
				})
			}
		})
	}
}

// choose replaces the chosen targets.
func (f *fanOut) choose(w *workspace, chosen []target) {
	f.chosen, f.touched = slices.Clone(chosen), false
	f.checked = map[target]string{}
	f.check(w, nil)
}

func (f *fanOut) drop(w *workspace, at target) {
	f.chosen = slices.DeleteFunc(slices.Clone(f.chosen), func(other target) bool { return other == at })
	f.touched = true
	f.check(w, nil)
}

// check looks whether the chosen targets are still there, and then calls then when all are.
// Without then it looks only at those that were not looked at.
func (f *fanOut) check(w *workspace, then func()) {
	f.checks++
	check := f.checks
	if then != nil {
		f.checked = map[target]string{}
	}
	var open []target
	for _, at := range f.chosen {
		if _, known := f.checked[at]; !known {
			open = append(open, at)
		}
	}
	done := func() {
		f.checking = false
		if then != nil && f.fine() {
			then()
		}
	}
	if len(open) == 0 {
		done()
		return
	}
	f.checking = true
	left := len(open)
	for _, at := range open {
		c, single, schemas := w.connection(at.ConnectionID), f.single(), w.targetsSchemas(at.ConnectionID)
		kind := f.kind
		missing, typed := c == nil, c != nil && c.DatabaseType == kind
		w.background.run(func() func() {
			problem := ""
			switch {
			case missing:
				problem = "Connection no longer exists"
			case !typed:
				problem = "Connection database type no longer matches"
			case !single:
				problem = missingIn(w.core, at, schemas)
			}
			return func() {
				if f.checks != check {
					return
				}
				f.checked[at] = problem
				if left--; left == 0 {
					done()
				}
			}
		})
	}
}

// missingIn says what of a target is not on its server.
func missingIn(core *coreSession, at target, schemas bool) string {
	databases, err := core.databases(target{ConnectionID: at.ConnectionID})
	switch {
	case err != nil:
		return "Target validation failed"
	case at.Database == "" && len(databases) > 0, at.Database != "" && len(databases) > 0 && !slices.Contains(databases, at.Database):
		return "Database no longer exists or is not accessible"
	case at.Schema == "" || !schemas:
		return ""
	}
	found, err := core.schemas(target{ConnectionID: at.ConnectionID, Database: at.Database})
	if err != nil {
		return "Target validation failed"
	}
	if !slices.Contains(found, at.Schema) {
		return "Schema no longer exists or is not accessible"
	}
	return ""
}

// wrong is how many chosen targets cannot be used.
func (f *fanOut) wrong() int {
	count := 0
	for _, at := range f.chosen {
		if f.checked[at] != "" {
			count++
		}
	}
	return count
}

// fine reports whether all chosen targets were looked at and can be used.
func (f *fanOut) fine() bool {
	return len(f.chosen) > 0 && !slices.ContainsFunc(f.chosen, func(at target) bool {
		problem, known := f.checked[at]
		return !known || problem != ""
	})
}

func (w *workspace) targetName(at target) string {
	parts := []string{cmp.Or(w.connectionName(at.ConnectionID), at.ConnectionID), at.Database, at.Schema}
	return strings.Join(slices.DeleteFunc(parts, func(part string) bool { return part == "" }), " / ")
}

// targetGroups are the choices of targets that were saved under a name.
type targetGroups struct {
	current  string // the one the choice was taken from, by its ID
	managing bool

	naming  groupNaming
	subject string // the one that is renamed or deleted
	name    ui.Field
	deletes bool
	// leaving asks what to do with a changed choice before it is left for something else.
	leaving func()
	after   func() // once the choice is saved
}

type groupNaming uint8

const (
	notNaming groupNaming = iota
	savesAs
	savesChanges
	savesCopy
	renames
)

type targetGroup struct {
	ID       string       `json:"id"`
	Name     string       `json:"name"`
	Kind     string       `json:"databaseType"`
	Targets  []savedPlace `json:"targets"`
	Created  string       `json:"createdAt"`
	Updated  string       `json:"updatedAt"`
	LastUsed string       `json:"lastUsedAt,omitempty"`
}

type savedPlace struct {
	ConnectionID string `json:"connectionId"`
	Database     string `json:"database"`
	Schema       string `json:"schema,omitempty"`
}

func (g *targetGroup) places() []target {
	places := make([]target, len(g.Targets))
	for i, at := range g.Targets {
		places[i] = target(at)
	}
	return places
}

// savedTargetGroups are all that are kept, the ones used last first.
func savedTargetGroups() []targetGroup {
	var kept struct {
		Groups []targetGroup `json:"groups"`
	}
	if prefs.TargetGroups != "" {
		_ = json.Unmarshal([]byte(prefs.TargetGroups), &kept) // a broken list is as none
	}
	slices.SortStableFunc(kept.Groups, func(a, b targetGroup) int {
		return cmp.Or(cmp.Compare(cmp.Or(b.LastUsed, b.Updated), cmp.Or(a.LastUsed, a.Updated)), compareNames(a.Name, b.Name))
	})
	return kept.Groups
}

// keepTargetGroups stores the groups, between paints.
func (w *workspace) keepTargetGroups(groups []targetGroup) {
	data, _ := json.Marshal(map[string]any{"version": 1, "groups": groups})
	var kept rawSetting
	_ = kept.UnmarshalJSON(data)
	w.changePreferences(func(p *preferences) { p.TargetGroups = kept })
}

func targetGroupOf(id string) *targetGroup {
	for _, group := range savedTargetGroups() {
		if group.ID == id {
			return &group
		}
	}
	return nil
}

// changed reports whether leaving the choice loses something.
func (f *fanOut) changed() bool {
	if group := targetGroupOf(f.groups.current); group != nil {
		return !slices.Equal(group.places(), f.chosen)
	}
	return f.touched
}

// take chooses the targets of a group, or none for "".
func (f *fanOut) take(w *workspace, id string) {
	f.leave(func() {
		f.groups.current, f.groups.managing = id, false
		if group := targetGroupOf(id); group != nil {
			f.choose(w, group.places())
		} else {
			f.choose(w, nil)
		}
	})
}

// leave calls then once the user has saved a changed choice or given it up.
func (f *fanOut) leave(then func()) {
	if f.changed() {
		f.groups.leaving = then
		return
	}
	then()
}

func (f *fanOut) askName(naming groupNaming, group *targetGroup) {
	g := &f.groups
	g.naming, g.subject = naming, ""
	g.name.SetText("")
	if group != nil {
		g.subject = group.ID
		if naming != savesCopy {
			g.name.SetText(group.Name)
		}
	}
	g.name.Select(0, len(g.name.Text()))
}

// saveGroup does what the dialog with the name is for. It returns what is wrong, if anything.
func (f *fanOut) saveGroup(w *workspace, name string, now time.Time) string {
	g, groups := &f.groups, savedTargetGroups()
	stamp := now.UTC().Format("2006-01-02T15:04:05.000Z")
	same := slices.ContainsFunc(groups, func(group targetGroup) bool {
		return strings.EqualFold(group.Name, name) && !(group.ID == g.subject && g.naming != savesCopy)
	})
	if same {
		return "A group with this name already exists."
	}
	places := make([]savedPlace, len(f.chosen))
	for i, at := range f.chosen {
		places[i] = savedPlace(at)
	}
	at := slices.IndexFunc(groups, func(group targetGroup) bool { return group.ID == g.subject })
	switch {
	case g.naming == renames && at >= 0:
		groups[at].Name, groups[at].Updated = name, stamp
	case g.naming == savesChanges && at >= 0:
		groups[at].Name, groups[at].Targets, groups[at].Updated = name, places, stamp
	default:
		group := targetGroup{ID: uuid(nil), Name: name, Kind: f.kind, Targets: places, Created: stamp, Updated: stamp}
		groups, g.current = append(groups, group), group.ID
	}
	w.keepTargetGroups(groups)
	if g.naming != renames {
		f.touched = false
	}
	g.naming = notNaming
	return ""
}

func (f *fanOut) deleteGroup(w *workspace) {
	id := f.groups.subject
	w.keepTargetGroups(slices.DeleteFunc(savedTargetGroups(), func(group targetGroup) bool { return group.ID == id }))
	if f.groups.current == id {
		f.groups.current = ""
		f.choose(w, nil)
	}
}

// markUsed brings the group in use to the top of the list.
func (f *fanOut) markUsed(w *workspace, now time.Time) {
	groups := savedTargetGroups()
	for i := range groups {
		if groups[i].ID == f.groups.current {
			groups[i].LastUsed = now.UTC().Format("2006-01-02T15:04:05.000Z")
			w.keepTargetGroups(groups)
		}
	}
}
