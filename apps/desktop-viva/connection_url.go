package main

import (
	"errors"
	"net"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// connectionURL is what a pasted URL says about a connection.
type connectionURL struct {
	kind               *connectionKind
	name, host         string
	port               int
	username, password string
	database, params   string
	ssl                bool
	connectionString   string // for the driver, when the URL says more than the rest
	oracleType         string
	path               string // where others have the database
}

// urlSchemes are the kinds by the scheme of their URLs, from connectionUrl.ts.
var urlSchemes = map[string]string{
	"mysql": "mysql", "oceanbase": "oceanbase", "polardb": "polardb", "polardb-postgres": "polardb-postgres", "mariadb": "mariadb",
	"postgres": "postgres", "postgresql": "postgres", "cloudberry": "cloudberry", "opentenbase": "opentenbase", "redshift": "redshift",
	"clickhouse": "clickhouse", "sqlserver": "sqlserver", "mssql": "sqlserver", "kwdb": "kwdb", "opengauss": "opengauss",
	"questdb": "questdb", "rqlite": "rqlite", "databend": "databend", "oracle": "oracle", "db2": "db2", "dm": "dm", "dameng": "dm",
	"kingbase": "kingbase", "kingbase8": "kingbase", "gaussdb": "gaussdb", "gbase": "gbase", "yashandb": "yashandb", "tdengine": "tdengine",
	"taosws": "tdengine", "taoswss": "tdengine", "taos-ws": "tdengine", "taos-rs": "tdengine", "oscar": "oscar", "xugu": "xugu", "iotdb": "iotdb",
	"iris": "iris", "cache": "cache", "etcd": "etcd", "zookeeper": "zookeeper", "redis": "redis", "rediss": "redis", "elasticsearch": "elasticsearch", "easysearch": "easysearch",
	"influxdb": "influxdb", "influxdb3": "influxdb3", "victoriametrics": "victoriametrics", "dynamodb": "dynamodb", "couchdb": "couchdb",
	"solr": "solr", "meilisearch": "meilisearch", "nebula": "nebula", "salesforce": "salesforce",
	"qdrant": "qdrant", "milvus": "milvus", "weaviate": "weaviate", "chromadb": "chromadb",
}

func kindByProfile(profile string) *connectionKind {
	i := slices.IndexFunc(connectionKinds, func(k connectionKind) bool { return k.profile == profile })
	if i < 0 {
		return nil
	}
	return &connectionKinds[i]
}

// kindOfScheme is the kind a URL is for. Products that use the URLs of another keep the
// kind that is chosen.
func kindOfScheme(scheme string, chosen *connectionKind) *connectionKind {
	postgres := scheme == "postgres" || scheme == "postgresql"
	switch {
	case scheme == "http" || scheme == "https":
		if chosen.is("clickhouse", "rqlite", "elasticsearch", "easysearch", "salesforce") || chosen.hasVectors() || chosen.hasPath() || chosen.isType(otherStores...) {
			return chosen
		}
		return nil
	case scheme == "oceanbase" && chosen.is("oceanbase-oracle"):
		return chosen
	case scheme == "mysql" && chosen.isType("mysql") && !chosen.is("custom_mysql"):
		return chosen // what speaks its protocol keeps its own port and dialect
	case chosen.is("polardb", "polardb-postgres") && scheme == "mysql":
		return kindByProfile("polardb")
	case chosen.is("polardb", "polardb-postgres") && postgres:
		return kindByProfile("polardb-postgres")
	case chosen.is("cloudberry", "opentenbase") && postgres:
		return chosen
	}
	return kindByProfile(urlSchemes[scheme])
}

func parseConnectionURL(text string, chosen *connectionKind) (connectionURL, error) {
	text = strings.TrimSpace(text)
	if text == "" {
		return connectionURL{}, errors.New(tr("Connection URL is empty"))
	}
	jdbc := len(text) > 5 && strings.EqualFold(text[:5], "jdbc:")
	if parsed, ok, err := parseDriverURL(text, chosen); ok || err != nil {
		return parsed, err
	}
	if rest, ok := cutPrefix(text, "jdbc:oceanbase:oracle:"); ok {
		text, chosen = "jdbc:oceanbase:"+rest, kindByProfile("oceanbase-oracle")
	}
	if jdbc {
		text = text[5:]
		if strings.HasPrefix(strings.ToLower(text), "sqlserver://") {
			return parseSQLServerURL(text[len("sqlserver://"):])
		}
	}
	scheme, rest, ok := strings.Cut(text, "://")
	if !ok || scheme == "" {
		return connectionURL{}, errors.New(tr("Invalid connection URL"))
	}
	scheme = strings.ToLower(scheme)
	if mongo, ok := parseMongoURL(scheme + "://" + rest); ok {
		return mongo, nil
	}
	kind := kindOfScheme(scheme, chosen)
	if kind == nil {
		return connectionURL{}, errors.New(trf("Unsupported connection URL scheme: %s", scheme))
	}
	parsed := connectionURL{kind: kind, port: kind.port}
	// A connection URL has no fragment: a # is part of a password or of a parameter.
	if scheme == "http" || scheme == "https" {
		rest, _, _ = strings.Cut(rest, "#")
	}
	insecure := false
	if kind.isRedis() {
		rest, insecure = strings.CutSuffix(rest, "#insecure")
	}
	rest, parsed.params, _ = strings.Cut(rest, "?")
	rest, path, _ := strings.Cut(rest, "/")
	if at := strings.LastIndexByte(rest, '@'); at >= 0 {
		user, password, _ := strings.Cut(rest[:at], ":")
		parsed.username, parsed.password = unescapeURL(user), unescapeURL(password)
		rest = rest[at+1:]
	}
	if kind.isZooKeeper() {
		parsed.connectionString = rest // with what all of them share
		if path = strings.Trim(path, "/"); path != "" {
			parsed.connectionString += "/" + path
		}
		_, parsed.host, parsed.port = parseEndpoint(strings.Split(rest, ",")[0], kind.port)
		parsed.params, path = "", ""
	} else if kind.isType("opengauss") && strings.Contains(rest, ",") {
		parsed.host = rest // several servers, each with its port
	} else if err := parsed.address(rest); err != nil {
		return connectionURL{}, err
	}
	if kind.hasPath() {
		parsed.path, path = unescapeURL(path), ""
	}
	if region := dynamoHosts.FindStringSubmatch(strings.ToLower(parsed.host)); kind.isType(dynamoStore) && region != nil {
		path = region[1]
	}
	path, _, _ = strings.Cut(path, "/")
	parsed.database = unescapeURL(path)
	parsed.takeParameters(jdbc && kind.isType("mysql", "opengauss", "oceanbase-oracle"))
	if kind.isType("databend") {
		if err := parsed.takeDatabend(jdbc); err != nil {
			return connectionURL{}, err
		}
		if _, port, err := net.SplitHostPort(rest[strings.LastIndexByte(rest, '@')+1:]); err != nil || port == "" {
			parsed.port = map[bool]int{true: 443, false: map[bool]int{true: 8000, false: 80}[jdbc]}[parsed.ssl]
		}
		return parsed, nil
	}
	if jdbc && scheme == "oceanbase" && !strings.Contains(rest, ":") {
		parsed.port = 3306
	}
	if kind.isType("rqlite", meiliStore) && !strings.Contains(rest, ":") {
		parsed.port = map[string]int{"http": 80, "https": 443, kind.databaseType: kind.port}[scheme]
	}
	parsed.ssl = scheme == "https" || scheme == "taoswss" || parsed.asksForTLS() || kind.isType("mysql") && strings.HasSuffix(strings.ToLower(parsed.host), ".tidbcloud.com")
	if kind.isRedis() {
		parsed.takeRedisPath(scheme, insecure)
	}
	return parsed, nil
}

// address takes a host and its port apart.
func (u *connectionURL) address(text string) error {
	host, port := text, ""
	if strings.HasPrefix(text, "[") || strings.Count(text, ":") == 1 {
		if h, p, err := net.SplitHostPort(text); err == nil {
			host, port = h, p
		}
	}
	host = strings.Trim(host, "[]")
	if host == "" || strings.ContainsAny(host, " \\") {
		return errors.New(tr("Invalid connection URL"))
	}
	u.host = unescapeURL(host)
	if port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil {
			return errors.New(tr("Invalid connection URL"))
		}
		u.port = int(n)
	}
	return nil
}

// takeParameters takes the name of the connection out of the parameters, and the login
// where JDBC puts it there.
func (u *connectionURL) takeParameters(login bool) {
	list := parseParameters(u.params, queryParameters)
	list.entries = slices.DeleteFunc(list.entries, func(p parameter) bool {
		switch key := strings.ToLower(p.key); {
		case key == "name":
			u.name = firstText(u.name, strings.TrimSpace(p.value))
		case login && key == "user":
			u.username = strings.TrimSpace(p.value)
		case login && key == "password":
			u.password = strings.TrimSpace(p.value)
		default:
			return false
		}
		return true
	})
	if text, err := list.text(); err == nil {
		u.params = text
	}
}

func (u *connectionURL) asksForTLS() bool {
	config := connectionConfig{URLParams: u.params}
	switch {
	case u.kind.isType("dameng"):
		files, password, protocol := config.damengTLS()
		return files+password+protocol != ""
	case u.kind.isType("tdengine"):
		return config.boolParameter("useSSL", "ssl")
	case u.kind.isType("mysql"):
		return u.params != "" && !slices.Contains([]string{"disabled", "preferred"}, config.mysqlTLS())
	case u.kind.hasPostgresTLS():
		return slices.Contains([]string{"require", "verify-ca", "verify-full"}, config.postgresTLS())
	}
	return false
}

func parseSQLServerURL(text string) (connectionURL, error) {
	kind := kindByProfile("sqlserver")
	parsed := connectionURL{kind: kind, port: kind.port}
	server, properties, _ := strings.Cut(text, ";")
	if err := parsed.address(strings.TrimSuffix(server, "/")); err != nil {
		return connectionURL{}, err
	}
	list := parseParameters(properties, sqlServerParameters)
	list.entries = slices.DeleteFunc(list.entries, func(p parameter) bool {
		switch strings.ToLower(p.key) {
		case "databasename", "database":
			parsed.database = p.value
		case "user":
			parsed.username = p.value
		case "password":
			parsed.password = p.value
		default:
			return p.blank
		}
		return true
	})
	var err error
	parsed.params, err = list.text()
	return parsed, err
}

// unescapeURL takes the escapes out of a part of a URL that has only valid ones.
func unescapeURL(text string) string {
	if plain, err := url.PathUnescape(text); err == nil {
		return plain
	}
	return text
}

// apply fills a connection in from a URL. A URL without a login leaves the one there is
// when it is for the same kind.
func (u *connectionURL) apply(config *connectionConfig) {
	was := kindOf(config.DatabaseType, config.DriverProfile)
	same := was == u.kind
	if !same {
		config.become(u.kind)
	}
	config.ConnectionString = u.connectionString
	database := config.Database
	if u.kind.isType("oracle") {
		config.OracleType = u.oracleType
	}
	config.Host, config.Port, config.Database, config.URLParams, config.SSL = u.host, u.port, u.database, u.params, u.ssl
	// These put a login beside the address, so that one without it says so.
	if u.kind.isType("h2", "kingbase") && same {
		config.Username, config.Password = firstText(u.username, config.Username), firstText(u.password, config.Password)
	} else if !same || u.username != "" || u.password != "" {
		config.Username, config.Password = u.username, u.password
	}
	config.Name = firstText(u.name, config.Name)
	if u.kind.hasPath() {
		config.takePath(u.path)
		if u.database == "" {
			config.Database = database
		}
	}
}

// generatedURL is the URL other programs take for a connection. It has no password.
func generatedURL(c *connectionConfig, kind *connectionKind) string {
	if kind.isType("oracle") && c.ConnectionString == "" { // its users write the one of JDBC
		return c.jdbcURL(kind, false)
	}
	return connectionURLText(c, kind, false)
}

// connectionURLText is that URL, with the password too when secret is set.
func connectionURLText(c *connectionConfig, kind *connectionKind, secret bool) string {
	host := strings.TrimSpace(c.Host)
	if host == "" || kind.isFile() || kind.isType("turso", "salesforce", "cloudflare-d1", "bigquery", "spanner", "mq", "mqtt", hbaseStore) || c.isH2File() {
		return ""
	}
	if c.ConnectionString != "" && !kind.isMongo() {
		if secret {
			return c.ConnectionString
		}
		return redactString(c.ConnectionString)
	}
	scheme, tls := "", ""
	switch {
	case kind.is("cache"):
		scheme = "cache"
	case urlSchemeOf[kind.databaseType] != "":
		scheme = urlSchemeOf[kind.databaseType]
		switch kind.databaseType {
		case "gaussdb", "yashandb", "highgo", "uxdb", "vastbase", "sundb", "kingbase":
			tls = "sslmode=require"
		case "goldendb":
			tls = "ssl-mode=REQUIRED"
		case "cassandra":
			tls = "ssl=true"
		case "tdengine":
			if c.SSL {
				scheme, tls = "taoswss", "useSSL=true"
			}
		case "oracle":
			if strings.Contains(c.OracleType, "descriptor") || c.OracleType == "legacy_service_name" {
				return ""
			}
		}
	case kind.is("oceanbase", "mariadb"):
		scheme = kind.profile
	case kind.isType("mysql", "manticoresearch"):
		scheme, tls = "mysql", "ssl-mode=REQUIRED"
	case kind.isType("sqlserver"):
		scheme = "mssql"
	case kind.isType("clickhouse"):
		scheme, tls = "clickhouse", "secure=1"
	case kind.isType("rqlite"):
		scheme = "http"
	case speaksElastic(kind.databaseType) || kind.hasVectors() || kind.hasPath() || kind.isType(otherStores...):
		if scheme = "http"; c.SSL || kind.isType(dynamoStore) {
			scheme = "https"
		}
	case kind.isMongo():
		scheme, tls = "mongodb", "tls=true"
	case kind.isType("opengauss"):
		scheme = "jdbc:opengauss"
	case kind.isRedis():
		if scheme = "redis"; c.SSL {
			scheme = "rediss"
		}
	case kind.isType("postgres", "redshift", "questdb", "kwdb"):
		scheme, tls = "postgresql", "sslmode=require"
	case kind.hasKeys():
		return "" // the web client has none either
	default:
		return c.jdbcURL(kind, secret) // it has no other
	}
	params := strings.TrimLeft(strings.TrimSpace(c.URLParams), "?&")
	has := func(names ...string) bool {
		return slices.ContainsFunc(parseParameters(params, queryParameters).entries, func(p parameter) bool {
			return slices.Contains(names, strings.ToLower(p.key))
		})
	}
	if c.SSL && tls != "" && !has("sslmode", "ssl", "ssl-mode", "require_ssl", "usessl", "secure", "tls") {
		if params != "" {
			params += "&"
		}
		params += tls
	}
	var out strings.Builder
	out.WriteString(scheme + "://")
	keyed := kind.isType("elasticsearch") && c.elastic().Auth == apiKeyAuth // which is no login
	if user := strings.TrimSpace(c.Username); (user != "" || secret && c.Password != "") && scheme != "jdbc:opengauss" && !keyed {
		escaped, password := escapeCredential(user), escapeCredential(c.Password)
		if scheme == "oceanbase" { // the marks of a tenant stay readable
			plain := strings.NewReplacer("%21", "!", "%24", "$", "%28", "(", "%29", ")", "%2A", "*", "%2C", ",")
			escaped, password = strings.ReplaceAll(plain.Replace(escaped), "%40", "@"), plain.Replace(password)
		}
		if scheme == "oracle" { // it has no client that reads a URL, so that what can stay as it is does
			plain := strings.NewReplacer("%21", "!", "%24", "$", "%26", "&", "%27", "'", "%28", "(", "%29", ")", "%2A", "*", "%2B", "+", "%2C", ",", "%3B", ";", "%5E", "^")
			escaped, password = plain.Replace(escaped), plain.Replace(password)
		}
		if secret && c.Password != "" {
			escaped += ":" + password
		}
		out.WriteString(escaped + "@")
	}
	out.WriteString(c.address())
	database := strings.TrimSpace(c.Database)
	if database == "" && kind.isType("oracle") {
		database = "ORCL"
	}
	if kind.hasPath() {
		out.WriteString(c.httpPath())
	} else if database != "" {
		out.WriteString("/" + escapeURL(database))
	}
	if params != "" {
		if !secret {
			params = redactParameters(params)
		}
		out.WriteString("?" + params)
	}
	return out.String()
}

// urlSchemeOf are the schemes of the types whose URLs look like others.
var urlSchemeOf = map[string]string{
	"goldendb": "mysql", "yashandb": "postgresql", "highgo": "postgresql", "uxdb": "postgresql", "vastbase": "postgresql", "sundb": "postgresql",
	"gaussdb": "postgresql", "kingbase": "kingbase8", "oracle": "oracle", "dameng": "dm", "cassandra": "cassandra", "oscar": "oscar", "xugu": "xugu",
	"iotdb": "iotdb", "iris": "iris", "trino": "trino", "databend": "databend", "tdengine": "taosws", "neo4j": "bolt", "nebula": "nebula",
}

// address is the host and the port, as they are in a URL. Several hosts have their own ports.
func (c *connectionConfig) address() string {
	host := strings.TrimSpace(c.Host)
	if strings.Contains(host, ",") {
		return host
	}
	if strings.Contains(host, ":") && !strings.HasPrefix(host, "[") {
		host = "[" + host + "]"
	}
	if c.Port > 0 {
		host += ":" + strconv.Itoa(c.Port)
	}
	return host
}

func escapeCredential(text string) string {
	return strings.NewReplacer("!", "%21", "'", "%27", "(", "%28", ")", "%29", "*", "%2A", "%3D", "=").Replace(escapeURL(text))
}

// redactParameters leaves out the values of secrets.
func redactParameters(text string) string {
	list := parseParameters(text, queryParameters)
	for i := range list.entries {
		if p := &list.entries[i]; secretParameter.MatchString(p.key) && p.key != "sslkey" && p.key != "ssl-key" && p.value != "" {
			p.value = "***"
		}
	}
	redacted, err := list.text()
	if err != nil {
		return ""
	}
	return redacted
}

var (
	hiveURL     = regexp.MustCompile(`(?i)^jdbc:(hive2|inceptor2|transwarp2)://([^/?#;]+)(?:/([^?#]*))?(\?[^#]*)?(#.*)?$`)
	colonURL    = regexp.MustCompile(`(?i)^jdbc:(gbasedbt-sqli|informix-sqli|db2)://(?:([^@/?#]*)@)?(\[[^\]]+\]|[^:/?#]+)(?::(\d+))?/([^:?#]*)(?::([^#]*))?`)
	h2ServerURL = regexp.MustCompile(`(?i)^jdbc:h2:(tcp|ssl)://(\[[^\]]+\]|[^:/;]+)(?::(\d+))?/([^;]*)`)
	oracleURL   = regexp.MustCompile(`(?i)^jdbc:oracle:thin:@(.*)$`)
	oracleName  = regexp.MustCompile(`^(//)?([^:/?#]+)(?::(\d+))?/([^?]+)(?:\?(.*))?$`)
	oracleID    = regexp.MustCompile(`^([^:/?#]+)(?::(\d+))?:([^/?]+)(?:\?(.*))?$`)
	dremioURL   = regexp.MustCompile(`(?i)^jdbc:dremio:(direct|zk)=(\[[^\]]+\]|[^:;]+)(?::(\d+))?(?:;(.*))?$`)
	variantURL  = regexp.MustCompile(`(?i)^jdbc:mysql:([a-z][a-z0-9_-]*)://`)
)

func bare(host string) string { return strings.Trim(host, "[]") }

func portOr(text string, usual int) int {
	if n, err := strconv.ParseUint(text, 10, 16); err == nil && n > 0 {
		return int(n)
	}
	return usual
}

// parseDriverURL reads the URLs of JDBC drivers that do not look like others. ok is false
// for the rest.
func parseDriverURL(text string, chosen *connectionKind) (u connectionURL, ok bool, err error) {
	if variant := variantURL.FindStringSubmatch(text); variant != nil {
		return u, false, errors.New(trf("Unsupported MySQL JDBC URL variant: %s", variant[1]))
	}
	if _, balanced := cutPrefix(text, "jdbc:oceanbase:loadbalance://"); balanced || strings.HasPrefix(strings.ToLower(text), "jdbc:oceanbase:oracle:loadbalance://") {
		return u, false, errors.New(tr("Unsupported OceanBase JDBC URL variant: loadbalance"))
	}
	if m := hiveURL.FindStringSubmatch(text); m != nil {
		u.kind = kindByProfile("hive")
		if chosen.is("transwarp-inceptor") || !strings.EqualFold(m[1], "hive2") {
			u.kind = kindByProfile("transwarp-inceptor")
		}
		host, _, _ := strings.Cut(m[2], ",")
		if at := strings.LastIndexByte(host, '@'); at >= 0 {
			user, password, _ := strings.Cut(host[:at], ":")
			u.username, u.password, host = unescapeURL(user), unescapeURL(password), host[at+1:]
		}
		u.port = u.kind.port
		if err := u.address(strings.TrimSpace(host)); err != nil {
			return u, false, err
		}
		database, session, _ := strings.Cut(m[3], ";")
		u.database = unescapeURL(database)
		u.params = u.takeProperties(session, hiveParameters, nil, "ssl") + m[4] + m[5]
		u.connectionString = text
		return u, true, nil
	}
	if m := colonURL.FindStringSubmatch(text); m != nil {
		u.kind = kindByProfile(map[string]string{"gbasedbt-sqli": "gbase8s", "informix-sqli": "informix", "db2": "db2"}[strings.ToLower(m[1])])
		user, password, _ := strings.Cut(m[2], ":")
		u.username, u.password = unescapeURL(user), unescapeURL(password)
		u.host, u.port, u.database, u.params = bare(m[3]), portOr(m[4], u.kind.port), unescapeURL(m[5]), m[6]
		if u.kind.isType("db2") { // its driver does not take a login twice
			u.params = u.takeProperties(m[6], literalParameters, nil, "")
			u.ssl = strings.EqualFold(propertyOf(u.params, literalParameters, "sslconnection"), "true")
		}
		return u, true, nil
	}
	if _, isH2 := cutPrefix(text, "jdbc:h2:"); isH2 {
		u.kind, u.connectionString = kindByProfile("h2"), text
		_, rest, _ := strings.Cut(text, ";")
		var kept []string
		for _, setting := range h2Settings(rest) {
			name, value, _ := strings.Cut(setting, "=")
			switch strings.ToLower(strings.TrimSpace(name)) {
			case "user":
				u.username = strings.TrimSpace(value)
			case "password":
				u.password = strings.TrimSpace(value)
			case "":
			default:
				kept = append(kept, setting)
			}
		}
		u.params = strings.Join(kept, ";")
		if _, path, _, isFile := h2Path(text); isFile {
			u.host = path
			return u, true, nil
		}
		if m := h2ServerURL.FindStringSubmatch(text); m != nil {
			u.host, u.port, u.database, u.ssl = bare(m[2]), portOr(m[3], 9092), unescapeURL(m[4]), strings.EqualFold(m[1], "ssl")
			return u, true, nil
		}
		rest, _, _ = strings.Cut(text[len("jdbc:h2:"):], ";")
		u.port, u.database = 9092, unescapeURL(rest)
		return u, true, nil
	}
	if rest, isAccess := cutPrefix(text, "jdbc:ucanaccess://"); isAccess && rest != "" {
		path, _, _ := strings.Cut(rest, ";")
		if path = unescapeURL(path); !strings.HasPrefix(path, "/") && !(len(path) > 2 && path[1] == ':') {
			path = "/" + path
		}
		return connectionURL{kind: kindByProfile("access"), host: path, connectionString: text}, true, nil
	}
	if m := oracleURL.FindStringSubmatch(text); m != nil {
		return parseOracleURL(text, m[1])
	}
	if m := dremioURL.FindStringSubmatch(text); m != nil {
		u.kind, u.connectionString = kindByProfile("dremio"), text
		u.host, u.port = bare(m[2]), portOr(m[3], map[bool]int{true: 2181, false: 31010}[strings.EqualFold(m[1], "zk")])
		u.params = u.takeProperties(m[4], literalParameters, &u.database, "")
		return u, true, nil
	}
	if rest, isFlight := cutPrefix(text, "jdbc:arrow-flight-sql://"); isFlight {
		u.kind, u.connectionString, u.port = kindByProfile("dremio"), text, 32010
		address, params, _ := strings.Cut(rest, "?")
		address, _, _ = strings.Cut(address, "/")
		if at := strings.LastIndexByte(address, '@'); at >= 0 {
			user, password, _ := strings.Cut(address[:at], ":")
			u.username, u.password, address = unescapeURL(user), unescapeURL(password), address[at+1:]
		}
		if err := u.address(address); err != nil {
			return u, false, err
		}
		u.params, u.database = params, propertyOf(params, queryParameters, "schema")
		u.ssl = !strings.EqualFold(propertyOf(params, queryParameters, "useencryption"), "false")
		return u, true, nil
	}
	return u, false, nil
}

func propertyOf(text string, syntax parameterSyntax, name string) string {
	for _, p := range parseParameters(text, syntax).entries {
		if strings.EqualFold(strings.TrimSpace(p.key), name) {
			return strings.TrimSpace(p.value)
		}
	}
	return ""
}

// takeProperties takes the login out of the properties of a driver, and what it calls the
// database and TLS when it does.
func (u *connectionURL) takeProperties(text string, syntax parameterSyntax, schema *string, tls string) string {
	return editList(text, syntax, func(p *parameter) bool {
		switch key := strings.ToLower(strings.TrimSpace(p.key)); {
		case key == "user" || key == "username" && syntax == hiveParameters:
			u.username = strings.TrimSpace(p.value)
		case key == "password":
			u.password = p.value
		case key == "schema" && schema != nil:
			*schema = p.value
		case tls != "" && key == tls:
			u.ssl = strings.EqualFold(strings.TrimSpace(p.value), "true")
		default:
			return true
		}
		return false
	})
}

func parseOracleURL(text, address string) (u connectionURL, ok bool, err error) {
	u.kind = kindByProfile("oracle")
	config := connectionConfig{ConnectionString: text}
	if directory, isAlias := config.tnsAdmin(); isAlias && !strings.Contains(address, "/") || isAlias && directory != "" {
		alias, _, _ := strings.Cut(address, "?")
		u.database, u.connectionString, u.oracleType = unescapeURL(alias), text, oracleTNS
		return u, true, nil
	}
	if strings.HasPrefix(strings.TrimSpace(address), "(") {
		value := func(name string) string {
			found := regexp.MustCompile(`(?i)\(` + name + `\s*=\s*([^)]+)\)`).FindStringSubmatch(address)
			if found == nil {
				return ""
			}
			return strings.TrimSpace(found[1])
		}
		if u.host = value("HOST"); u.host == "" {
			return u, false, errors.New(tr("Invalid connection URL"))
		}
		service, id := value("SERVICE_NAME"), value("SID")
		u.port, u.database, u.connectionString, u.oracleType = portOr(value("PORT"), 1521), firstText(service, id), text, oracleService
		if service == "" && id != "" {
			u.oracleType = oracleSID
		}
		return u, true, nil
	}
	if m := oracleName.FindStringSubmatch(address); m != nil {
		u.host, u.port, u.database, u.params, u.oracleType = m[2], portOr(m[3], 1521), unescapeURL(m[4]), m[5], oracleService
		if m[1] == "" {
			u.connectionString = text
		}
		return u, true, nil
	}
	if m := oracleID.FindStringSubmatch(address); m != nil {
		u.host, u.port, u.database, u.params, u.oracleType = m[1], portOr(m[2], 1521), unescapeURL(m[3]), m[4], oracleSID
		return u, true, nil
	}
	return u, false, errors.New(tr("Invalid connection URL"))
}

// takeDatabend settles TLS, which its own URLs have unless they say otherwise and those of
// JDBC only when they ask for it.
func (u *connectionURL) takeDatabend(jdbc bool) error {
	given := map[string]string{}
	u.params = editList(u.params, queryParameters, func(p *parameter) bool {
		name := strings.ToLower(p.key)
		if name == "ssl" || name == "sslmode" {
			given[name] = strings.ToLower(strings.TrimSpace(p.value))
		}
		return true
	})
	ssl, asked := given["ssl"]
	mode, moded := given["sslmode"]
	switch {
	case asked && ssl != "true" && ssl != "false":
		return errors.New(tr("Invalid Databend ssl parameter: expected true or false"))
	case moded && !slices.Contains([]string{"enable", "require", "disable"}, mode):
		return errors.New(tr("Invalid Databend sslmode parameter: expected enable, require or disable"))
	case asked && moded && (ssl == "true") != (mode != "disable"):
		return errors.New(tr("Conflicting Databend ssl and sslmode parameters"))
	}
	u.ssl = ssl == "true" || moded && mode != "disable" || !asked && !moded && !jdbc
	if !asked && (u.ssl || !jdbc) {
		u.params = setQueryParameter(u.params, "ssl", strconv.FormatBool(u.ssl))
	}
	return nil
}
