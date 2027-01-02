package main

import (
	"slices"
	"strings"
)

// effectiveType is the type whose rules a connection follows, as
// effectiveDatabaseTypeForConnection of the web client has it for all but JDBC connections.
func effectiveType(databaseType, profile string) string {
	switch databaseType {
	case "gbase":
		return "mysql"
	case "gbase8s":
		return "informix"
	case "mysql":
		switch strings.ToLower(profile) {
		case "starrocks":
			return "starrocks"
		case "doris", "selectdb":
			return "doris"
		}
	}
	return databaseType
}

func (w *workspace) effectiveType(at target) string {
	if connection := w.connection(at.ConnectionID); connection != nil {
		return effectiveType(connection.DatabaseType, connection.DriverProfile)
	}
	return ""
}

// userAdminTypes are those the web client has a page of users and privileges for, of those
// built here.
var userAdminTypes = []string{"postgres", "mysql", "goldendb", "doris", "starrocks", "kingbase", "gaussdb", "highgo", "kwdb", "opengauss", "vastbase"}

// Oracle has a page of its own kind (supportsOracleSecurity of the web client).
func hasUserEntry(databaseType string) bool {
	return slices.Contains(userAdminTypes, databaseType) || hasLinks(databaseType)
}

// hasServerPages reports whether a server has a dashboard and a list of sessions.
func (w *workspace) hasServerPages(at target) bool {
	connection := w.connection(at.ConnectionID)
	if connection == nil {
		return false
	}
	// A GaussDB that was set up as openGauss is one.
	if connection.DatabaseType == "gaussdb" {
		return strings.EqualFold(connection.DriverProfile, "opengauss")
	}
	return slices.Contains([]string{"mysql", "postgres", "opengauss", "kingbase"}, w.effectiveType(at))
}

// hasActivityFilter reports whether the list of sessions can be narrowed to what runs SQL,
// which the web client offers for MySQL and PostgreSQL themselves only.
func hasActivityFilter(databaseType, profile string) bool {
	switch databaseType {
	case "postgres":
		return profile == "" || profile == "postgres" || profile == "polardb-postgres"
	case "mysql":
		return profile == "" || profile == "mysql"
	}
	return false
}
