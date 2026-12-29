package main

import (
	"errors"
	"strings"
)

// Kyuubi's Trino engine exposes catalogs as DBX databases. HiveServer2
// GetTables and GetColumns only receive a schema in the shared Hive driver.
// Qualify metadata directly so identical schemas in other catalogs cannot leak
// into the selected catalog or change the session's default namespace.
func (config connectionConfig) isKyuubiTrino() bool {
	return strings.EqualFold(config.DatabaseType, "kyuubi") &&
		strings.EqualFold(strings.TrimSpace(openSessionConfigurationValue(config.HiveConfiguration, kyuubiEngineTypeSetting)), "TRINO")
}

func (config connectionConfig) initialSchema() string {
	// gohive runs USE <database> while opening a session. In Trino a single
	// component means a schema in the default catalog, never a catalog.
	if config.isKyuubiTrino() {
		return ""
	}
	return config.Database
}

func trinoLiteral(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "''") + "'"
}

func (s *server) trinoNamespace(catalog, suffix string) string {
	if name := firstNonEmpty(catalog, s.config.Database); name != "" {
		return s.quoteIdentifier(name) + "." + suffix
	}
	return suffix
}

func (s *server) trinoTables(catalog, schema string, constraints metadataListConstraints) ([]tableInfo, error) {
	types := hiveTableTypes(constraints.ObjectTypes)
	if len(types) == 0 || strings.TrimSpace(schema) == "" {
		return []tableInfo{}, nil
	}
	statement := "SELECT table_name, table_type FROM " + s.trinoNamespace(catalog, "information_schema.tables") + " WHERE table_schema = " + trinoLiteral(schema) + " ORDER BY table_name"
	result, err := s.executeQuery(queryOptions{SQL: statement, MaxRows: metadataQueryLimit})
	if err != nil {
		return nil, err
	}
	tables := make([]tableInfo, 0, len(result.Rows))
	for _, row := range result.Rows {
		name := rowString(row, 0)
		kind := strings.ToUpper(strings.ReplaceAll(rowString(row, 1), "_", " "))
		if kind == "BASE TABLE" {
			kind = "TABLE"
		}
		if name != "" && containsString(types, kind) && metadataNameMatches(name, constraints.Filter) {
			tables = append(tables, tableInfo{Name: name, TableType: strings.ReplaceAll(kind, " ", "_")})
		}
	}
	tables = applyMetadataWindow(tables, constraints.Offset, constraints.Limit)
	if len(tables) == 0 {
		return tables, nil
	}
	// Table comments are optional. Avoid one query per object and keep the
	// listing usable when the system catalog is inaccessible.
	filter := trinoCommentFilter(firstNonEmpty(catalog, s.config.Database), schema)
	comments, err := s.executeQuery(queryOptions{SQL: "SELECT table_name, comment FROM system.metadata.table_comments WHERE " + filter, MaxRows: metadataQueryLimit})
	if err == nil {
		byName := make(map[string]*string, len(comments.Rows))
		for _, row := range comments.Rows {
			byName[rowString(row, 0)] = optionalString(rowString(row, 1))
		}
		for i := range tables {
			tables[i].Comment = byName[tables[i].Name]
		}
	}
	return tables, nil
}

func (s *server) trinoTableName(catalog, schema, table string) (string, error) {
	if strings.TrimSpace(schema) == "" {
		return "", errors.New("Trino schema is required for a catalog-qualified table")
	}
	return s.trinoNamespace(catalog, s.qualifiedName(schema, table)), nil
}

func (s *server) trinoColumns(catalog, schema, table string) ([]columnInfo, error) {
	if strings.TrimSpace(schema) == "" {
		return nil, errors.New("Trino schema is required for a catalog-qualified table")
	}
	// SHOW COLUMNS omits nullability and defaults. Keep those attributes when
	// switching away from unscoped HiveServer2 metadata.
	statement := "SELECT column_name, data_type, is_nullable, column_default, comment FROM " + s.trinoNamespace(catalog, "information_schema.columns") + " WHERE table_schema = " + trinoLiteral(schema) + " AND table_name = " + trinoLiteral(table) + " ORDER BY ordinal_position"
	result, err := s.executeQuery(queryOptions{SQL: statement, MaxRows: metadataQueryLimit})
	if err != nil {
		return nil, err
	}
	columns := make([]columnInfo, 0, len(result.Rows))
	for _, row := range result.Rows {
		if column := rowString(row, 0); column != "" {
			columns = append(columns, columnInfo{
				Name: column, DataType: rowString(row, 1),
				IsNullable:    metadataNullable(rowString(row, 2)),
				ColumnDefault: optionalString(rowString(row, 3)),
				Comment:       optionalString(rowString(row, 4)),
			})
		}
	}
	return columns, nil
}

func trinoCommentFilter(catalog, schema string) string {
	target := "current_catalog"
	if catalog != "" {
		target = trinoLiteral(catalog)
	}
	return "catalog_name = " + target + " AND schema_name = " + trinoLiteral(schema)
}

func (s *server) trinoTableComment(catalog, schema, table string) (*string, error) {
	statement := "SELECT comment FROM system.metadata.table_comments WHERE " + trinoCommentFilter(firstNonEmpty(catalog, s.config.Database), schema) + " AND table_name = " + trinoLiteral(table)
	result, err := s.executeQuery(queryOptions{SQL: statement, MaxRows: 1})
	if err != nil || len(result.Rows) == 0 {
		return nil, err
	}
	return optionalString(rowString(result.Rows[0], 0)), nil
}
