package main

import (
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// tableStructure makes the page of a table one that changes the table: it has the
// columns and indexes as drafts, and the statements that make the changes. Nothing
// happens to the table before the statements are applied.
type tableStructure struct {
	page        *tablePage
	creating    bool   // there is no such table yet
	keyed       bool   // a new table starts with a key column
	applied     func() // the statements ran; nil where the page goes on with the table
	keep        func() // keeps the drafts for later; nil where they can only be applied
	oracle      oracleParts
	resumed     json.RawMessage // the drafts that were kept before, which it starts from
	restored    string          // the draft as it was then
	was         *structureInfo  // nil until it was read
	columns     []*columnDraft
	indexes     []*indexDraft
	foreignKeys []*foreignKeyDraft
	triggers    []*triggerDraft
	comment     string
	options     tableOptions // of a table of MySQL

	loading, saving bool
	reads           int    // tells the reply of the last read from one it replaced
	failure         string // why the structure could not be read
	problem         string // why the changes could not be applied

	plan     changePlan
	planned  string // the draft plan is for
	planning bool
	sql      ddlView

	tab       structureTab
	search    ui.Field
	made      int    // numbers the drafts
	chosen    int    // the draft whose row is selected, by its number
	focus     int    // the draft whose name takes the keyboard next
	locate    string // the column to select once the table is read
	reveal    int    // the column to bring into view, by its number
	lists     lists
	scrolls   [structureIndexes + 1]*ui.ScrollState
	drag      ui.DragState
	dropAfter bool    // the dragged column goes below the row it is over
	folded    bool    // the statements are out of the way
	planWidth float32 // the room their lines have
}

type structureTab uint8

const (
	structureColumns structureTab = iota
	structureIndexes
	structureForeignKeys
	structureConstraints
	structureTriggers
	structureDDL
)

// structureInfo is what table.structure tells; see Structure in table_structure.rs.
type structureInfo struct {
	Columns     []*columnDraft     `json:"columns"`
	Indexes     []*indexDraft      `json:"indexes"`
	ForeignKeys []*foreignKeyDraft `json:"foreignKeys"`
	Comment     string             `json:"comment"`
	Owner       string             `json:"owner"`
	Types       []dataType         `json:"types"`
	Partitioned bool               `json:"partitioned"`
	Foreign     bool               `json:"foreign"`
	// Mysql is for the core alone, and is there for a table of MySQL.
	Mysql    json.RawMessage `json:"mysql,omitempty"`
	Options  tableOptions    `json:"options"`
	Choices  tableChoices    `json:"choices"`
	Triggers []*triggerDraft `json:"triggers"`
}

// tableOptions is what is said of a whole table of MySQL.
type tableOptions struct {
	Engine    string `json:"engine"`
	Charset   string `json:"charset"`
	Collation string `json:"collation"`
	Counter   string `json:"counter"` // the next number, or "" when it is not known
}

type tableChoices struct {
	Engines  []string `json:"engines"`
	Charsets []struct {
		Name       string   `json:"name"`
		Collations []string `json:"collations"`
	} `json:"charsets"`
}

// collations are those of a character set, its default first.
func (c *tableChoices) collations(charset string) []string {
	for _, set := range c.Charsets {
		if strings.EqualFold(set.Name, charset) {
			return set.Collations
		}
	}
	return nil
}

func (c *tableChoices) charsets() []string {
	names := make([]string, len(c.Charsets))
	for i, set := range c.Charsets {
		names[i] = set.Name
	}
	return names
}

// structureLimits is what a database lets be changed of a table that is there.
type structureLimits struct {
	name        string
	columns     bool // whether a column may be empty, its default and the key, not only its name and type
	comments    bool
	moves       bool // columns have an order that can be changed
	foreignKeys bool
	triggers    bool
	constraints bool // they are listed
	// Of an index: what it can be, what PostgreSQL has beyond that, and its condition.
	indexTypes  []string
	indexExtras bool
	concurrent  bool // it can be made while the table is written to
	indexFilter bool
	column      string      // the type a new column has, when it is not varchar(255)
	presets     [][2]string // for the default of a column
	noRestrict  bool        // a foreign key has no RESTRICT
	noExtended  bool        // a column has no extended properties
	noIndexing  bool        // its indexes are only listed, and it has no foreign keys and triggers
	fixedTypes  bool        // a column that is there keeps its type
	timings     []string    // of a trigger, when they are not BEFORE and AFTER
}

var limitsOf = map[string]*structureLimits{
	"postgres": {name: "PostgreSQL", columns: true, comments: true, foreignKeys: true, constraints: true, indexTypes: indexTypes, indexExtras: true, concurrent: true, indexFilter: true, presets: defaultPresets},
	"mysql":    {name: "MySQL", columns: true, comments: true, moves: true, foreignKeys: true, triggers: true, indexTypes: mysqlIndexTypes, presets: timePresets},
	"oracle": {name: "Oracle", columns: true, comments: true, foreignKeys: true, triggers: true, constraints: true, indexTypes: oracleIndexTypes, presets: oraclePresets, column: "varchar2(255)",
		noExtended: true},
	"clickhouse": {name: "ClickHouse", columns: true, comments: true, moves: true, presets: clickhousePresets, column: "String",
		noExtended: true, noIndexing: true},
	"duckdb": {name: "DuckDB", indexTypes: []string{"BTREE"}, presets: defaultPresets[:6], column: "TEXT",
		noExtended: true, fixedTypes: true},
	"dameng":   {name: "Dameng", columns: true, comments: true, indexTypes: oracleIndexTypes, presets: oraclePresets, column: "varchar2(255)"},
	"kingbase": {name: "KingbaseES", columns: true, comments: true, foreignKeys: true, constraints: true, indexTypes: indexTypes, indexExtras: true, indexFilter: true, presets: defaultPresets},
	"sqlserver": {name: "SQL Server", columns: true, comments: true, foreignKeys: true, triggers: true, constraints: true, indexTypes: mssqlIndexTypes, indexExtras: true, indexFilter: true, presets: mssqlPresets, column: "nvarchar(255)",
		noRestrict: true, timings: []string{"AFTER", "INSTEAD OF"}},
	"sqlite": {name: "SQLite", column: "text", indexTypes: []string{"BTREE"}, indexFilter: true, presets: timePresets},
}

type dataType struct {
	Name string `json:"name"`
	// Length is what the type starts with, or nil when it takes none.
	Length *string `json:"length"`
}

// columnDraft is a column as it shall be. Original is what it was, for the core.
type columnDraft struct {
	ID           string          `json:"id"`
	Name         string          `json:"name"`
	DataType     string          `json:"dataType"`
	Nullable     bool            `json:"isNullable"`
	Default      string          `json:"defaultValue"`
	Comment      string          `json:"comment"`
	Key          bool            `json:"isPrimaryKey"`
	Extra        columnExtra     `json:"extra"`
	Original     json.RawMessage `json:"original,omitempty"`
	Position     *int            `json:"originalPosition,omitempty"`
	Dropped      bool            `json:"markedForDrop"`
	CharacterSet string          `json:"characterSet"`
	Collation    string          `json:"collation"`

	number          int
	length          string   // the length in DataType, as it is typed
	values          []string // those of an enum, which DataType has as well
	hit, grip       gfx.ID   // the row and what it is dragged by
	seed, increment string   // of the identity, as they are typed
}

// columnExtra has the identity of PostgreSQL, and what follows it of MySQL. SQL Server has
// an identity too, and Generated of a computed column.
type columnExtra struct {
	Identity      *columnIdentity `json:"identity,omitempty"`
	AutoIncrement bool            `json:"autoIncrement"`
	OnUpdate      bool            `json:"onUpdateCurrentTimestamp"`
	Generated     json.RawMessage `json:"generated,omitempty"`
}

type columnIdentity struct {
	Generation string `json:"generation,omitempty"`
	Seed       *int64 `json:"seed,omitempty"`
	Increment  *int64 `json:"increment,omitempty"`
}

type indexDraft struct {
	ID           string          `json:"id"`
	Name         string          `json:"name"`
	Columns      []string        `json:"columns"`
	Unique       bool            `json:"isUnique"`
	Primary      bool            `json:"isPrimary"`
	Filter       string          `json:"filter"`
	Type         string          `json:"indexType"`
	Included     []string        `json:"includedColumns"`
	Opclasses    []*string       `json:"columnOpclasses"`
	Comment      string          `json:"comment"`
	Concurrently bool            `json:"concurrently"`
	Original     json.RawMessage `json:"original,omitempty"`
	Dropped      bool            `json:"markedForDrop"`

	number int
	named  bool // the user has typed its name
}

// changePlan is the statements that make the drafts of the table, or what is wrong with
// the drafts.
type changePlan struct {
	Statements []string `json:"statements"`
	Warnings   []string `json:"warnings"`
	// Rebuilds is set when SQLite makes the table anew, which takes the drafts.
	Rebuilds string      `json:"rebuilds"`
	oracle   *oraclePlan // instead of running the statements as they are
}

// changesStructure reports whether the structure of the table can be changed here.
func (t *tablePage) changesStructure() bool {
	return t.tab.workspace.changesTables(t.object.target) && t.object.Kind == "TABLE"
}

func (s *tableStructure) limits() *structureLimits { return limitsOf[s.databaseType()] }

func (s *tableStructure) mysql() bool { return s.databaseType() == "mysql" }

// databaseType is the type whose table rules the connection follows.
func (s *tableStructure) databaseType() string {
	return s.page.tab.workspace.structureType(s.page.object.target)
}

func (t *tablePage) openStructure() { t.tab.workspace.openStructure(t.object) }

// openStructure shows the tab that changes a table, and opens it when there is none.
func (w *workspace) openStructure(object objectRequest) {
	for _, tab := range w.queryTabs() {
		if tab.table != nil && tab.table.structure != nil && tab.table.object == object {
			w.activate(tab)
			return
		}
	}
	w.structureTab(trf("Edit: %s", object.Name), object, false)
}

// createTable opens a tab for a table that is not there yet.
func (w *workspace) createTable(at target) {
	w.structureTab(tr("Create Table"), objectRequest{target: at, Kind: tableKind}, true)
}

func (w *workspace) structureTab(title string, object objectRequest, creating bool) {
	tab := w.newTab(title, object.target, "")
	tab.showTable(object)
	tab.table.changeStructure()
	tab.table.structure.creating = creating
	w.insertTab(len(w.tabs), tab)
	tab.table.open()
}

// changesTables reports whether tables of a database can be made and changed here.
func (w *workspace) changesTables(at target) bool {
	return limitsOf[w.structureType(at)] != nil && !at.isLinked()
}

func (t *tablePage) changeStructure() { t.structure = &tableStructure{page: t, lists: lists{font: 11}} }

// locateColumn selects the column with a name and brings it into view, once the table was
// read.
func (s *tableStructure) locateColumn(name string) {
	s.tab, s.locate = structureColumns, name
	s.search.SetText("") // which may leave the column out
	s.showLocated()
}

func (s *tableStructure) showLocated() {
	if s.locate == "" || s.was == nil {
		return
	}
	if i := slices.IndexFunc(s.columns, func(c *columnDraft) bool { return c.Name == s.locate }); i >= 0 {
		s.chosen, s.reveal = s.columns[i].number, s.columns[i].number
	}
	s.locate = ""
}

// load reads the structure of the table, and drops the drafts.
func (s *tableStructure) load() {
	s.loading = true
	s.reads++
	creating := s.creating
	read, core, object := s.reads, s.page.tab.workspace.core, s.page.object
	s.page.tab.workspace.background.run(func() func() {
		info := new(structureInfo)
		var err error
		if creating {
			err = core.call("table.newStructure", object.target, info)
		} else {
			err = core.call("table.structure", object, info)
		}
		return func() {
			if s.reads != read {
				return
			}
			s.loading, s.failure, s.problem = false, "", ""
			if err != nil {
				s.was, s.failure = nil, err.Error()
				return
			}
			s.page.tab.workspace.noteQueried(object.ConnectionID)
			s.take(info)
		}
	})
}

func (s *tableStructure) take(info *structureInfo) {
	s.was, s.columns, s.indexes, s.foreignKeys, s.comment = info, info.Columns, info.Indexes, info.ForeignKeys, info.Comment
	s.options, s.triggers = info.Options, info.Triggers
	s.plan, s.chosen, s.lists.open = changePlan{}, 0, ""
	s.oracle = oracleParts{}
	if s.resumed != nil && !s.restore(s.resumed) {
		s.resumed, s.problem = nil, trf(changedSinceDraft, s.page.object.Name)
	}
	for _, c := range s.columns {
		c.number = s.number()
		c.readLength(s)
		c.readIdentity()
	}
	for _, index := range s.indexes {
		index.number, index.named = s.number(), true
	}
	for _, key := range s.foreignKeys {
		key.number = s.number()
	}
	for _, trigger := range s.triggers {
		trigger.number = s.number()
	}
	s.page.drawer.forget()
	switch s.planned = s.draft(); {
	case s.resumed != nil:
		s.restored, s.planned = s.planned, "" // it needs statements as it is
	case s.creating:
		s.planned = "" // it needs statements as it is
		s.focus = theTableName
		if s.keyed {
			s.addKeyColumn()
		}
	}
	s.showPlan()
	s.showLocated()
}

func (s *tableStructure) number() int {
	s.made++
	return s.made
}

// draft is the parameters that ask for the plan.
func (s *tableStructure) draft() string {
	draft, _ := json.Marshal(struct {
		objectRequest
		Columns         []*columnDraft     `json:"columns"`
		Indexes         []*indexDraft      `json:"indexes"`
		ForeignKeys     []*foreignKeyDraft `json:"foreignKeys"`
		Comment         string             `json:"comment"`
		OriginalComment string             `json:"originalComment"`
		Partitioned     bool               `json:"partitioned"`
		Foreign         bool               `json:"foreign"`
		Mysql           json.RawMessage    `json:"mysql,omitempty"`
		Options         tableOptions       `json:"options"`
		Triggers        []*triggerDraft    `json:"triggers"`
		Creating        bool               `json:"creating,omitempty"`
		Constraint      *constraintEdit    `json:"constraint,omitempty"` // of Oracle
	}{s.page.object, s.columns, s.indexes, s.foreignKeys, s.comment, s.was.Comment, s.was.Partitioned, s.was.Foreign, s.was.Mysql, s.options, s.triggers, s.creating, s.oracle.constraint.edit()})
	return string(draft)
}

// keepPlan has the plan made again when a draft has changed since. One plan is made at a
// time, so typing asks no faster than the answers come.
func (s *tableStructure) keepPlan() {
	if s.was == nil || s.loading || s.saving || s.planning {
		return
	}
	draft := s.draft()
	if draft == s.planned {
		return
	}
	s.planning = true
	was, core, oracle := s.was, s.page.tab.workspace.core, s.oracleRequest(draft)
	s.page.tab.workspace.background.run(func() func() {
		var plan changePlan
		var err error
		if oracle != nil {
			plan, err = core.planOracle(oracle)
		} else {
			err = core.call("table.planChange", json.RawMessage(draft), &plan)
		}
		return func() {
			s.planning = false
			if s.was != was {
				return // the table was read again since
			}
			if err != nil {
				plan = changePlan{Warnings: []string{err.Error()}}
			}
			s.plan, s.planned = plan, draft
			s.showPlan()
		}
	})
}

func (s *tableStructure) showPlan() {
	s.sql.show(dialectFor(s.page.tab.databaseType()), strings.Join(s.plan.Statements, "\n"))
	s.sql.view.Snapshot.Style, s.sql.view.Snapshot.Wrap = &planStyle, true
}

// ready reports whether the statements can be applied: they are for the drafts as they
// are now, and nothing is wrong with those.
func (s *tableStructure) ready() bool {
	return s.was != nil && !s.loading && !s.saving && !s.planning && len(s.plan.Statements) > 0 && len(s.plan.Warnings) == 0 && s.planned == s.draft()
}

func (s *tableStructure) changed() bool {
	if s.creating && strings.TrimSpace(s.page.object.Name) == "" {
		return false // it always has something to say
	}
	return s.was != nil && (len(s.plan.Statements) > 0 || len(s.plan.Warnings) > 0)
}

// apply runs the statements on screen once the user has agreed to them, and calls done
// with whether they all ran.
func (s *tableStructure) apply(done func(applied bool)) {
	tab, plan, draft := s.page.tab, s.plan, s.planned
	if !s.ready() || tab.editor.safety.asking {
		s.folded = false // what is wrong with the drafts is there
		done(false)
		return
	}
	tab.editor.safety.ask(tab, s.page.object.target, strings.Join(plan.Statements, "\n"), func() { s.run(plan, draft, done) })
}

// run changes the table and reads it again.
func (s *tableStructure) run(plan changePlan, draft string, done func(applied bool)) {
	s.saving, s.problem = true, ""
	w, object, creating := s.page.tab.workspace, s.page.object, s.creating
	w.background.run(func() func() {
		var nothing any
		var source json.RawMessage
		if plan.Rebuilds != "" {
			source = json.RawMessage(draft)
		}
		var err error
		if plan.oracle != nil {
			err = w.core.applyOracle(object, plan.oracle, creating)
		} else {
			err = w.core.call("table.alter", struct {
				objectRequest
				Statements []string        `json:"statements"`
				Rebuilds   string          `json:"rebuilds,omitempty"`
				Draft      json.RawMessage `json:"draft,omitempty"`
			}{object, plan.Statements, plan.Rebuilds, source}, &nothing)
		}
		return func() {
			s.saving = false
			w.historyChanged()
			if err != nil {
				s.problem = err.Error()
				w.tableChanged(object) // by the statements before the one that failed
				done(false)
				return
			}
			if s.plan = (changePlan{}); s.creating {
				s.creating = false
				s.page.tab.title = trf("Edit: %s", object.Name)
				w.toaster.Show(tr("Table created successfully"), "", ui.ToastDefault)
				w.tablesChanged(object.target)
			} else {
				w.toaster.Show(tr("Table structure updated"), "", ui.ToastDefault)
			}
			w.tableChanged(object)
			if done(true); s.applied != nil {
				s.applied()
				return
			}
			s.load()
		}
	})
}

// tableChanged has what is known of a table read again when it is next needed.
func (w *workspace) tableChanged(object objectRequest) {
	for _, tab := range w.queryTabs() {
		if tab.table != nil && tab.table.object == object {
			tab.table.stale = true
			tab.table.drawer.forget()
		}
	}
	var node *treeNode
	for _, root := range w.sidebar.contents.roots {
		if root.at.ConnectionID == object.ConnectionID {
			node = root
		}
	}
	for _, step := range []struct {
		kind nodeKind
		name string
	}{{databaseNode, object.Database}, {schemaNode, object.Schema}, {groupNode, groupLabels[object.Kind]}, {objectNode, object.Name}} {
		if node != nil && step.name != "" { // MySQL has no schemas
			node = node.find(step.kind, step.name)
		}
	}
	if node != nil {
		w.sidebar.refresh(node)
	} else {
		w.metadata.forget(object.ConnectionID)
	}
}

// theTableName is where the keyboard goes when it is not to a draft.
const theTableName = -1

// addKeyColumn starts a new table of a diagram with a number that tells its rows apart, as
// createDefaultIdColumn of the web client.
func (s *tableStructure) addKeyColumn() {
	c := &columnDraft{Name: "id", DataType: "bigint", Key: true}
	switch s.page.tab.databaseType() {
	case "sqlite":
		c.DataType = "INTEGER" // the type that counts up by itself there
	case "oracle":
		c.DataType = "NUMBER"
	case "clickhouse":
		c.DataType = "UInt64"
	}
	s.insertColumn(0, c)
	s.focus = theTableName // it comes first
}

func (s *tableStructure) addColumn() {
	c := &columnDraft{DataType: "varchar(255)", Nullable: true}
	if usual := s.limits().column; usual != "" {
		c.DataType = usual
	}
	_, c.length = splitType(c.DataType)
	at := len(s.columns)
	if i := s.columnAt(s.chosen); i >= 0 && !s.columns[i].Dropped {
		at = i + 1
	}
	s.insertColumn(at, c)
}

func (s *tableStructure) copyColumn(c *columnDraft) {
	copied := &columnDraft{
		Name: c.Name, DataType: c.DataType, Nullable: c.Nullable, Default: c.Default, Comment: c.Comment,
		CharacterSet: c.CharacterSet, Collation: c.Collation, length: c.length,
	}
	s.insertColumn(s.columnAt(c.number)+1, copied)
}

func (s *tableStructure) insertColumn(at int, c *columnDraft) {
	c.number = s.number()
	c.ID = "new:" + strconv.Itoa(c.number)
	s.columns = slices.Insert(s.columns, at, c)
	s.chosen, s.focus, s.reveal = c.number, c.number, c.number // it takes the keyboard once it is drawn
}

// columnAt is the place of the column with a number, or -1.
func (s *tableStructure) columnAt(number int) int {
	return slices.IndexFunc(s.columns, func(c *columnDraft) bool { return c.number == number })
}

// dropColumn marks a column to be dropped, or takes the mark back. A new column goes at
// once.
func (s *tableStructure) dropColumn(c *columnDraft) {
	if s.chosen == c.number {
		s.chosen = 0
	}
	if c.Original == nil {
		s.columns = slices.Delete(s.columns, s.columnAt(c.number), s.columnAt(c.number)+1)
		return
	}
	c.Dropped = !c.Dropped
}

// takesLength reports whether a type can have a length. A type nobody listed may.
func (s *tableStructure) takesLength(base string) bool {
	if strings.HasSuffix(base, "[]") {
		return false
	}
	known := s.typeNamed(base)
	return known == nil || known.Length != nil
}

func (s *tableStructure) typeNamed(name string) *dataType {
	for i := range s.was.Types {
		if strings.EqualFold(s.was.Types[i].Name, name) {
			return &s.was.Types[i]
		}
	}
	return nil
}

// setType gives a column another type, with the length that type starts with.
func (c *columnDraft) setType(s *tableStructure, name string) {
	length := ""
	if known := s.typeNamed(name); known != nil && known.Length != nil {
		length = *known.Length
	}
	if c.DataType = joinType(name, length); strings.EqualFold(name, "enum") {
		if len(c.values) == 0 {
			c.values = []string{""}
		}
		c.DataType = enumType(c.values)
	}
	if s.mysql() && !mysqlText.MatchString(c.DataType) {
		c.CharacterSet, c.Collation = "", ""
	}
	c.readLength(s)
}

func (c *columnDraft) setLength() {
	base, _ := splitType(c.DataType)
	c.DataType = joinType(base, c.length)
}

func (c *columnDraft) readLength(s *tableStructure) {
	base, length := splitType(c.DataType)
	if c.length = length; !s.takesLength(base) {
		c.length = ""
	}
	if c.isEnum() {
		c.values = enumValues(length)
	}
}

// mysqlText are the types that have a character set.
var mysqlText = regexp.MustCompile(`(?i)^(?:char|varchar|(?:tiny|medium|long)?text|enum|set)\b`)

func (c *columnDraft) isEnum() bool {
	return len(c.DataType) > 5 && strings.EqualFold(c.DataType[:5], "enum(")
}

// enumType is the type of an enum with values, as MySQL writes it.
func enumType(values []string) string {
	literals := make([]string, len(values))
	for i, value := range values {
		literals[i] = "'" + strings.NewReplacer(`\`, `\\`, "'", "''").Replace(value) + "'"
	}
	return fmt.Sprintf("enum(%s)", strings.Join(literals, ","))
}

// enumValues reads the values that enumType wrote.
func enumValues(list string) []string {
	var values []string
	for list != "" {
		list = strings.TrimLeft(list, ", ")
		if !strings.HasPrefix(list, "'") {
			break
		}
		value, i := []byte{}, 1
		for ; i < len(list); i++ {
			if list[i] == '\'' && !strings.HasPrefix(list[i+1:], "'") {
				break
			}
			if c := list[i]; c == '\'' || c == '\\' {
				i++ // the next one is what it stands for
			}
			if i < len(list) {
				value = append(value, list[i])
			}
		}
		values, list = append(values, string(value)), list[min(i+1, len(list)):]
	}
	return values
}

// moveColumn puts the column that was dragged by source at the row it was let go over.
func (s *tableStructure) moveColumn(source, target gfx.ID) {
	from := slices.IndexFunc(s.columns, func(c *columnDraft) bool { return c.grip == source })
	to := slices.IndexFunc(s.columns, func(c *columnDraft) bool { return c.hit == target })
	if from < 0 || to < 0 {
		return
	}
	if s.dropAfter {
		to++
	}
	if to > from {
		to--
	}
	// A column that goes away has no place another could come after.
	for _, c := range s.columns[min(from, to) : max(from, to)+1] {
		if c.Dropped {
			return
		}
	}
	c := s.columns[from]
	s.columns = slices.Insert(slices.Delete(s.columns, from, from+1), to, c)
	s.chosen = c.number
}

// splitType takes the length or precision out of a type. PostgreSQL writes the precision
// of a time before "with time zone", which is a part of the type, and MySQL that of a
// number before "unsigned".
func splitType(name string) (base, length string) {
	name = strings.TrimSpace(name)
	open, end := strings.IndexByte(name, '('), strings.LastIndexByte(name, ')')
	// Parentheses inside <> belong to the element of a nested type, not to the column.
	if open < 0 || end < open || strings.Contains(name[:open], "<") {
		return name, ""
	}
	base, length = strings.TrimSpace(name[:open]), strings.TrimSpace(name[open+1:end])
	switch after := strings.TrimSpace(name[end+1:]); {
	case strings.HasPrefix(after, "["):
		base += after
	case after != "":
		base += " " + after
	}
	return base, length
}

func joinType(base, length string) string {
	length = strings.TrimSpace(length)
	if length == "" {
		return base
	}
	name, after := base, ""
	for _, word := range []string{" with time zone", " without time zone", " unsigned zerofill", " unsigned", " zerofill"} {
		if found, ok := strings.CutSuffix(base, word); ok {
			name, after = found, word
			break
		}
	}
	return name + "(" + length + ")" + after
}

func (c *columnDraft) readIdentity() {
	if identity := c.Extra.Identity; identity != nil {
		text := func(number *int64) string {
			if number == nil {
				return ""
			}
			return strconv.FormatInt(*number, 10)
		}
		c.seed, c.increment = text(identity.Seed), text(identity.Increment)
	}
}

// setIdentity takes over what was typed or chosen for the identity.
func (c *columnDraft) setIdentity(generation string) {
	if generation == "" {
		c.Extra.Identity = nil
		return
	}
	number := func(text string) *int64 {
		if n, err := strconv.ParseInt(strings.TrimSpace(text), 10, 64); err == nil {
			return &n
		}
		return nil
	}
	c.Extra.Identity = &columnIdentity{generation, number(c.seed), number(c.increment)}
}

// keyOf is how a column is found by the server.
type keyOf uint8

const (
	noKey keyOf = iota
	plainKey
	uniqueKey
	primaryKey
)

func (s *tableStructure) keyOf(c *columnDraft) keyOf {
	if c.Key {
		return primaryKey
	}
	best := noKey
	for _, index := range s.indexes {
		if !index.Dropped && !index.Primary && c.Name != "" && slices.Contains(index.Columns, c.Name) {
			best = max(best, index.key())
		}
	}
	return best
}

func (index *indexDraft) key() keyOf {
	switch {
	case index.Primary:
		return primaryKey
	case index.Unique:
		return uniqueKey
	}
	return plainKey
}
