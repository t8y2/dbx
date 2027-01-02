package main

import "strings"

// awaitsCondition reports whether the tab shows a super table of TDengine without a condition.
// dbx-core then reads no rows, since that would scan all its tables.
func (tab *queryTab) awaitsCondition() bool {
	if tab.table == nil || tab.databaseType() != "tdengine" || strings.TrimSpace(tab.table.where.text()) != "" {
		return false
	}
	switch strings.ToUpper(strings.TrimSpace(tab.table.object.TableType)) {
	case "STABLE", "SUPER TABLE", "SUPERTABLE":
		return true
	}
	return false
}
