package main

import "slices"

// connectionKind is a type of database the connection dialog offers, with what the web
// client fills in for it. They are the entries of connectionProfiles.ts that are used with
// SQL, in the order the web client offers them.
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
	graphs      kindCategory = "Graph/Vector"
	timeSeries  kindCategory = "Time series"
	registries  kindCategory = "Registry/Config"
	queues      kindCategory = "Message queues"
)

var kindCategories = []kindCategory{relational, analytics, chinese, lightweight, documents, graphs, timeSeries, registries, queues, pluginKinds}

const (
	mysqlURL    = "mysql://user:password@host:port/database"
	postgresURL = "postgresql://user:password@host:port/database"
	jdbcExample = "jdbc:mysql://host:3306/database"
)

var connectionKinds = []connectionKind{
	{"mysql", "MySQL", "mysql", relational, 3306, "root", "", mysqlURL},
	{"postgres", "PostgreSQL", "postgres", relational, 5432, "postgres", "postgres", postgresURL},
	{"sqlserver", "SQL Server", "sqlserver", relational, 1433, "sa", "master", "mssql://user:password@host:port/database"},
	{"oracle", "Oracle", "oracle", relational, 1521, "system", "ORCL", "oracle://user:password@host:port/service_name"},
	{"mariadb", "MariaDB", "mysql", relational, 3306, "root", "", mysqlURL},
	{"firebird", "Firebird", "firebird", relational, 3050, "SYSDBA", "", postgresURL},
	{"cockroachdb", "CockroachDB", "postgres", relational, 26257, "root", "defaultdb", postgresURL},
	{"db2", "DB2", "db2", relational, 50000, "db2inst1", "", postgresURL},
	{"informix", "Informix", "informix", relational, 9088, "informix", "", postgresURL},
	{"jdbcx", "JDBCX", "jdbc", relational, 0, "", "", jdbcExample},
	{"spanner", "Cloud Spanner", "spanner", relational, 443, "", "", "spanner:///projects/{project}/instances/{instance}/databases/{database}"},
	{"iris", "IRIS", "iris", relational, 1972, "_SYSTEM", "", "iris://user:password@host:port/namespace"},
	{"cache", "InterSystems Caché", "iris", relational, 1972, "_SYSTEM", "", "cache://user:password@host:port/namespace"},
	{"custom_mysql", "Custom (MySQL)", "mysql", relational, 3306, "root", "", mysqlURL},
	{"dolt", "Dolt", "mysql", relational, 3306, "root", "", mysqlURL},
	{"custom_postgres", "Custom (PostgreSQL)", "postgres", relational, 5432, "postgres", "postgres", postgresURL},

	{"cloudberry", "Apache Cloudberry", "postgres", analytics, 5432, "postgres", "postgres", postgresURL},
	{"clickhouse", "ClickHouse", "clickhouse", analytics, 8123, "default", "", "clickhouse://user:password@host:port/database"},
	{"databend", "Databend", "databend", analytics, 8000, "databend", "default", "databend://user:password@host:443/default?warehouse=default"},
	{"databricks", "Databricks SQL", "databricks", analytics, 443, "token", "", postgresURL},
	{"saphana", "SAP HANA", "saphana", analytics, 30015, "SYSTEM", "", postgresURL},
	{"teradata", "Teradata", "teradata", analytics, 1025, "", "", postgresURL},
	{"vertica", "Vertica", "vertica", analytics, 5433, "dbadmin", "", postgresURL},
	{"exasol", "Exasol", "exasol", analytics, 8563, "sys", "", postgresURL},
	{"doris", "Doris", "mysql", analytics, 9030, "root", "", mysqlURL},
	{"selectdb", "SelectDB", "mysql", analytics, 9030, "root", "", mysqlURL},
	{"starrocks", "StarRocks", "mysql", analytics, 9030, "root", "", mysqlURL},
	{"redshift", "Redshift", "redshift", analytics, 5439, "awsuser", "dev", postgresURL},
	{"snowflake", "Snowflake", "snowflake", analytics, 443, "", "", postgresURL},
	{"trino", "Trino", "trino", analytics, 8080, "", "", postgresURL},
	{"prestosql", "PrestoSQL", "prestosql", analytics, 8080, "", "", postgresURL},
	{"hive", "Hive", "hive", analytics, 10000, "", "", postgresURL},
	{"kyuubi", "Apache Kyuubi", "kyuubi", analytics, 10009, "", "", postgresURL},
	{"impala", "Apache Impala", "impala", analytics, 21050, "", "", postgresURL},
	{"spark", "Apache Spark", "spark", analytics, 10015, "", "", postgresURL},
	{"dremio", "Dremio", "jdbc", analytics, 31010, "", "", jdbcExample},
	{"bigquery", "BigQuery", "bigquery", analytics, 443, "", "", "bigquery://https://www.googleapis.com/bigquery/v2:443/project-id"},
	{"kylin", "Kylin", "kylin", analytics, 7070, "ADMIN", "", postgresURL},
	{"ignite", "Apache Ignite", "ignite", analytics, 10800, "", "", postgresURL},
	{"ignite3", "Apache Ignite 3", "ignite3", analytics, 10800, "", "", postgresURL},
	{"salesforce", "Salesforce", "salesforce", analytics, 443, "", "", "https://acme.my.salesforce.com"},
	{"phoenix", "Apache Phoenix", "jdbc", analytics, 0, "", "", jdbcExample},

	{"opentenbase", "OpenTenBase", "postgres", chinese, 11000, "opentenbase", "postgres", postgresURL},
	{"tidb", "TiDB", "mysql", chinese, 4000, "root", "", mysqlURL},
	{"oceanbase", "OceanBase", "mysql", chinese, 2883, "root", "", mysqlURL},
	{"oceanbase-oracle", "OceanBase Oracle Mode", "oceanbase-oracle", chinese, 2883, "SYS", "", postgresURL},
	{"goldendb", "金篆 GoldenDB", "goldendb", chinese, 3306, "root", "", postgresURL},
	{"tdsql", "TDSQL", "mysql", chinese, 3306, "root", "", mysqlURL},
	{"polardb", "PolarDB", "mysql", chinese, 3306, "root", "", mysqlURL},
	{"polardb-postgres", "PolarDB (PostgreSQL)", "postgres", chinese, 5432, "postgres", "postgres", postgresURL},
	{"greatsql", "GreatSQL", "mysql", chinese, 3306, "root", "", mysqlURL},
	{"gbase", "南大通用 GBase", "gbase", chinese, 5258, "gbasedbt", "", postgresURL},
	{"gbase8s", "南大通用 GBase 8s", "gbase8s", chinese, 9088, "gbasedbt", "", postgresURL},
	{"gbase8c", "南大通用 GBase 8c", "gbase8c", chinese, 5432, "gbase", "", postgresURL},
	{"opengauss", "openGauss", "opengauss", chinese, 5432, "gaussdb", "", postgresURL},
	{"gaussdb", "GaussDB", "gaussdb", chinese, 5432, "gaussdb", "postgres", postgresURL},
	{"kwdb", "KWDB", "kwdb", chinese, 26257, "root", "defaultdb", postgresURL},
	{"kingbase", "金仓KingbaseES", "kingbase", chinese, 54321, "system", "", "kingbase8://user:password@host:54321/database"},
	{"highgo", "瀚高 HighGo", "highgo", chinese, 5866, "highgo", "highgo", postgresURL},
	{"uxdb", "优炫 UXDB", "uxdb", chinese, 52025, "uxdb", "uxdb", postgresURL},
	{"yashandb", "崖山 YashanDB", "yashandb", chinese, 1688, "sys", "yasdb", postgresURL},
	{"vastbase", "海量 Vastbase", "vastbase", chinese, 5432, "vastbase", "postgres", postgresURL},
	{"dm", "达梦 Dameng", "dameng", chinese, 5236, "SYSDBA", "", "dm://user:password@host:port"},
	{"transwarp-inceptor", "星环Inceptor", "transwarp", chinese, 10000, "", "", "jdbc:inceptor2://host:10000/default"},
	{"argo", "ArgoDB", "argo", chinese, 10000, "", "", postgresURL},
	{"sundb", "科蓝 SUNDB", "sundb", chinese, 22000, "root", "", postgresURL},
	{"oscar", "神通 OSCAR", "oscar", chinese, 2003, "SYSDBA", "", "oscar://user:password@host:2003/database"},
	{"xugu", "虚谷 XuguDB", "xugu", chinese, 5138, "", "", "xugu://user:password@host:5138/database"},

	{"sqlite", "SQLite", "sqlite", lightweight, 0, "", "", "sqlite:///absolute/path/to/database.db"},
	{"rqlite", "RQLite", "rqlite", lightweight, 4001, "", "", "http://user:password@host:4001"},
	{"turso", "Turso", "turso", lightweight, 443, "", "", "https://[your-db]-[org].turso.io"},
	{"cloudflare-d1", "Cloudflare D1", "cloudflare-d1", lightweight, 443, "", "", ""},
	{"duckdb", "DuckDB", "duckdb", lightweight, 0, "", "", "duckdb:///absolute/path/to/database.duckdb"},
	{"access", "Microsoft Access", "access", lightweight, 0, "", "", "jdbc:ucanaccess:///absolute/path/to/database.accdb"},
	{"h2", "H2", "h2", lightweight, 9092, "sa", "", "jdbc:h2:tcp://host:9092/database"},

	{"consul", "Consul", "consul", registries, 8500, "", "", ""},
	{"etcd", "etcd", "etcd", registries, 2379, "", "", "http://user:password@host:2379"},
	{"zookeeper", "ZooKeeper", "zookeeper", registries, 2181, "", "", "zookeeper://zk-1:2181,zk-2:2181/app"},
	{"redis", "Redis", "redis", documents, 6379, "", "", "redis://:password@host:port/0"},
	{"valkey", "Valkey", "redis", documents, 6379, "", "", "redis://:password@host:port/0"},
	{"mongodb", "MongoDB", "mongodb", documents, 27017, "", "", "mongodb://user:password@host:port/database"},
	{"elasticsearch", "Elasticsearch", "elasticsearch", documents, 9200, "", "", "http://user:password@host:port"},
	{"easysearch", "Easysearch", "easysearch", documents, 9200, "", "", "http://user:password@host:port"},
	{"dynamodb", "Amazon DynamoDB", "dynamodb", documents, 443, "", "", "https://" + dynamoHost},
	{"couchdb", "Apache CouchDB", "couchdb", documents, 5984, "", "", "http://user:password@host:5984"},
	{"meilisearch", "Meilisearch", "meilisearch", documents, 7700, "", "", "http://host:7700/path"},
	{"hbase", "Apache HBase", "hbase", documents, 8080, "", "", postgresURL},
	{"solr", "Apache Solr", "solr", documents, 8983, "", "", "http://user:password@host:8983"},
	{"manticoresearch", "Manticore Search", "manticoresearch", documents, 9306, "root", "", mysqlURL},
	{"cassandra", "Cassandra", "cassandra", documents, 9042, "cassandra", "", postgresURL},

	{"qdrant", "Qdrant", "qdrant", graphs, 6333, "", "", "http://user:password@host:port"},
	{"milvus", "Milvus", "milvus", graphs, 19530, "root", "", "http://user:password@host:port"},
	{"weaviate", "Weaviate", "weaviate", graphs, 8080, "", "", "http://user:password@host:port"},
	{"chromadb", "ChromaDB", "chromadb", graphs, 8000, "", "", "http://user:password@host:port"},

	{"influxdb", "InfluxDB", "influxdb", timeSeries, influxPort, "", "", "influxdb://user:password@host:port"},
	{"influxdb3", "InfluxDB", "influxdb3", timeSeries, influxPort3, "", "", "influxdb3://token@host:8181"}, // a version of it
	{"victoriametrics", "VictoriaMetrics", "victoriametrics", timeSeries, 8428, "", "metrics", "http://user:password@host:port/prometheus"},
	{"questdb", "QuestDB", "questdb", timeSeries, 8812, "questdb", "", postgresURL},
	{"tdengine", "TDengine", "tdengine", timeSeries, 6041, "root", "", "tdengine://user:password@host:6041/database"},
	{"cnosdb", "CnosDB", "cnosdb", timeSeries, 8902, "root", "", postgresURL},
	{"iotdb", "Apache IoTDB", "iotdb", timeSeries, 6667, "root", "", "iotdb://user:password@host:6667/root.test"},

	{"nebula", "NebulaGraph", "nebula", graphs, 9669, "root", "", "nebula://root:password@graphd:9669/space"},
	{"neo4j", "Neo4j", "neo4j", graphs, 7687, "neo4j", "", postgresURL},

	{"nacos", "Nacos", "nacos", registries, 8848, "", "", ""},
	{"pulsar", "Apache Pulsar", "mq", queues, 8080, "", "", ""},
	{"kafka", "Apache Kafka", "mq", queues, 9092, "", "", ""},
	{"rocketmq", "Apache RocketMQ", "mq", queues, 9876, "", "", ""},
	{"rabbitmq", "RabbitMQ", "mq", queues, 5672, "", "", ""},
	{"mqtt", "MQTT", "mqtt", queues, 1883, "", "", ""},

	// The web client has a form for it, which only the connections there are get.
	{"jdbc", "JDBC", "jdbc", "", 0, "", "", jdbcExample},
}

// kindOf is the kind of a stored connection, or nil when this client has no form for it.
// The profile can also name one of the drivers of a type, so that it does not have to be known.
func kindOf(databaseType, profile string) *connectionKind {
	for _, same := range []func(k connectionKind) bool{
		func(k connectionKind) bool { return k.profile == profile && k.databaseType == databaseType },
		func(k connectionKind) bool { return k.profile == databaseType && k.databaseType == databaseType },
		func(k connectionKind) bool { return k.databaseType == databaseType },
	} {
		if i := slices.IndexFunc(connectionKinds, same); i >= 0 {
			return &connectionKinds[i]
		}
	}
	return nil
}

// kindModes are the kinds that share an entry of the list, which the form tells apart.
var kindModes = []struct {
	label string
	modes options // the first is the entry
}{
	{"Connection Mode", options{{"polardb", "MySQL"}, {"polardb-postgres", "PostgreSQL"}}},
	{"Connection Mode", options{{"oceanbase", "MySQL Mode"}, {"oceanbase-oracle", "Oracle Mode"}}},
	{"Version", options{{"gbase", "GBase 8a"}, {"gbase8s", "GBase 8s"}, {"gbase8c", "GBase 8c"}}},
	{"Ignite version", options{{"ignite", "Ignite 2.x"}, {"ignite3", "Ignite 3.x"}}},
	{"Version", options{{"influxdb", "InfluxDB 1.x"}, {"influxdb3", "InfluxDB 3.x"}}}, // with one in between
}

// entry is the kind that stands for this one in the list.
func (k *connectionKind) entry() *connectionKind {
	for _, shared := range kindModes {
		if slices.ContainsFunc(shared.modes, func(mode struct{ value, name string }) bool { return mode.value == k.profile }) {
			return kindByProfile(shared.modes[0].value)
		}
	}
	return k
}

func (k *connectionKind) is(profiles ...string) bool { return slices.Contains(profiles, k.profile) }

func (k *connectionKind) isType(types ...string) bool { return slices.Contains(types, k.databaseType) }

func (k *connectionKind) isFile() bool { return k.isType("sqlite", "duckdb", "access") }

// customName reports whether the user names the driver.
func (k *connectionKind) customName() bool { return k.is("custom_mysql", "custom_postgres") }

// driverLabel is what is stored as the name of the driver when the user gives none.
func (k *connectionKind) driverLabel() string {
	if k.customName() {
		return "Custom"
	}
	if name, ok := productNames[k.profile]; ok {
		return name
	}
	return k.label
}

// productNames are the names of what the list calls something shorter.
var productNames = map[string]string{
	"db2": "IBM DB2", "hive": "Apache Hive", "argo": "ArgoDB (Transwarp)", "kylin": "Apache Kylin", "gbase": "南大通用 GBase 8a",
}

// storedProfile is what is stored as the profile of a new connection.
func (k *connectionKind) storedProfile() string {
	if k.is("gbase") {
		return "gbase8a"
	}
	if k.isPlugin() {
		return pluginDatabase
	}
	switch k.databaseType {
	case "influxdb3":
		return "influxdb"
	case "nebula":
		return "nebula-v3" // the version its driver speaks to
	}
	return k.profile
}

// usualParameters are those a new connection starts with.
func (k *connectionKind) usualParameters() string {
	switch k.profile {
	case "kyuubi":
		return "auth=NONE"
	case "argo", "impala":
		return "auth=noSasl"
	case "iotdb":
		return "sql_dialect=table"
	}
	return ""
}

// The settings a type has. They follow the conditions of ConnectionDialog.vue.

func (k *connectionKind) hasMySQLTLS() bool {
	return k.isType("mysql") && !k.is("selectdb", "oceanbase")
}

func (k *connectionKind) hasPostgresTLS() bool {
	return k.isType("postgres", "redshift", "kwdb", "opengauss")
}

func (k *connectionKind) hasPlainTLS() bool {
	return k.isType("clickhouse", "questdb", "redis", "gaussdb", "dameng", "cassandra", "tdengine", "etcd", "zookeeper", "elasticsearch", "easysearch", "solr", "influxdb", "influxdb3", "victoriametrics", "nebula", "consul", "meilisearch", "hbase") || k.hasVectors()
}

// hasVectors reports whether it is a database that searches vectors.
func (k *connectionKind) hasVectors() bool { return vectorProducts[k.databaseType] != "" }

func (k *connectionKind) hasTLS() bool {
	return k.hasMySQLTLS() || k.hasPostgresTLS() || k.hasPlainTLS()
}

// hasClearPassword reports whether the password can be sent as it is typed.
func (k *connectionKind) hasClearPassword() bool {
	return k.isType("mysql") && !k.is("doris", "selectdb", "oceanbase")
}

func (k *connectionKind) hasParameters() bool {
	return !k.isType("sqlite", "manticoresearch", "turso", "mongodb", "redis", "mq", "mqtt", "nacos", "etcd", "zookeeper", "influxdb", "influxdb3", "victoriametrics", "nebula", "cloudflare-d1", "salesforce", "consul", "hbase")
}

// hasDatabase reports whether the form asks for a database.
func (k *connectionKind) hasDatabase() bool {
	return !k.isFile() && !k.isType("turso", "jdbc", "spanner", "mq", "mqtt", "nacos", "etcd", "zookeeper", "solr", "consul", "meilisearch", "hbase")
}

// singleDatabase reports whether a connection is to one database.
func (k *connectionKind) singleDatabase() bool {
	return k.isType("sqlite", "rqlite", "turso", "questdb", "oracle", "dameng", "firebird", "oceanbase-oracle", "access", "mq", "mqtt", "etcd", "zookeeper", "victoriametrics", "cloudflare-d1", "salesforce", "consul")
}

func (k *connectionKind) hasSchemas() bool {
	return !k.hasVectors() && !k.isType("dynamodb", "couchdb", "mysql", "manticoresearch", "goldendb", "clickhouse", "sqlite", "rqlite", "turso", "firebird", "access", "kylin", "cassandra", "tdengine", "cnosdb", "redis", "mongodb", "mq", "mqtt", "etcd", "zookeeper", "elasticsearch", "easysearch", "nacos", "neo4j", "influxdb", "influxdb3", "victoriametrics", pluginDatabase, "nebula", "cloudflare-d1", "salesforce", "consul", "solr", "meilisearch", "hbase")
}

// hidesSystem reports whether what belongs to the server can be shown.
func (k *connectionKind) hidesSystem() bool {
	return k.hasSchemas() && !k.isType("questdb", "jdbc") || k.isType("mysql", "goldendb")
}

// startsWithSchemas reports whether the sidebar has the schemas of a connection in place
// of its databases.
func (k *connectionKind) startsWithSchemas() bool {
	return k.isType("oracle", "dameng", "oceanbase-oracle")
}

// isHive reports whether a kind logs in as Hive does.
func (k *connectionKind) isHive() bool {
	return k.isType("hive", "argo", "transwarp", "kyuubi", "impala")
}

// needsDatabase is what is said when a kind has no database to fall back on.
func (k *connectionKind) needsDatabase() string {
	switch k.databaseType {
	case "kingbase":
		return "KingbaseES requires an existing database before connecting or loading the database list."
	case "gbase8c":
		return "GBase 8c requires an existing database before connecting."
	case "xugu":
		return "XuguDB requires an existing database before connecting."
	}
	return ""
}

func (k *connectionKind) hasConnectionLimit() bool {
	return k.isType("mysql") && !k.is("doris", "selectdb", "starrocks")
}

func (k *connectionKind) hasIdleTimeout() bool {
	return k.isType("mysql", "manticoresearch", "mongodb")
}

func (k *connectionKind) choosesDatabases() bool {
	return !k.hasVectors() && !k.isType("dynamodb", "couchdb", "victoriametrics", "turso", "mq", "mqtt", "etcd", "zookeeper", "elasticsearch", "easysearch", "nacos", pluginDatabase, "cloudflare-d1", "salesforce", "consul", "solr", "meilisearch")
}

// hasLinks reports whether the tree has an entry for the database links of the server.
func hasLinks(databaseType string) bool {
	return databaseType == "oracle" || databaseType == "oceanbase-oracle"
}

// showsUsers reports whether the tree has an entry for the users of the server.
func (k *connectionKind) showsUsers() bool {
	return hasUserEntry(effectiveType(k.databaseType, k.profile))
}
