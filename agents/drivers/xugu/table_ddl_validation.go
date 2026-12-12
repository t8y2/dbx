package main

import (
	"database/sql"
	"fmt"
	"strings"
)

type xuguColumnDDLMetadata struct {
	ordinal   sql.NullInt64
	hidden    sql.NullBool
	deleted   sql.NullBool
	serial    sql.NullBool
	timestamp sql.NullString
	collator  sql.NullString
	domainID  sql.NullInt64
	virtual   sql.NullBool
	scale     *int
	sqlType   string
}

type xuguIndexDDLMetadata struct {
	unique     sql.NullBool
	primary    sql.NullBool
	local      sql.NullBool
	rawKeys    string
	vocable    sql.NullString
	lexer      sql.NullString
	wordLength sql.NullInt64
	fieldCount sql.NullInt64
	valid      sql.NullInt64
}

type xuguTableDDLCatalog struct {
	columns       []columnInfo
	metadata      xuguTableMetadata
	identities    map[string]xuguIdentityInfo
	constraints   []xuguConstraintInfo
	partitions    []xuguPartitionInfo
	subpartitions []xuguPartitionInfo
	indexes       []indexInfo
}

type xuguForeignKeyTarget struct {
	Schema  string   `json:"schema"`
	Table   string   `json:"table"`
	Columns []string `json:"columns"`
}

func (catalog xuguTableDDLCatalog) foreignKeyTargets() []xuguForeignKeyTarget {
	targets := make([]xuguForeignKeyTarget, 0)
	for _, constraint := range catalog.constraints {
		if constraint.Type == "F" {
			_, columns := parseForeignKeyColumns(constraint.Definition)
			targets = append(targets, xuguForeignKeyTarget{
				Schema: constraint.ReferenceSchema, Table: constraint.ReferenceTable, Columns: columns,
			})
		}
	}
	return targets
}

func (catalog xuguTableDDLCatalog) render(schema, table string) string {
	ddl := renderXuguTableDDL(schema, table, catalog.columns, catalog.metadata, catalog.identities,
		catalog.constraints, catalog.partitions, catalog.subpartitions)
	return renderXuguTableIndexDDL(schema, table, ddl, catalog.indexes, uniqueKeyColumnSets(catalog.constraints))
}

// The browse renderer accepts partial metadata. A transfer must establish
// that each known item can be rendered before returning any SQL to Core.
func (catalog *xuguTableDDLCatalog) validate(schema, table string) error {
	qualified := schema + "." + table
	if !catalog.metadata.Kind.Valid || !catalog.metadata.FieldCount.Valid {
		return fmt.Errorf("incomplete table kind or column count for %s", qualified)
	}
	if catalog.metadata.Kind.Int64 != 0 {
		return fmt.Errorf("cannot copy table kind %d for %s", catalog.metadata.Kind.Int64, qualified)
	}
	if !catalog.metadata.Encrypted.Valid {
		return fmt.Errorf("cannot confirm encryption state for Xugu table %s", qualified)
	}
	if catalog.metadata.Encrypted.Bool {
		return fmt.Errorf("cannot copy encrypted Xugu table %s", qualified)
	}
	if catalog.metadata.SecurityPolicyID.Int64 != 0 || catalog.metadata.SecurityColumn.Int64 != 0 ||
		catalog.metadata.SecurityColumnOpt.Int64 != 0 {
		return fmt.Errorf("cannot copy Xugu table %s with row security or a security label column", qualified)
	}
	if catalog.metadata.TempType < 0 || catalog.metadata.TempType > 2 {
		return fmt.Errorf("cannot copy temporary table type %d for %s", catalog.metadata.TempType, qualified)
	}
	visibleColumns, err := catalog.validateColumns(qualified)
	if err != nil {
		return err
	}
	if !hasCompleteXuguTablePartitions(catalog.metadata, catalog.partitions, catalog.subpartitions) {
		return fmt.Errorf("incomplete partition metadata for table %s", qualified)
	}
	if catalog.metadata.PartitionType != 0 &&
		(len(catalog.partitions) == 0 || (catalog.metadata.PartitionCount > 0 && len(catalog.partitions) != catalog.metadata.PartitionCount)) {
		return fmt.Errorf("incomplete partition status inventory for table %s", qualified)
	}
	for _, partition := range catalog.partitions {
		if !partition.Online.Valid {
			return fmt.Errorf("unknown online state for partition %q on %s", partition.Name, qualified)
		}
		if !partition.Online.Bool {
			return fmt.Errorf("cannot copy offline partition %q on %s", partition.Name, qualified)
		}
	}
	if err := catalog.validateConstraints(schema, table, visibleColumns); err != nil {
		return err
	}
	return catalog.validateIndexes(qualified, visibleColumns)
}

func (catalog *xuguTableDDLCatalog) validateColumns(table string) (map[string]bool, error) {
	visible := make([]columnInfo, 0, len(catalog.columns))
	names := make(map[string]bool, len(catalog.columns))
	positions := make(map[int64]bool, len(catalog.columns))
	for _, column := range catalog.columns {
		attributes := column.ddl
		if attributes == nil || !attributes.ordinal.Valid || attributes.ordinal.Int64 < 0 || positions[attributes.ordinal.Int64] {
			return nil, fmt.Errorf("incomplete or duplicate column position for %s (column %q)", table, column.Name)
		}
		positions[attributes.ordinal.Int64] = true
		if attributes.hidden.Bool || attributes.deleted.Bool {
			continue
		}
		if strings.TrimSpace(column.Name) == "" || strings.TrimSpace(column.DataType) == "" || names[column.Name] {
			return nil, fmt.Errorf("incomplete or duplicate column metadata for %s (column %q)", table, column.Name)
		}
		names[column.Name] = true
		switch {
		case attributes.virtual.Bool:
			return nil, fmt.Errorf("cannot preserve virtual column %q on %s", column.Name, table)
		case attributes.domainID.Int64 != 0:
			return nil, fmt.Errorf("cannot preserve domain %d for column %q on %s", attributes.domainID.Int64, column.Name, table)
		case strings.TrimSpace(attributes.collator.String) != "":
			return nil, fmt.Errorf("cannot preserve collator %q for column %q on %s", attributes.collator.String, column.Name, table)
		}
		_, hasIdentity := catalog.identities[column.Name]
		if attributes.serial.Bool != hasIdentity {
			return nil, fmt.Errorf("incomplete identity metadata for column %q on %s", column.Name, table)
		}
		hasDefault := column.ColumnDefault != nil && strings.TrimSpace(*column.ColumnDefault) != ""
		if column.DefaultOnNull < 0 || column.DefaultOnNull > 2 || (column.DefaultOnNull != 0 && !hasDefault) {
			return nil, fmt.Errorf("incomplete default-on-null metadata for column %q on %s", column.Name, table)
		}
		if hasDefault && !completeXuguDDLExpression(*column.ColumnDefault) {
			return nil, fmt.Errorf("incomplete default expression for column %q on %s", column.Name, table)
		}
		if err := setXuguDDLColumnType(column); err != nil {
			return nil, fmt.Errorf("cannot preserve column %q on %s: %w", column.Name, table, err)
		}
		visible = append(visible, column)
	}
	for name := range catalog.identities {
		if !names[name] {
			return nil, fmt.Errorf("identity column %q on %s is missing from the visible column catalog", name, table)
		}
	}
	// Some catalogue versions count physical hidden/deleted slots in FIELD_NUM.
	// Keep those rows for coverage without turning them into live target columns.
	fieldCount := catalog.metadata.FieldCount.Int64
	if len(visible) == 0 || fieldCount < int64(len(visible)) || fieldCount > int64(len(catalog.columns)) {
		return nil, fmt.Errorf("incomplete column metadata for %s: FIELD_NUM=%d, %d visible of %d catalog rows",
			table, fieldCount, len(visible), len(catalog.columns))
	}
	catalog.columns = visible
	return names, nil
}

func setXuguDDLColumnType(column columnInfo) error {
	attributes := column.ddl
	dataType := strings.Join(strings.Fields(strings.ToUpper(column.DataType)), " ")
	typeName, _, _ := strings.Cut(dataType, "(")
	if strings.Contains(typeName, ".") {
		return fmt.Errorf("schema-qualified object type %q cannot be copied safely", column.DataType)
	}
	timestamp := strings.ToLower(strings.TrimSpace(attributes.timestamp.String))
	switch timestamp {
	case "", "n":
		if dataType == "TIMESTAMP" || dataType == "TIMESTAMP WITH TIME ZONE" {
			return fmt.Errorf("TIMESTAMP_T does not describe the timestamp behavior")
		}
	case "i", "u":
		switch dataType {
		case "DATETIME", "TIMESTAMP":
			dataType = "TIMESTAMP"
		case "DATETIME WITH TIME ZONE", "TIMESTAMP WITH TIME ZONE":
			dataType = "TIMESTAMP WITH TIME ZONE"
		default:
			return fmt.Errorf("unsupported TIMESTAMP_T %q with type %s", timestamp, dataType)
		}
		rendered := dataType
		if attributes.scale != nil && *attributes.scale >= 0 {
			if *attributes.scale > 6 {
				return fmt.Errorf("unsupported timestamp precision %d", *attributes.scale)
			}
			rendered = xuguSingleParameterTypeDDL(dataType, *attributes.scale)
		}
		if timestamp == "u" {
			rendered += " AUTO UPDATE"
		}
		attributes.sqlType = rendered
		return nil
	default:
		return fmt.Errorf("unknown TIMESTAMP_T %q", timestamp)
	}

	if attributes.scale != nil && *attributes.scale >= 0 && strings.HasPrefix(dataType, "INTERVAL ") {
		rendered, err := xuguIntervalColumnDDL(dataType, *attributes.scale)
		if err != nil {
			return err
		}
		attributes.sqlType = rendered
	}
	return nil
}

func xuguIntervalColumnDDL(dataType string, encoded int) (string, error) {
	maximumLeading := map[string]int{
		"YEAR": 9, "MONTH": 10, "DAY": 10, "HOUR": 9, "MINUTE": 9, "SECOND": 13,
		"YEAR TO MONTH": 9, "DAY TO HOUR": 8, "DAY TO MINUTE": 7, "DAY TO SECOND": 9,
		"HOUR TO MINUTE": 7, "HOUR TO SECOND": 10, "MINUTE TO SECOND": 9,
	}
	qualifier := strings.TrimPrefix(dataType, "INTERVAL ")
	maximum, known := maximumLeading[qualifier]
	leading, fractional := encoded/65536, encoded%65536
	if !known || leading > maximum || fractional > 6 || (fractional != 0 && !strings.HasSuffix(qualifier, "SECOND")) {
		return "", fmt.Errorf("unsupported interval precision %d for %s", encoded, dataType)
	}
	start, end, compound := strings.Cut(qualifier, " TO ")
	switch {
	case start == "SECOND":
		return fmt.Sprintf("INTERVAL SECOND(%d,%d)", leading, fractional), nil
	case end == "SECOND":
		return fmt.Sprintf("INTERVAL %s(%d) TO SECOND(%d)", start, leading, fractional), nil
	case compound:
		return fmt.Sprintf("INTERVAL %s(%d) TO %s", start, leading, end), nil
	default:
		return fmt.Sprintf("INTERVAL %s(%d)", start, leading), nil
	}
}

func (catalog *xuguTableDDLCatalog) validateConstraints(schema, table string, columns map[string]bool) error {
	seen := make(map[string]bool, len(catalog.constraints))
	replay := make([]xuguConstraintInfo, 0, len(catalog.constraints))
	for _, constraint := range catalog.constraints {
		if constraint.Type == "R" {
			continue // Reverse foreign keys describe another table's constraint.
		}
		if constraint.Type == "F" {
			if !completeXuguForeignKey(constraint, schema, table, columns) {
				return fmt.Errorf("incomplete foreign key metadata for %s.%s (constraint %q)", schema, table, constraint.Name)
			}
		} else if !completeXuguOrdinaryConstraint(constraint, columns) {
			return fmt.Errorf("incomplete or unsupported %q constraint metadata for %s.%s (constraint %q)",
				constraint.Type, schema, table, constraint.Name)
		}
		if seen[constraint.Name] {
			return fmt.Errorf("duplicate constraint %q on %s.%s", constraint.Name, schema, table)
		}
		seen[constraint.Name] = true
		if !constraint.EnableKnown {
			constraint.Enabled = true
		}
		if (constraint.ValidityKnown && !constraint.Valid) || (!constraint.Enabled && constraint.Type != "C") {
			return fmt.Errorf("cannot preserve constraint state for %q on %s.%s", constraint.Name, schema, table)
		}
		replay = append(replay, constraint)
	}
	catalog.constraints = replay
	return nil
}

func completeXuguOrdinaryConstraint(constraint xuguConstraintInfo, columns map[string]bool) bool {
	if constraint.Name == "" || constraint.Deferrable || constraint.InitiallyDeferred {
		return false
	}
	switch constraint.Type {
	case "P", "U":
		keys, ok := splitXuguDDLFragments(constraint.Definition)
		if !ok {
			return false
		}
		seen := make(map[string]bool, len(keys))
		for _, key := range keys {
			column, quoted := unquoteXuguIdentifier(key)
			if !quoted || !columns[column] || seen[column] {
				return false
			}
			seen[column] = true
		}
		return true
	case "C":
		return completeXuguDDLExpression(constraint.Definition)
	default:
		return false
	}
}

func completeXuguForeignKey(constraint xuguConstraintInfo, schema, table string, columns map[string]bool) bool {
	if constraint.Name == "" || strings.TrimSpace(constraint.ReferenceSchema) == "" || strings.TrimSpace(constraint.ReferenceTable) == "" ||
		!hasCompleteXuguForeignKeyColumns(constraint.Definition) || (constraint.InitiallyDeferred && !constraint.Deferrable) {
		return false
	}
	if !strings.EqualFold(constraint.MatchType, "U") && xuguMatchClause(constraint.MatchType) == "" {
		return false
	}
	if xuguReferentialAction(constraint.UpdateAction) == "" || xuguReferentialAction(constraint.DeleteAction) == "" {
		return false
	}
	local, referenced := parseForeignKeyColumns(constraint.Definition)
	for _, column := range local {
		if !columns[column] {
			return false
		}
	}
	if constraint.ReferenceSchema == schema && constraint.ReferenceTable == table {
		for _, column := range referenced {
			if !columns[column] {
				return false
			}
		}
	}
	return true
}

func (catalog *xuguTableDDLCatalog) validateIndexes(table string, columns map[string]bool) error {
	uniqueKeys := uniqueKeyColumnSets(catalog.constraints)
	hasPrimaryKey := false
	for _, constraint := range catalog.constraints {
		if constraint.Type == "P" {
			hasPrimaryKey = true
			break
		}
	}
	seen := make(map[string]bool, len(catalog.indexes))
	for position := range catalog.indexes {
		index := &catalog.indexes[position]
		if strings.TrimSpace(index.Name) == "" || seen[index.Name] {
			return fmt.Errorf("incomplete or duplicate index name %q on %s", index.Name, table)
		}
		seen[index.Name] = true
		attributes := index.ddl
		if attributes == nil || !attributes.unique.Valid || !attributes.primary.Valid || !attributes.local.Valid {
			return fmt.Errorf("incomplete uniqueness, primary-key status or locality for index %q on %s", index.Name, table)
		}
		if index.IsPrimary {
			if !hasPrimaryKey {
				return fmt.Errorf("missing primary key constraint for backing index %q on %s", index.Name, table)
			}
			continue // Reconstructed with the validated primary-key constraint.
		}
		rawKeys, complete := splitXuguDDLFragments(attributes.rawKeys)
		if !complete || !attributes.fieldCount.Valid || attributes.fieldCount.Int64 != int64(len(rawKeys)) {
			return fmt.Errorf("incomplete keys for index %q on %s", index.Name, table)
		}
		index.keys = index.keys[:0]
		for _, rawKey := range rawKeys {
			key, ok := parseXuguIndexKey(rawKey)
			if !ok || !completeXuguDDLExpression(rawKey) || (key.Column != "" && !columns[key.Column]) {
				return fmt.Errorf("incomplete key %q for index %q on %s", rawKey, index.Name, table)
			}
			index.keys = append(index.keys, key)
		}
		index.Columns = indexKeyDisplayNames(index.keys)
		if index.IndexType == nil || !supportedXuguDDLIndexType(*index.IndexType) {
			return fmt.Errorf("unsupported type for index %q on %s", index.Name, table)
		}
		if !attributes.valid.Valid || attributes.valid.Int64 != 1 {
			return fmt.Errorf("cannot preserve validity state for index %q on %s", index.Name, table)
		}
		switch {
		case index.Filter != nil && strings.TrimSpace(*index.Filter) != "":
			return fmt.Errorf("cannot preserve full-text FILTER for index %q on %s", index.Name, table)
		case strings.TrimSpace(attributes.vocable.String) != "":
			return fmt.Errorf("cannot preserve full-text VOCABLE for index %q on %s", index.Name, table)
		case strings.TrimSpace(attributes.lexer.String) != "":
			return fmt.Errorf("cannot preserve full-text LEXER for index %q on %s", index.Name, table)
		case attributes.wordLength.Int64 != 0:
			return fmt.Errorf("cannot preserve full-text WORD_LEN for index %q on %s", index.Name, table)
		}
		if !shouldSkipIndexForTableDDL(*index, uniqueKeys) && !hasCompleteXuguIndexPartitions(*index) {
			return fmt.Errorf("incomplete partition metadata for index %s on %s", index.Name, table)
		}
	}
	return nil
}

func supportedXuguDDLIndexType(indexType string) bool {
	switch indexType {
	case "BTREE", "RTREE", "BITMAP", "FULLTEXT":
		return true
	default:
		return false
	}
}

func completeXuguDDLExpression(value string) bool {
	fragments, ok := splitXuguDDLFragments(value)
	if !ok || len(fragments) != 1 {
		return false
	}
	expression := fragments[0]
	ending := strings.ToUpper(strings.TrimSuffix(expression, ")"))
	words := strings.Fields(ending)
	if len(words) > 0 {
		switch words[len(words)-1] {
		case "AND", "OR", "NOT", "IS":
			return false
		}
	}
	return strings.Trim(expression, "()[] \t\r\n") != "" &&
		!strings.ContainsRune("=<>!+-*/|&^%,", rune(expression[len(expression)-1]))
}

// The catalog stores expression fragments, not complete statements. Check
// their delimiters without assuming that quoted commas separate index keys.
func splitXuguDDLFragments(value string) ([]string, bool) {
	var fragments []string
	var endings []byte
	var quote byte
	start := 0
	for i := 0; i < len(value); i++ {
		character := value[i]
		if quote != 0 {
			if character == quote {
				if i+1 < len(value) && value[i+1] == quote {
					i++
				} else {
					quote = 0
				}
			}
			continue
		}
		switch character {
		case '\'', '"':
			quote = character
		case '(':
			endings = append(endings, ')')
		case '[':
			endings = append(endings, ']')
		case ')', ']':
			if len(endings) == 0 || endings[len(endings)-1] != character {
				return nil, false
			}
			previous := strings.TrimRight(value[start:i], " \t\r\n")
			if previous != "" && strings.ContainsRune("=<>!+-/|&^%,", rune(previous[len(previous)-1])) {
				return nil, false
			}
			endings = endings[:len(endings)-1]
		case ';', '?':
			return nil, false
		case '-', '/':
			if strings.HasPrefix(value[i:], "--") || strings.HasPrefix(value[i:], "/*") {
				return nil, false
			}
		case ',':
			if len(endings) == 0 {
				part := strings.TrimSpace(value[start:i])
				if part == "" {
					return nil, false
				}
				fragments = append(fragments, part)
				start = i + 1
			}
		}
	}
	last := strings.TrimSpace(value[start:])
	if quote != 0 || len(endings) != 0 || last == "" {
		return nil, false
	}
	return append(fragments, last), true
}
