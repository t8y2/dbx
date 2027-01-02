package main

import (
	_ "embed"
	"encoding/json"
	"strings"
)

// structureType is the type whose table rules a connection follows, as database_type of the
// core's tree.rs: Doris and StarRocks are saved as MySQL.
func (w *workspace) structureType(at target) string {
	c := w.connection(at.ConnectionID)
	if c == nil {
		return ""
	}
	switch profile := strings.ToLower(c.DriverProfile); {
	case c.DatabaseType == "gbase":
		return "mysql"
	case c.DatabaseType == "gbase8s":
		return "informix"
	case c.DatabaseType == "mysql" && profile == "starrocks":
		return "starrocks"
	case c.DatabaseType == "mysql" && (profile == "doris" || profile == "selectdb"):
		return "doris"
	}
	return c.DatabaseType
}

// structureRules is what the web client's table editor knows about the databases that have no
// entry of their own in limitsOf. crates/dbx-viva-ffi/js/build-structure.mjs writes it, and
// the core reads the same file.
//
//go:embed structure_rules.json
var structureRules []byte

func init() {
	var written struct {
		Databases map[string]struct {
			Label            string `json:"label"`
			Dialect          string `json:"dialect"`
			Columns          bool   `json:"columns"`
			Comments         bool   `json:"comments"`
			Moves            bool   `json:"moves"`
			EditsForeignKeys bool   `json:"editsForeignKeys"`
			Constraints      bool   `json:"constraints"`
			EditsIndexes     bool   `json:"editsIndexes"`
			IndexType        bool   `json:"indexType"`
			IndexExtras      bool   `json:"indexExtras"`
			Concurrent       bool   `json:"concurrent"`
			IndexFilter      bool   `json:"indexFilter"`
			Extended         bool   `json:"extended"`
			AlterType        bool   `json:"alterType"`
			Column           string `json:"column"`
		} `json:"databases"`
	}
	if err := json.Unmarshal(structureRules, &written); err != nil {
		panic(err) // the file is part of the program
	}
	informixPresets := append(defaultPresets[:4:4], [2]string{"CURRENT", "timestamp"}, [2]string{"TODAY", "date"})
	// The defaults the web client offers by the dialect of the statements.
	presets := map[string][][2]string{
		"mysql": timePresets, "sqlite": timePresets, "postgres": defaultPresets, "oracle": oraclePresets,
		"sqlserver": mssqlPresets, "h2": defaultPresets[:6], "clickhouse": clickhousePresets, "informix": informixPresets,
	}
	for databaseType, rules := range written.Databases {
		limits := &structureLimits{
			name: rules.Label, columns: rules.Columns, comments: rules.Comments, moves: rules.Moves,
			foreignKeys: rules.EditsForeignKeys, constraints: rules.Constraints, indexExtras: rules.IndexExtras,
			concurrent: rules.Concurrent, indexFilter: rules.IndexFilter, noExtended: !rules.Extended,
			noIndexing: !rules.EditsIndexes && !rules.EditsForeignKeys, fixedTypes: !rules.AlterType, column: rules.Column,
			presets: presets[rules.Dialect],
		}
		if limits.presets == nil {
			limits.presets = defaultPresets[:4]
		}
		// A new index has a type to show, which is not written where there is no choice.
		limits.indexTypes = []string{"BTREE"}
		if rules.IndexType {
			switch rules.Dialect {
			case "postgres":
				limits.indexTypes = indexTypes
			case "mysql":
				limits.indexTypes = mysqlIndexTypes
			case "sqlserver":
				limits.indexTypes = mssqlIndexTypes
			case "oracle":
				limits.indexTypes = oracleIndexTypes
			}
		}
		limitsOf[databaseType] = limits
	}
}
