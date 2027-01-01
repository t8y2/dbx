package main

import (
	"cmp"
	"encoding/json"
	"math"
	"slices"
	"strconv"
	"strings"
)

// dumpOptions are what the user last chose for the export of a database. The web client
// keeps the same in the browser (databaseExportOptions.ts).
type dumpOptions struct {
	Structure        bool   `json:"includeStructure"`
	Data             bool   `json:"includeData"`
	Standard         bool   `json:"standardInsert"`
	Single           bool   `json:"singleInsert"`
	Objects          bool   `json:"includeObjects"`
	CreateDatabase   bool   `json:"includeCreateDatabase"`
	DropTable        bool   `json:"dropTableIfExists"`
	OmitIncrement    bool   `json:"omitAutoIncrement"`
	OmitDatabase     bool   `json:"omitDatabaseQualifier"`
	OriginalLanguage bool   `json:"preserveOriginalLanguage"`
	SplitBySize      bool   `json:"splitBySize"`
	SplitByTable     bool   `json:"splitByTable"`
	PartMegabytes    int    `json:"splitSqlPartMaxMb"`
	LimitRows        bool   `json:"limitRowsPerTable"`
	RowLimit         int    `json:"rowsPerTableLimit"`
	SortColumn       string `json:"rowLimitSortColumn"`
	SortDescending   bool   `json:"rowLimitSortDescending"`
}

var defaultDumpOptions = dumpOptions{Structure: true, Data: true, Objects: true, PartMegabytes: 100, RowLimit: 1}

const (
	minPartMegabytes, maxPartMegabytes = 1, 4096
	maxRowLimit                        = 1<<53 - 1
)

// typedNumber is a number in a field, brought into range. What is no number is other.
func typedNumber(typed string, least, most, other int) int {
	number, err := strconv.ParseFloat(strings.TrimSpace(typed), 64)
	if err != nil || math.IsNaN(number) {
		return other
	}
	return int(min(max(number, float64(least)), float64(most)))
}

// dumpRequest is DatabaseExportRequest of the core.
type dumpRequest struct {
	ID             string   `json:"exportId"`
	ConnectionID   string   `json:"connectionId"`
	Database       string   `json:"database"`
	Schema         string   `json:"schema"`
	Path           string   `json:"filePath"`
	Tables         []string `json:"selectedTables,omitempty"`
	Structure      bool     `json:"includeStructure"`
	Data           bool     `json:"includeData"`
	Objects        bool     `json:"includeObjects"`
	CreateDatabase bool     `json:"includeCreateDatabase"`
	DropTable      bool     `json:"dropTableIfExists"`
	OmitDatabase   bool     `json:"omitDatabaseQualifier"`
	OmitIncrement  bool     `json:"omitAutoIncrement"`
	Language       bool     `json:"preserveOriginalLanguage"`
	Dialect        string   `json:"insertDialect"`
	Mode           string   `json:"insertMode"`
	BatchSize      int      `json:"batchSize"`
	Compression    string   `json:"outputCompression,omitempty"`
	PartMegabytes  int      `json:"splitMaxMb,omitempty"`
	RowLimit       int      `json:"rowLimitPerTable,omitempty"`
	SortColumn     string   `json:"rowLimitSortColumn,omitempty"`
	SortDescending *bool    `json:"rowLimitSortDescending,omitempty"`
}

func insertDialect(standard bool) string {
	if standard {
		return "standard"
	}
	return "source"
}

func insertMode(single bool) string {
	if single {
		return "single"
	}
	return "batch"
}

// request is the options as the core takes them.
func (o dumpOptions) request() dumpRequest {
	request := dumpRequest{
		Structure: o.Structure, Data: o.Data, Objects: o.Objects, CreateDatabase: o.CreateDatabase, DropTable: o.DropTable,
		OmitDatabase: o.OmitDatabase, OmitIncrement: o.OmitIncrement, Language: o.OriginalLanguage,
		Dialect: insertDialect(o.Standard), Mode: insertMode(o.Single), BatchSize: 1000,
	}
	switch {
	case o.SplitByTable:
		request.Compression = "zipByTable"
	case o.SplitBySize:
		request.PartMegabytes = o.PartMegabytes
	}
	if o.LimitRows {
		request.RowLimit, request.SortColumn = o.RowLimit, strings.TrimSpace(o.SortColumn)
		if request.SortColumn != "" {
			request.SortDescending = &o.SortDescending
		}
	}
	return request
}

func (o dumpOptions) extension() string {
	if o.SplitBySize || o.SplitByTable {
		return "zip"
	}
	return "sql"
}

// dumpProgress is ExportProgress of the core, with the file it is about.
type dumpProgress struct {
	File         int    `json:"file"`
	Object       string `json:"currentObject"`
	Index        int    `json:"objectIndex"`
	Total        int    `json:"totalObjects"`
	Rows         int    `json:"rowsExported"`
	Preparing    bool   `json:"preparing"`
	ErrorCount   int    `json:"errorCount"`
	ErrorSummary string `json:"errorSummary"`
}

// listedTable is what the core lists of a table or view.
type listedTable struct {
	Name string `json:"name"`
	Type string `json:"table_type"`
}

func (t listedTable) isView() bool { return strings.Contains(strings.ToUpper(t.Type), "VIEW") }

// kind is tableKindFrom of the web client's data dictionary.
func (t listedTable) kind() objectKind {
	switch {
	case strings.Contains(strings.ToUpper(t.Type), "MATERIALIZED"):
		return materializedViewKind
	case t.isView():
		return viewKind
	}
	return tableKind
}

// exportableTables are the tables and views of a schema by name.
func (core *coreSession) exportableTables(at target) ([]listedTable, error) {
	var tables []listedTable
	err := core.call("export.tables", at, &tables)
	slices.SortStableFunc(tables, func(a, b listedTable) int {
		return cmp.Or(strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name)), strings.Compare(a.Name, b.Name))
	})
	return tables, err
}

// tableExport is TableExportRequest of the core.
type tableExport struct {
	target
	ID             string    `json:"exportId"`
	Table          string    `json:"tableName"`
	Path           string    `json:"filePath"`
	Format         string    `json:"format"`
	Mode           string    `json:"insertMode"`
	Dialect        string    `json:"insertDialect"`
	OmitDatabase   bool      `json:"omitDatabaseQualifier"`
	QuoteMode      string    `json:"csvQuoteMode"`
	NullLiteral    string    `json:"nullLiteral"`
	WithoutBOM     bool      `json:"csvWithoutBom"`
	Columns        []string  `json:"columns,omitempty"`
	ColumnTypes    []*string `json:"columnTypes,omitempty"`
	ColumnComments []*string `json:"columnComments,omitempty"`
	CommentRows    bool      `json:"headerCommentRows"`
	AutoFilter     bool      `json:"autoFilter"`
	BigintAsText   bool      `json:"bigintAsText"`
	PrimaryKeys    []string  `json:"primaryKeys,omitempty"`
	PrimaryKeyMode string    `json:"primaryKeyMode,omitempty"`
	BatchSize      int       `json:"batchSize"`
	SkipCount      bool      `json:"skipCount"`
	RowLimit       *int      `json:"rowLimit"`
}

type tableProgress struct {
	Rows  int  `json:"rowsExported"`
	Total *int `json:"totalRows"`
}

// exportSettings are the settings of the other clients that say how tables are written,
// by their names in settingsStore.ts.
type exportSettings struct {
	BatchSize    int    `json:"exportBatchSize"`
	Limited      bool   `json:"exportRowLimitEnabled"`
	RowLimit     int    `json:"exportRowLimit"`
	WithoutBOM   bool   `json:"csvWithoutBom"`
	QuoteMode    string `json:"csvQuoteMode"`
	NullMode     string `json:"csvNullMode"`
	LongAsText   bool   `json:"csvLongIntegerAsText"`
	DatabaseName bool   `json:"generateSqlIncludeDatabaseName"`
	Extractor    struct {
		SQL struct {
			PrimaryKeyMode string `json:"primaryKeyMode"`
		} `json:"sql"`
	} `json:"dataGridExtractorOptions"`
}

const minBatchRows, maxBatchRows, defaultBatchRows = 100, 100_000, 2000

func readExportSettings(stored json.RawMessage) exportSettings {
	settings := exportSettings{BatchSize: defaultBatchRows, RowLimit: 100_000}
	if json.Unmarshal(stored, &settings) != nil {
		settings = exportSettings{BatchSize: defaultBatchRows, RowLimit: 100_000}
	}
	if settings.BatchSize < minBatchRows || settings.BatchSize > maxBatchRows {
		settings.BatchSize = defaultBatchRows
	}
	return settings
}

// apply fills in what the settings decide.
func (s exportSettings) apply(request *tableExport) {
	request.QuoteMode, request.NullLiteral, request.WithoutBOM = "all", `\N`, s.WithoutBOM
	if s.QuoteMode == "necessary" {
		request.QuoteMode = s.QuoteMode
	}
	if s.LongAsText {
		request.QuoteMode += "Excel"
	}
	if s.NullMode == "empty" {
		request.NullLiteral = ""
	}
	request.OmitDatabase = !s.DatabaseName
	request.PrimaryKeyMode = s.Extractor.SQL.PrimaryKeyMode
	if s.Limited {
		request.RowLimit = &s.RowLimit
	}
}
