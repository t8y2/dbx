package main

import (
	"cmp"
	"encoding/json"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

// importFormat is a kind of file that can be imported.
type importFormat struct {
	id, label, about string
	extensions       []string
}

var importFormats = []importFormat{
	{"csv", "CSV", "Comma-separated text", []string{"csv"}},
	{"tsv", "TSV", "Tab-separated text", []string{"tsv"}},
	{"delimited", "Delimited", "Custom text delimiter", []string{"txt"}},
	{"json", "JSON", "Object or array rows", []string{"json"}},
	{"excel", "Excel", "XLS, XLSX, XLSM", []string{"xlsx", "xlsm", "xls"}},
	{"sql", "SQL", "INSERT statements in SQL scripts", []string{"sql"}},
}

// formatOfFile is the format of a file by its name, and CSV for an unknown one.
func formatOfFile(path string) string {
	extension := strings.ToLower(strings.TrimPrefix(filepath.Ext(path), "."))
	for _, format := range importFormats {
		if slices.Contains(format.extensions, extension) {
			return format.id
		}
	}
	return "csv"
}

func delimited(format string) bool {
	return format == "csv" || format == "tsv" || format == "delimited"
}

var nameGaps = regexp.MustCompile(`[\s-]+`)

// tableForFile is a name for the table that is made from a file.
func tableForFile(path string) string {
	name := filepath.Base(path)
	name = strings.TrimSpace(strings.TrimSuffix(name, filepath.Ext(name)))
	return cmp.Or(nameGaps.ReplaceAllString(name, "_"), "imported_data")
}

// parseOptions is TableImportParseOptions of the core.
type parseOptions struct {
	Delimiter        string  `json:"delimiter"`
	DecimalSeparator *string `json:"decimalSeparator"`
	Encoding         *string `json:"encoding"`
	TitleRow         int     `json:"titleRow"`
	DataStartRow     int     `json:"dataStartRow"`
	LastDataRow      int     `json:"lastDataRow"`
	Trim             bool    `json:"trimValues"`
	DecodeGuard      *bool   `json:"decodeFormulaGuard,omitempty"`
	EmptyAsNull      bool    `json:"emptyStringAsNull"`
	NullLiteral      *string `json:"nullLiteral,omitempty"`
	Sheet            *string `json:"sheetName"`
	JSONShape        *string `json:"jsonShape"`
	Dialect          *string `json:"sqlDialect,omitempty"`
}

// importOptions are the choices of the options page.
type importOptions struct {
	Format, Encoding, Delimiter, Decimal, Sheet, Shape string
	TitleRow, DataStartRow, LastDataRow                int
	Trim, DecodeGuard, EmptyAsNull                     bool
}

func newImportOptions(format string) importOptions {
	options := importOptions{Format: format, Encoding: "auto", Delimiter: ",", Decimal: ".", Shape: "auto", TitleRow: 1, DataStartRow: 2}
	if format == "tsv" {
		options.Delimiter = `\t`
	}
	return options
}

// parse is the options as the core takes them: those the format has.
func (o importOptions) parse(databaseType string) parseOptions {
	parse := parseOptions{
		Delimiter: o.Delimiter, TitleRow: o.TitleRow, DataStartRow: o.DataStartRow, LastDataRow: o.LastDataRow,
		Trim: o.Trim, EmptyAsNull: o.EmptyAsNull,
	}
	if o.EmptyAsNull {
		parse.NullLiteral = new(string) // then \N is a text like any other
	}
	switch {
	case delimited(o.Format):
		parse.Encoding, parse.DecimalSeparator, parse.DecodeGuard = &o.Encoding, &o.Decimal, &o.DecodeGuard
	case o.Format == "sql":
		parse.Encoding, parse.Dialect = &o.Encoding, &databaseType
	case o.Format == "json":
		parse.JSONShape = &o.Shape
	case o.Format == "excel" && o.Sheet != "":
		parse.Sheet = &o.Sheet
	}
	return parse
}

type importPreviewRequest struct {
	ConnectionID string       `json:"connectionId"`
	Database     string       `json:"database"`
	Path         string       `json:"filePath"`
	Format       string       `json:"sourceFormat"`
	Options      parseOptions `json:"parseOptions"`
	Limit        int          `json:"previewLimit"`
}

// importPreview is the first rows of a file. The values stay as the core has them, for it
// takes them back as they are.
type importPreview struct {
	Name        string              `json:"fileName"`
	Path        string              `json:"filePath"`
	Columns     []string            `json:"columns"`
	Rows        [][]json.RawMessage `json:"rows"`
	MoreRows    [][]json.RawMessage `json:"additionalInferenceRows"`
	Total       int                 `json:"totalRows"`
	Exact       bool                `json:"totalRowsExact"`
	Fingerprint string              `json:"sourceFingerprint"`
	Encoding    *string             `json:"effectiveEncoding"`
	Sheets      []string            `json:"sheets"`
	Types       []string            `json:"columnTypes"` // in a new table
}

// columnMapping is where a column of the file goes, and nowhere when that is empty.
type columnMapping struct {
	Source string  `json:"sourceColumn"`
	Target string  `json:"targetColumn"`
	Type   *string `json:"targetDataType,omitempty"`
}

type preparedSource struct {
	Fingerprint string              `json:"fingerprint"`
	Columns     []string            `json:"columns"`
	Rows        [][]json.RawMessage `json:"rows"`
	Total       int                 `json:"totalRows"`
	Exact       bool                `json:"totalRowsExact"`
	Encoding    *string             `json:"effectiveEncoding"`
}

func (p *importPreview) prepared() *preparedSource {
	return &preparedSource{p.Fingerprint, p.Columns, slices.Concat(p.Rows, p.MoreRows), p.Total, p.Exact, p.Encoding}
}

type importRequest struct {
	ID              string          `json:"importId"`
	ConnectionID    string          `json:"connectionId"`
	Database        string          `json:"database"`
	Schema          string          `json:"schema"`
	Table           string          `json:"table"`
	Path            string          `json:"filePath"`
	Format          string          `json:"sourceFormat"`
	Options         parseOptions    `json:"parseOptions"`
	Mappings        []columnMapping `json:"mappings"`
	Mode            string          `json:"mode"`
	Create          bool            `json:"createTable"`
	BatchSize       int             `json:"batchSize"`
	Conflict        string          `json:"conflictPolicy"`
	SkipDuplicates  bool            `json:"skipDuplicateRows"`
	ContinueOnError bool            `json:"continueOnError"`
	Prepared        *preparedSource `json:"preparedSource,omitempty"`

	// For the preview of the statements alone.
	ColumnTypes [][2]string `json:"targetColumnTypes,omitempty"`
	PrimaryKeys []string    `json:"primaryKeyColumns"`
	Sources     []string    `json:"sourceColumns,omitempty"`
}

type importFailure struct {
	Table string `json:"table"`
	Row   int    `json:"row"`
	Error string `json:"error"`
}

type importProgress struct {
	Phase     string          `json:"phase"`
	Rows      int             `json:"rowsImported"`
	Total     int             `json:"totalRows"`
	Exact     bool            `json:"totalRowsExact"`
	Read      int64           `json:"bytesRead"`
	Size      int64           `json:"totalBytes"`
	Failed    int             `json:"rowsFailed"`
	Failures  []importFailure `json:"failures"`
	Truncated bool            `json:"failuresTruncated"`
}

// share is how much of the file is done, from 0 to 0.99 (tableImportProgressPercent).
func (p importProgress) share() float32 {
	part := func(done, all int64, from, room float32) float32 {
		if all <= 0 {
			return from
		}
		return from + float32(done)/float32(all)*room
	}
	rows, counted := int64(p.Total), p.Exact && p.Total > 0
	var share float32
	switch {
	case p.Phase == "detectingEncoding":
		share = part(p.Read, p.Size, 0, 0.1)
	case p.Phase == "writing" || p.Phase == "finalizing":
		if counted {
			share = part(int64(p.Rows), rows, 0.1, 0.89)
		} else if p.Size > 0 {
			share = part(p.Read, p.Size, 0.1, 0.89)
		}
	case counted:
		share = part(int64(p.Rows), rows, 0, 1)
	default:
		share = part(p.Read, p.Size, 0, 1)
	}
	return min(max(share, 0), 0.99)
}

var nameSeparators = regexp.MustCompile(`[\s_-]+`)

// plainColumn is a name of a column without what often differs between a file and a table.
func plainColumn(name string) string {
	return strings.TrimSpace(nameSeparators.ReplaceAllString(strings.ToLower(strings.TrimSpace(name)), " "))
}

// byPosition maps the columns of a file to those of a table in their order.
func byPosition(sources, targets []string) []string {
	mapped := make([]string, len(sources))
	copy(mapped, targets)
	return mapped
}

// byColumnName maps the columns of a file to those of a table that are called alike.
func byColumnName(sources, targets []string) []string {
	mapped := make([]string, len(sources))
	for i, source := range sources {
		if slices.Contains(targets, source) {
			mapped[i] = source
			continue
		}
		for _, target := range targets {
			if plainColumn(target) == plainColumn(source) {
				mapped[i] = target
			}
		}
	}
	return mapped
}

// autoMap maps by name, or by position when no name fits or the file has none.
func autoMap(sources, targets []string, headerless bool) []string {
	if !headerless {
		if mapped := byColumnName(sources, targets); slices.ContainsFunc(mapped, func(target string) bool { return target != "" }) {
			return mapped
		}
	}
	return byPosition(sources, targets)
}

// mappingError is what is wrong with a mapping, in the words of the web client, or "".
func mappingError(mappings []columnMapping) string {
	if len(mappings) == 0 {
		return tr("No columns mapped for import")
	}
	var errors, twice []string
	seen := map[string]bool{}
	for _, mapping := range mappings {
		key := strings.ToLower(strings.TrimSpace(mapping.Target))
		if seen[key] && !slices.Contains(twice, mapping.Target) {
			twice = append(twice, mapping.Target)
		}
		seen[key] = true
		if mapping.Type != nil && strings.TrimSpace(*mapping.Type) == "" {
			errors = append(errors, trf("Target data type cannot be empty: %s", mapping.Target))
		}
	}
	if len(twice) > 0 {
		errors = append(errors, trf("Target column mapped more than once: %s", strings.Join(twice, ", ")))
	}
	return strings.Join(errors, "; ")
}

// neededColumns are the columns of a table that need a value and get none.
func neededColumns(columns []treeColumn, mappings []columnMapping) []string {
	var needed []string
	for _, column := range columns {
		mapped := slices.ContainsFunc(mappings, func(mapping columnMapping) bool { return strings.EqualFold(mapping.Target, column.Name) })
		if !mapped && !column.Nullable && column.Default == "" && !strings.Contains(strings.ToLower(column.Extra), "auto") {
			needed = append(needed, column.Name)
		}
	}
	return needed
}

// previewText is a value of a file as the preview shows it, and whether it is NULL.
func previewText(value json.RawMessage) (text string, null bool) {
	if string(value) == "null" || len(value) == 0 {
		return "NULL", true
	}
	if json.Unmarshal(value, &text) == nil {
		return text, false
	}
	var special struct {
		Hex        *string `json:"$dbxSqlImportHexLiteral"`
		Expression string  `json:"$dbxSqlImportExpression"`
	}
	if json.Unmarshal(value, &special) == nil {
		if special.Hex != nil {
			return "X'" + *special.Hex + "'", false
		}
		if special.Expression == "currentTimestamp" {
			return "CURRENT_TIMESTAMP", false
		}
	}
	return string(value), false
}

// importBatch is how many rows are written at a time unless the user says otherwise.
func importBatch(c *connection) int {
	switch c.DatabaseType {
	case "saphana", "mysql":
		return 10_000
	case "postgres":
		return 5_000
	}
	return 500
}
