package main

import (
	"fmt"
	"slices"
	"strings"
)

// What of the objects moves.
const (
	structureAndData = "structureAndData"
	structureOnly    = "structureOnly"
	dataOnly         = "dataOnly"
)

// What becomes of a table that is there already.
const (
	keepAndAdd     = "append"
	overwriteRows  = "overwrite"
	skipDuplicates = "skipDuplicates"
	upsertRows     = "upsert"
	rebuildTables  = "rebuild"
)

// transferAbilities is what the core can do between two connections; see transfer.rs.
type transferAbilities struct {
	Kinds            []objectKind `json:"kinds"`
	NoSnapshot       bool         `json:"noSnapshot"`
	Filters          bool         `json:"filters"`
	Upsert           bool         `json:"upsert"`
	Rebuild          bool         `json:"rebuild"`
	SkipDuplicates   bool         `json:"skipDuplicates"`
	TableTransaction bool         `json:"tableTransaction"`
	ForeignKeyChecks bool         `json:"foreignKeyChecks"`
	StripNotNull     bool         `json:"stripNotNull"`
	SourceTimeout    int          `json:"sourceTimeout"` // in seconds
	TargetTimeout    int          `json:"targetTimeout"`
}

type transferObjects struct {
	Kind  objectKind `json:"kind"`
	Names []string   `json:"names"`
}

type transferSelection struct {
	Kind  objectKind `json:"objectType"`
	Names []string   `json:"names"`
}

// transferRequest is the core's TransferRequest.
type transferRequest struct {
	ID               string              `json:"transferId"`
	SourceConnection string              `json:"sourceConnectionId"`
	SourceDatabase   string              `json:"sourceDatabase"`
	SourceSchema     string              `json:"sourceSchema"`
	TargetConnection string              `json:"targetConnectionId"`
	TargetDatabase   string              `json:"targetDatabase"`
	TargetSchema     string              `json:"targetSchema"`
	Tables           []string            `json:"tables"`
	Objects          []transferSelection `json:"objects"`
	CreateTable      bool                `json:"createTable"`
	Content          string              `json:"content"`
	Mode             string              `json:"mode"`
	TableNameCase    string              `json:"targetTableNameCase"`
	TableNames       map[string]string   `json:"targetTableNames,omitempty"`
	ColumnNameCase   string              `json:"targetColumnNameCase"`
	StripNotNull     bool                `json:"stripNotNull"`
	OneTransaction   bool                `json:"transactionPerTable"`
	Ownership        string              `json:"ownershipPolicy"`
	BatchSize        int                 `json:"batchSize"` // zero for the core's own choice
	Filters          map[string]string   `json:"tableFilters,omitempty"`
	Rebuild          bool                `json:"dropTargetBeforeCreate"`
	RebuildConfirmed bool                `json:"dropTargetConfirmed"`
}

// transferJob is a request with what holds for this run only.
type transferJob struct {
	Request    transferRequest `json:"request"`
	Timeout    *int            `json:"operationTimeoutSecs"` // nil for that of each connection
	SkipChecks bool            `json:"skipTargetForeignKeyChecks"`

	noSnapshot bool
}

func (r *transferRequest) count() int {
	count := len(r.Tables)
	for _, selection := range r.Objects {
		count += len(selection.Names)
	}
	return count
}

// strategyLabel is what becomes of the tables that are there, in words.
func strategyLabel(content, strategy string) string {
	if content == structureOnly {
		switch strategy {
		case rebuildTables:
			return "Rebuild structure (RENAME + CREATE)"
		case overwriteRows:
			return "Replace existing objects"
		}
		return "Keep existing tables"
	}
	return map[string]string{
		keepAndAdd: "Append (INSERT)", overwriteRows: "Overwrite (TRUNCATE + INSERT)",
		skipDuplicates: "Skip duplicate keys (keep existing rows)", upsertRows: "Upsert (INSERT or UPDATE by PK)",
		rebuildTables: "Rebuild structure and data (RENAME + CREATE + INSERT)",
	}[strategy]
}

func (r *transferRequest) strategy() string {
	if r.Rebuild {
		return rebuildTables
	}
	return r.Mode
}

// endpoint is a connection, a database and a schema in one word.
func endpoint(connection, database, schema string) string {
	parts := []string{connection, database}
	if schema != database {
		parts = append(parts, schema)
	}
	return strings.Join(slices.DeleteFunc(parts, func(part string) bool { return part == "" }), ".")
}

// transferPreview is the core's TransferOwnershipPreview.
type transferPreview struct {
	MissingOwners []string `json:"missingOwners"`
	TargetOwner   string   `json:"targetOwner"`
	Rebuild       *struct {
		SQL        string `json:"sql"`
		BackupSQL  string `json:"backupSql"`
		CleanupSQL string `json:"cleanupSql"`
		Tables     []struct {
			Backup string `json:"backupTable"`
		} `json:"tables"`
	} `json:"rebuild"`
	Structure *struct {
		SQL             string               `json:"sql"`
		Operations      []structureOperation `json:"operations"`
		ObjectsExpanded bool                 `json:"schemaObjectsExpanded"`
	} `json:"structure"`
}

type structureOperation struct {
	Kind   string `json:"kind"`
	Object string `json:"objectName"`
	Source string `json:"sourceTable"`
	Target string `json:"targetTable"`
}

func (o structureOperation) String() string {
	table := o.Target
	if table == "" {
		table = o.Source
	}
	mapped := table
	if o.Source != "" && o.Target != "" && o.Source != o.Target {
		mapped = o.Source + " → " + o.Target
	}
	switch o.Kind {
	case "createSchema":
		return "CREATE schema " + o.Object
	case "createTable":
		return "CREATE table " + mapped
	case "skipExistingTable":
		return "SKIP table " + mapped + " — target already exists"
	case "rebuildTable":
		return "REBUILD table " + mapped
	case "createIndex":
		return fmt.Sprintf("CREATE index %s ON %s", o.Object, table)
	case "addForeignKey":
		return fmt.Sprintf("ADD FK %s ON %s", o.Object, table)
	case "createSequence":
		return "CREATE sequence " + o.Object
	case "bindSequence":
		return fmt.Sprintf("BIND sequence %s TO %s", o.Object, table)
	}
	if o.Object != "" {
		return fmt.Sprintf("ADD COMMENT ON column %s.%s", table, o.Object)
	}
	return "ADD COMMENT ON table " + table
}

// sql is what will run on the target, in the order it will, or "" where nothing needs a
// look at it.
func (p *transferPreview) sql() string {
	var parts []string
	if p.Rebuild != nil {
		parts = append(parts, p.Rebuild.BackupSQL)
	}
	if p.Structure != nil {
		parts = append(parts, p.Structure.SQL)
	}
	if p.Rebuild != nil {
		parts = append(parts, p.Rebuild.CleanupSQL)
	}
	sql := strings.Join(slices.DeleteFunc(parts, func(part string) bool { return part == "" }), "\n\n")
	if sql == "" && p.Rebuild != nil {
		return p.Rebuild.SQL
	}
	return sql
}

// plan is what the preview says about a request, a line for each thing.
func (p *transferPreview) plan(request *transferRequest) []string {
	var lines []string
	if p.Rebuild != nil {
		tables := p.Rebuild.Tables
		if p.Structure == nil {
			lines = append(lines, trf("Rebuild %d table(s): existing target tables are renamed to backups first, then rebuilt from the source structure and populated; backups are removed after all steps succeed.", len(tables)))
		}
		for _, table := range tables {
			if table.Backup == "" {
				lines = append(lines, tr("Some target tables do not exist yet and will be created without a backup."))
				break
			}
		}
	}
	if p.Structure == nil {
		return lines
	}
	lines = append(lines, tr("Structure transfer plan"))
	lines = append(lines, planCounts(p.Structure.Operations)...)
	if len(p.Structure.Operations) > 0 {
		lines = append(lines, tr("Planned operations"))
		for _, operation := range p.Structure.Operations {
			lines = append(lines, "• "+operation.String())
		}
	}
	lines = append(lines, tr("SQL Preview"))
	if !p.Structure.ObjectsExpanded {
		var names []string
		for _, selection := range request.Objects {
			if len(selection.Names) > 0 {
				names = append(names, strings.Join(selection.Names, ", "))
			}
		}
		if len(names) > 0 {
			lines = append(lines, trf("Selected non-table objects (%s) are transferred during execution; their generated DDL is not expanded in this preview.", strings.Join(names, "; ")))
		}
	}
	return append(lines, tr("Preview only: DBX re-validates the current target structure before executing."))
}

// planCounts sums up what a plan creates, skips and rebuilds.
func planCounts(operations []structureOperation) []string {
	counts := map[string]int{}
	sequences := map[string]bool{}
	for _, operation := range operations {
		switch operation.Kind {
		case "createSequence", "bindSequence": // the same one often is both
			sequences[operation.Object] = true
		default:
			counts[operation.Kind]++
		}
	}
	counts["createSequence"] = len(sequences)
	var created []string
	for _, kind := range []struct{ kind, one, many string }{
		{"createSchema", "schema", "schemas"}, {"createTable", "table", "tables"}, {"createIndex", "index", "indexes"},
		{"addForeignKey", "foreign key", "foreign keys"}, {"createSequence", "sequence", "sequences"}, {"addComment", "comment", "comments"},
	} {
		if n := counts[kind.kind]; n == 1 {
			created = append(created, "1 "+kind.one)
		} else if n > 1 {
			created = append(created, fmt.Sprintf("%d %s", n, kind.many))
		}
	}
	var lines []string
	if len(created) > 0 {
		lines = append(lines, tr("Created: ")+strings.Join(created, " · "))
	}
	if n := counts["skipExistingTable"]; n > 0 {
		lines = append(lines, trf("Skipped: %s", trf("%d "+plural(n, "table"), n)))
	}
	if n := counts["rebuildTable"]; n > 0 {
		lines = append(lines, trf("Rebuilt: %s", trf("%d "+plural(n, "table"), n)))
	}
	return lines
}
