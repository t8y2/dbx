package main

import "slices"

// connectionKind is a type of database the connection dialog offers, with what the web
// client fills in for it. They are the entries of connectionProfiles.ts that dbx-core
// reaches with SQL and without a driver of its own to install.
type connectionKind struct {
	profile, label  string // the web client's name of it, stored as driver_profile
	databaseType    string
	category        kindCategory
	port            int
	user            string
	defaultDatabase string // what the server uses without one, when that is a name
	urlExample      string
}

type kindCategory string

const (
	relational  kindCategory = "Relational"
	analytics   kindCategory = "Analytics"
	chinese     kindCategory = "Chinese DBs"
	lightweight kindCategory = "Lightweight"
	documents   kindCategory = "Docs/Cache/Search"
	timeSeries  kindCategory = "Time series"
)

var kindCategories = []kindCategory{relational, analytics, chinese, lightweight, documents, timeSeries}

const (
	mysqlURL    = "mysql://user:password@host:port/database"
	postgresURL = "postgresql://user:password@host:port/database"
)

var connectionKinds = []connectionKind{
	{"mysql", "MySQL", "mysql", relational, 3306, "root", "", mysqlURL},
	{"postgres", "PostgreSQL", "postgres", relational, 5432, "postgres", "postgres", postgresURL},
	{"sqlserver", "SQL Server", "sqlserver", relational, 1433, "sa", "master", "mssql://user:password@host:port/database"},
	{"mariadb", "MariaDB", "mysql", relational, 3306, "root", "", mysqlURL},
	{"cockroachdb", "CockroachDB", "postgres", relational, 26257, "root", "defaultdb", postgresURL},
	{"custom_mysql", "Custom (MySQL)", "mysql", relational, 3306, "root", "", mysqlURL},
	{"dolt", "Dolt", "mysql", relational, 3306, "root", "", mysqlURL},
	{"custom_postgres", "Custom (PostgreSQL)", "postgres", relational, 5432, "postgres", "postgres", postgresURL},

	{"cloudberry", "Apache Cloudberry", "postgres", analytics, 5432, "postgres", "postgres", postgresURL},
	{"clickhouse", "ClickHouse", "clickhouse", analytics, 8123, "default", "", "clickhouse://user:password@host:port/database"},
	{"doris", "Doris", "mysql", analytics, 9030, "root", "", mysqlURL},
	{"selectdb", "SelectDB", "mysql", analytics, 9030, "root", "", mysqlURL},
	{"starrocks", "StarRocks", "mysql", analytics, 9030, "root", "", mysqlURL},
	{"redshift", "Redshift", "redshift", analytics, 5439, "awsuser", "dev", postgresURL},

	{"opentenbase", "OpenTenBase", "postgres", chinese, 11000, "opentenbase", "postgres", postgresURL},
	{"tidb", "TiDB", "mysql", chinese, 4000, "root", "", mysqlURL},
	{"oceanbase", "OceanBase", "mysql", chinese, 2883, "root", "", mysqlURL},
	{"tdsql", "TDSQL", "mysql", chinese, 3306, "root", "", mysqlURL},
	{"polardb", "PolarDB", "mysql", chinese, 3306, "root", "", mysqlURL},
	{"polardb-postgres", "PolarDB (PostgreSQL)", "postgres", chinese, 5432, "postgres", "postgres", postgresURL},
	{"greatsql", "GreatSQL", "mysql", chinese, 3306, "root", "", mysqlURL},
	{"opengauss", "openGauss", "opengauss", chinese, 5432, "gaussdb", "", postgresURL},
	{"kwdb", "KWDB", "kwdb", chinese, 26257, "root", "defaultdb", postgresURL},

	{"sqlite", "SQLite", "sqlite", lightweight, 0, "", "", "sqlite:///absolute/path/to/database.db"},
	{"rqlite", "RQLite", "rqlite", lightweight, 4001, "", "", "http://user:password@host:4001"},
	{"turso", "Turso", "turso", lightweight, 443, "", "", "https://[your-db]-[org].turso.io"},

	{"mongodb", "MongoDB", "mongodb", documents, 27017, "", "", "mongodb://user:password@host:port/database"},
	{"manticoresearch", "Manticore Search", "manticoresearch", documents, 9306, "root", "", mysqlURL},

	{"redis", "Redis", "redis", documents, 6379, "", "", "redis://:password@host:port/0"},

	{"questdb", "QuestDB", "questdb", timeSeries, 8812, "questdb", "", postgresURL},
}

// kindOf is the kind of a stored connection, or nil when this client has no form for it.
func kindOf(databaseType, profile string) *connectionKind {
	own := slices.IndexFunc(connectionKinds, func(k connectionKind) bool { return k.profile == profile && k.databaseType == databaseType })
	if own < 0 {
		own = slices.IndexFunc(connectionKinds, func(k connectionKind) bool { return k.profile == databaseType && k.databaseType == databaseType })
	}
	if own < 0 {
		return nil
	}
	return &connectionKinds[own]
}

func (k *connectionKind) is(profiles ...string) bool { return slices.Contains(profiles, k.profile) }

func (k *connectionKind) isType(types ...string) bool { return slices.Contains(types, k.databaseType) }

func (k *connectionKind) isFile() bool { return k.isType("sqlite") }

// customName reports whether the user names the driver.
func (k *connectionKind) customName() bool { return k.is("custom_mysql", "custom_postgres") }

// driverLabel is what is stored as the name of the driver when the user gives none.
func (k *connectionKind) driverLabel() string {
	if k.customName() {
		return "Custom"
	}
	return k.label
}

// The settings a type has. They follow the conditions of ConnectionDialog.vue.

func (k *connectionKind) hasMySQLTLS() bool {
	return k.isType("mysql") && !k.is("selectdb", "oceanbase")
}

func (k *connectionKind) hasPostgresTLS() bool {
	return k.isType("postgres", "redshift", "kwdb", "opengauss")
}

func (k *connectionKind) hasPlainTLS() bool { return k.isType("clickhouse", "questdb", "redis") }

func (k *connectionKind) hasTLS() bool {
	return k.hasMySQLTLS() || k.hasPostgresTLS() || k.hasPlainTLS()
}

// hasClearPassword reports whether the password can be sent as it is typed.
func (k *connectionKind) hasClearPassword() bool {
	return k.isType("mysql") && !k.is("doris", "selectdb", "oceanbase")
}

func (k *connectionKind) hasParameters() bool {
	return !k.isType("sqlite", "manticoresearch", "turso", "mongodb", "redis")
}

// hasDatabase reports whether the form asks for a database.
func (k *connectionKind) hasDatabase() bool { return !k.isFile() && !k.isType("turso") }

// singleDatabase reports whether a connection is to one database.
func (k *connectionKind) singleDatabase() bool {
	return k.isType("sqlite", "rqlite", "turso", "questdb")
}

func (k *connectionKind) hasSchemas() bool {
	return k.isType("postgres", "redshift", "kwdb", "opengauss", "questdb", "sqlserver")
}

func (k *connectionKind) hasConnectionLimit() bool {
	return k.isType("mysql") && !k.is("doris", "selectdb", "starrocks")
}

func (k *connectionKind) hasIdleTimeout() bool {
	return k.isType("mysql", "manticoresearch", "mongodb")
}

func (k *connectionKind) choosesDatabases() bool { return !k.isType("turso") }

// hasTunnels reports whether the server can be behind others. The core opens a SQLite
// file on another machine with a program of its own, which this client cannot install.
func (k *connectionKind) hasTunnels() bool { return !k.isFile() }
