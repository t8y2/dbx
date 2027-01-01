package main

import (
	"encoding/json"
	"fmt"
	"slices"
	"strconv"
	"sync/atomic"
)

// comparableTypes are the types of databases whose schemas or rows can be compared.
type comparableTypes struct {
	Schemas []string `json:"schemas"`
	Data    []string `json:"data"`
}

// comparisonIDs numbers the comparisons for the core, which keeps what they found.
var comparisonIDs atomic.Int64

func newComparisonID() string { return strconv.FormatInt(comparisonIDs.Add(1), 10) }

// forgetComparison lets go of what the core keeps of a comparison.
func (w *workspace) forgetComparison(id string) {
	if id == "" {
		return
	}
	w.background.run(func() func() {
		_ = w.core.call("compare.forget", map[string]string{"id": id}, new(any))
		return func() {}
	})
}

// compareOptions is what is compared, and how; see SchemaCompareOptions.
type compareOptions struct {
	Tables            bool `json:"tables"`
	PrimaryKeys       bool `json:"primaryKeys"`
	ForeignKeys       bool `json:"foreignKeys"`
	UniqueKeys        bool `json:"uniqueKeys"`
	Views             bool `json:"views"`
	Functions         bool `json:"functions"`
	Indexes           bool `json:"indexes"`
	Sequences         bool `json:"sequences"`
	Triggers          bool `json:"triggers"`
	Rules             bool `json:"rules"`
	Owners            bool `json:"owners"`
	Cascade           bool `json:"cascadeDelete"`
	LastValues        bool `json:"sequenceLastValues"`
	ColumnOrder       bool `json:"compareColumnOrder"`
	Charset           bool `json:"compareCharset"`
	AnyTableNameCase  bool `json:"ignoreTableNameCase"`
	AnyColumnNameCase bool `json:"ignoreColumnNameCase"`
	Rollback          bool `json:"enableRollback"`
	IgnoreComments    bool `json:"ignoreComments"`

	Include     string `json:"tableIncludePattern"`
	Exclude     string `json:"tableExcludePattern"`
	IncludeWins bool   `json:"includeWins"`

	Selected []string       `json:"selectedTables"` // nil for all
	Mappings []tableMapping `json:"tableMappings"`
	Routines []string       `json:"selectedRoutines"` // nil for all
}

type tableMapping struct {
	Source string `json:"sourceTable"`
	Target string `json:"targetTable"`
}

func usualCompareOptions() compareOptions {
	return compareOptions{
		Tables: true, PrimaryKeys: true, ForeignKeys: true, UniqueKeys: true, Views: true, Functions: true, Indexes: true,
		Sequences: true, Triggers: true, Rules: true, Owners: true, LastValues: true, Charset: true, Mappings: []tableMapping{},
	}
}

type compareOperation string

const (
	modifyObject compareOperation = "modify"
	createObject compareOperation = "create"
	deleteObject compareOperation = "delete"
	keepObject   compareOperation = "none"
)

type comparedKind string

const (
	comparedTable      comparedKind = "table"
	comparedView       comparedKind = "view"
	comparedFunction   comparedKind = "function"
	comparedSequence   comparedKind = "sequence"
	comparedRule       comparedKind = "rule"
	comparedOwner      comparedKind = "owner"
	comparedColumn     comparedKind = "column"
	comparedIndex      comparedKind = "index"
	comparedForeignKey comparedKind = "foreignKey"
	comparedTrigger    comparedKind = "trigger"
	comparedOption     comparedKind = "tableOption"
)

// comparedObject is a difference the user can choose. The parts of a changed table are
// objects of their own, right after it.
type comparedObject struct {
	ID        int              `json:"id"`
	Parent    *int             `json:"parent"`
	Operation compareOperation `json:"operation"`
	Kind      comparedKind     `json:"kind"`
	Name      string           `json:"name"`
	Source    string           `json:"sourceName"`
	Target    string           `json:"targetName"`
	Selected  bool             `json:"selected"`
	Changes   []string         `json:"changes"`
	Arguments string           `json:"arguments"`
	Search    string           `json:"search"`

	parts []*comparedObject
}

// targets are what a tick on the object is for: its parts, or itself.
func (o *comparedObject) targets() []*comparedObject {
	parts := slices.DeleteFunc(slices.Clone(o.parts), func(part *comparedObject) bool { return part.Operation == keepObject })
	if len(parts) == 0 {
		return []*comparedObject{o}
	}
	return parts
}

func (o *comparedObject) sourceLabel() string { return o.label(o.Source) }
func (o *comparedObject) targetLabel() string { return o.label(o.Target) }

func (o *comparedObject) label(name string) string {
	if name == "" {
		name = o.Name
	}
	if o.Kind == comparedFunction && o.Arguments != "" {
		return fmt.Sprintf("%s(%s)", name, o.Arguments)
	}
	return name
}

// comparePlan is the script for some of the differences.
type comparePlan struct {
	SQL                string `json:"sql"`
	Rollback           string `json:"rollback"`
	Incomplete         bool   `json:"incomplete"`
	RollbackIncomplete bool   `json:"rollbackIncomplete"`
	Missing            []struct {
		Kind   string `json:"kind"`
		Name   string `json:"name"`
		Table  string `json:"table"`
		Reason string `json:"reason"`
	} `json:"missing"`
	Issues []struct {
		Direction string `json:"direction"`
		Name      string `json:"name"`
		Table     string `json:"table"`
		Reason    string `json:"reason"`
	} `json:"issues"`
	Warnings []struct {
		Table   string `json:"table"`
		Column  string `json:"column"`
		From    string `json:"sourceType"`
		To      string `json:"targetType"`
		Risk    string `json:"risk"`
		Message string `json:"message"`
	} `json:"warnings"`
}

type scriptOptions struct {
	SkipForeignKeys bool `json:"ignoreForeignKeyChecks"`
	DatabaseName    bool `json:"includeDatabaseName"`
}

type comparedDefinitions struct {
	Source string `json:"source"`
	Target string `json:"target"`
}

type destructiveStatement struct {
	Action    string `json:"action"`
	Object    string `json:"objectType"`
	Statement string `json:"statement"`
}

type deployOutcome struct {
	Status     string `json:"status"`
	Executed   int    `json:"executed"`
	Statements int    `json:"statements"`
	Rows       int    `json:"affectedRows"`
	Error      string `json:"error"`
	Failures   []struct {
		Index int    `json:"index"`
		Error string `json:"error"`
	} `json:"failures"`
}

// tableDependency is a table with those it needs and those that need it. The core writes
// it as a list.
type tableDependency struct {
	table           string
	needs, neededBy []string
}

func (d *tableDependency) UnmarshalJSON(data []byte) error {
	return json.Unmarshal(data, &[]any{&d.table, &d.needs, &d.neededBy})
}

// schemasNews is what the core tells while it compares two schemas.
type schemasNews struct {
	Progress *struct {
		Phase   string `json:"phase"`
		Current int    `json:"current"`
		Total   int    `json:"total"`
		Object  string `json:"object"`
	} `json:"progress"`
	Found *struct {
		Objects         []*comparedObject `json:"objects"`
		Dependencies    []tableDependency `json:"dependencies"`
		Version         string            `json:"version"`
		DeploysRoutines bool              `json:"deploysRoutines"`
	} `json:"found"`
}

// comparableColumn is a column of a table whose rows are compared.
type comparableColumn struct {
	Name  string `json:"name"`
	Key   bool   `json:"key"`
	Audit bool   `json:"audit"`
}

// comparedPair is a table with the one of the target it is compared with.
type comparedPair struct {
	Source  string   `json:"sourceTable"`
	Target  string   `json:"targetTable"`
	Keys    []string `json:"keyColumns"` // nil for the primary key
	Ignored []string `json:"ignoredColumns"`
}

// foundTable is what came out for a table.
type foundTable struct {
	Source      string   `json:"sourceTable"`
	Target      string   `json:"targetTable"`
	Status      string   `json:"status"` // different, same or error
	Keys        []string `json:"keyColumns"`
	Columns     []string `json:"columns"`
	Added       int      `json:"added"`
	Removed     int      `json:"removed"`
	Modified    int      `json:"modified"`
	IgnoredOnly int      `json:"ignoredOnly"`
	SourceRows  int      `json:"sourceRows"`
	TargetRows  int      `json:"targetRows"`
	Truncated   bool     `json:"truncated"`
	Budget      int      `json:"rowBudget"`
	Eligible    bool     `json:"syncEligible"`
	Error       string   `json:"error"`
}

// differenceKind is how a row differs; it is also the place of the kind in a table.
type differenceKind int

const (
	addedRows differenceKind = iota
	removedRows
	modifiedRows
)

var differenceKinds = [3]differenceKind{addedRows, removedRows, modifiedRows}

func (k differenceKind) id() string { return [3]string{"added", "removed", "modified"}[k] }
func (k differenceKind) name() string {
	return tr([3]string{"Added", trIn("diff.removed", "Removed"), "Modified"}[k])
}

// comparedValue is a value as the core writes it in JSON.
type comparedValue = json.RawMessage

type comparedRow struct {
	Key    []namedValue `json:"key"`
	Values []struct {
		Column string        `json:"column"`
		Source comparedValue `json:"source"`
		Target comparedValue `json:"target"`
	} `json:"values"`
}

// namedValue is a value with its column. The core writes it as a list.
type namedValue struct {
	column string
	value  comparedValue
}

func (v *namedValue) UnmarshalJSON(data []byte) error {
	return json.Unmarshal(data, &[]any{&v.column, &v.value})
}

// tablesNews is what the core tells while it compares tables: which is next, or what came
// out for one.
type tablesNews struct {
	Next  *int        `json:"next"`
	Found *foundTable `json:"found"`
}

// syncNews is what the core tells while it changes the target.
type syncNews struct {
	Done    *int              `json:"done"`
	Failed  []failedStatement `json:"failed"`
	Waiting string            `json:"waiting"` // the transaction the changes are in
}

type failedStatement struct {
	SQL   string `json:"sql"`
	Error string `json:"error"`
}

// dataPlan is the script for the chosen rows. What runs is the plan with its number.
type dataPlan struct {
	Number     int    `json:"number"`
	Inserts    int    `json:"inserts"`
	Updates    int    `json:"updates"`
	Deletes    int    `json:"deletes"`
	Statements int    `json:"statements"`
	SQL        string `json:"sql"`
}
