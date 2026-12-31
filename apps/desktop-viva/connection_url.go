package main

import (
	"errors"
	"fmt"
	"net"
	"net/url"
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
	connectionString   string // in which a MongoDB server is stored
}

// urlSchemes are the kinds by the scheme of their URLs, from connectionUrl.ts.
var urlSchemes = map[string]string{
	"mysql": "mysql", "oceanbase": "oceanbase", "polardb": "polardb", "polardb-postgres": "polardb-postgres", "mariadb": "mariadb",
	"postgres": "postgres", "postgresql": "postgres", "cloudberry": "cloudberry", "opentenbase": "opentenbase", "redshift": "redshift",
	"clickhouse": "clickhouse", "sqlserver": "sqlserver", "mssql": "sqlserver", "kwdb": "kwdb", "opengauss": "opengauss",
	"questdb": "questdb", "rqlite": "rqlite", "redis": "redis", "rediss": "redis",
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
		if chosen.is("clickhouse", "rqlite") {
			return chosen
		}
		return nil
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
		return connectionURL{}, errors.New("Connection URL is empty")
	}
	jdbc := len(text) > 5 && strings.EqualFold(text[:5], "jdbc:")
	if jdbc {
		text = text[5:]
		if strings.HasPrefix(strings.ToLower(text), "sqlserver://") {
			return parseSQLServerURL(text[len("sqlserver://"):])
		}
	}
	scheme, rest, ok := strings.Cut(text, "://")
	if !ok || scheme == "" {
		return connectionURL{}, errors.New("Invalid connection URL")
	}
	scheme = strings.ToLower(scheme)
	if mongo, ok := parseMongoURL(scheme + "://" + rest); ok {
		return mongo, nil
	}
	kind := kindOfScheme(scheme, chosen)
	if kind == nil {
		return connectionURL{}, fmt.Errorf("Unsupported connection URL scheme: %s", scheme)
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
	if kind.isType("opengauss") && strings.Contains(rest, ",") {
		parsed.host = rest // several servers, each with its port
	} else if err := parsed.address(rest); err != nil {
		return connectionURL{}, err
	}
	path, _, _ = strings.Cut(path, "/")
	parsed.database = unescapeURL(path)
	parsed.takeParameters(jdbc && kind.isType("mysql", "opengauss"))
	if kind.isType("rqlite") && !strings.Contains(rest, ":") {
		parsed.port = map[string]int{"http": 80, "https": 443, "rqlite": kind.port}[scheme]
	}
	parsed.ssl = scheme == "https" || parsed.asksForTLS() || kind.isType("mysql") && strings.HasSuffix(strings.ToLower(parsed.host), ".tidbcloud.com")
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
		return errors.New("Invalid connection URL")
	}
	u.host = unescapeURL(host)
	if port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil {
			return errors.New("Invalid connection URL")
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
	same := config.DriverProfile == u.kind.profile
	config.DatabaseType, config.DriverProfile = u.kind.databaseType, u.kind.profile
	if !same {
		config.DriverLabel = u.kind.driverLabel()
	}
	config.Host, config.Port, config.Database, config.URLParams, config.SSL = u.host, u.port, u.database, u.params, u.ssl
	if !same || u.username != "" || u.password != "" {
		config.Username, config.Password = u.username, u.password
	}
	config.ConnectionString = u.connectionString
	config.Name = firstText(u.name, config.Name)
}

// generatedURL is the URL other programs take for a connection. It has no password.
func generatedURL(c *connectionConfig, kind *connectionKind) string {
	return connectionURLText(c, kind, false)
}

// connectionURLText is that URL, with the password too when secret is set.
func connectionURLText(c *connectionConfig, kind *connectionKind, secret bool) string {
	host := strings.TrimSpace(c.Host)
	if host == "" || kind.isFile() || kind.isType("turso") {
		return ""
	}
	scheme, tls := "", ""
	switch {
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
	case kind.isMongo():
		scheme, tls = "mongodb", "tls=true"
	case kind.isType("opengauss"):
		scheme = "jdbc:opengauss"
	case kind.isRedis():
		if scheme = "redis"; c.SSL {
			scheme = "rediss"
		}
	default:
		scheme, tls = "postgresql", "sslmode=require"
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
	if user := strings.TrimSpace(c.Username); (user != "" || secret && c.Password != "") && scheme != "jdbc:opengauss" {
		escaped, password := escapeCredential(user), escapeCredential(c.Password)
		if scheme == "oceanbase" { // the marks of a tenant stay readable
			plain := strings.NewReplacer("%21", "!", "%24", "$", "%28", "(", "%29", ")", "%2A", "*", "%2C", ",")
			escaped, password = strings.ReplaceAll(plain.Replace(escaped), "%40", "@"), plain.Replace(password)
		}
		if secret && c.Password != "" {
			escaped += ":" + password
		}
		out.WriteString(escaped + "@")
	}
	out.WriteString(c.address())
	if database := strings.TrimSpace(c.Database); database != "" {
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
