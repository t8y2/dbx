package main

import (
	"errors"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// parameters is a list of connection parameters as text, taken apart. Parts that are not
// changed are written back as they were, as connectionParameterDocument.ts does.
type parameters struct {
	prefix  string
	syntax  parameterSyntax
	entries []parameter
	rest    string // what is after the parameters of a session, for Hive
}

type parameterSyntax uint8

const (
	queryParameters     parameterSyntax = iota // a=b&c=d, with percent escapes
	sqlServerParameters                        // a=b;c={d}, also separated by &
	teradataParameters                         // a=b,c='d', also separated by the others
	hiveParameters                             // a=b;c=d, with percent escapes, also separated by &
	literalParameters                          // a=b;c=d as they are
	literalQuery                               // a=b&c=d as they are
)

// quotes are around a value with a separator in it.
func (s parameterSyntax) quotes() (open, end byte, ok bool) {
	switch s {
	case sqlServerParameters:
		return '{', '}', true
	case teradataParameters:
		return '\'', '\'', true
	}
	return 0, 0, false
}

func (s parameterSyntax) escapes() bool { return s == queryParameters || s == hiveParameters }

// separates reports whether c is between two parameters.
func (s parameterSyntax) separates(c byte) bool {
	switch s {
	case sqlServerParameters, hiveParameters:
		return c == ';' || c == '&'
	case teradataParameters:
		return c == ',' || c == ';' || c == '&'
	}
	return c == s.separator()[0]
}

// parameter is one of a list. An empty raw is one that was added.
type parameter struct {
	separator  string // before it
	raw        string
	key, value string
	flag       bool   // a name without a value
	opaque     bool   // it has an escape that is not one, and is left as it is
	before     string // key, value and flag as read
	blank      bool   // nothing between two separators
}

func (p parameter) state() string {
	return p.key + "\x00" + p.value + "\x00" + strconv.FormatBool(p.flag)
}

func parametersOf(c *connectionConfig) parameterSyntax {
	url := strings.ToLower(strings.TrimSpace(c.ConnectionString))
	jdbc := func(prefixes ...string) bool {
		return slices.ContainsFunc(prefixes, func(prefix string) bool { return strings.HasPrefix(url, "jdbc:"+prefix+":") })
	}
	switch c.DatabaseType {
	case "sqlserver":
		return sqlServerParameters
	case "teradata":
		return teradataParameters
	case "hive", "argo", "transwarp", "kyuubi", "impala":
		return hiveParameters
	case "db2", "informix", "gbase8s", "exasol", "bigquery", "spanner":
		return literalParameters
	case "oceanbase-oracle":
		return literalQuery
	}
	switch {
	case jdbc("sqlserver"):
		return sqlServerParameters
	case jdbc("teradata"):
		return teradataParameters
	case jdbc("hive2", "kyuubi", "inceptor2", "transwarp2", "impala"):
		return hiveParameters
	case jdbc("db2", "informix-sqli", "gbasedbt-sqli", "exa", "dremio", "phoenix"):
		return literalParameters
	case jdbc("oracle"):
		return literalQuery
	}
	return queryParameters
}

func (s parameterSyntax) separator() string {
	switch s {
	case sqlServerParameters, hiveParameters, literalParameters:
		return ";"
	case teradataParameters:
		return ","
	}
	return "&"
}

func parseParameters(text string, syntax parameterSyntax) parameters {
	list := parameters{syntax: syntax}
	if strings.HasPrefix(text, "?") {
		list.prefix, text = "?", text[1:]
	}
	if syntax == hiveParameters { // the settings of Hive and its variables are left as they are
		if end := strings.IndexAny(text, "?#"); end >= 0 {
			text, list.rest = text[:end], text[end:]
		}
	}
	start, separator := 0, ""
	named, quoted := false, false
	add := func(end int, unclosed bool) {
		p := parameter{separator: separator, raw: text[start:end]}
		key, value, hasValue := strings.Cut(p.raw, "=")
		p.key, p.value, p.flag = key, value, !hasValue
		p.blank = strings.TrimSpace(p.raw) == ""
		var keyErr, valueErr error
		opening, closing, quotes := syntax.quotes()
		if syntax.escapes() {
			p.key, keyErr = url.QueryUnescape(key)
			p.value, valueErr = url.QueryUnescape(value)
			if keyErr != nil || valueErr != nil {
				p.key, p.value = key, value
			}
		} else if trimmed := strings.TrimSpace(value); quotes && len(trimmed) > 1 && trimmed[0] == opening && trimmed[len(trimmed)-1] == closing {
			p.value = strings.ReplaceAll(trimmed[1:len(trimmed)-1], string([]byte{closing, closing}), string(closing))
		}
		p.opaque = unclosed || keyErr != nil || valueErr != nil || strings.TrimSpace(p.key) == ""
		p.before = p.state()
		list.entries = append(list.entries, p)
	}
	opening, closing, quotes := syntax.quotes()
	for i := 0; i < len(text); i++ {
		c := text[i]
		if quotes {
			switch {
			case quoted && c == closing && i+1 < len(text) && text[i+1] == closing:
				i++
				continue
			case quoted:
				quoted = c != closing
				continue
			case c == '=':
				named = true
			case c == opening && named:
				quoted = true
				continue
			}
		}
		if syntax.separates(c) {
			add(i, false)
			start, separator, named = i+1, string(c), false
		}
	}
	if text != "" {
		add(len(text), quoted)
	}
	return list
}

var (
	errParameterName  = errors.New("a parameter needs a name")
	errParameterValue = errors.New("the driver has no way to write this value")
)

func (p parameter) text(syntax parameterSyntax) (string, error) {
	if p.raw != "" && p.state() == p.before || p.blank {
		return p.raw, nil
	}
	if strings.TrimSpace(p.key) == "" {
		return "", errParameterName
	}
	key, value := p.key, p.value
	opening, closing, quotes := syntax.quotes()
	switch {
	case syntax == hiveParameters: // a principal stays readable
		plain := strings.NewReplacer("%2F", "/", "%40", "@")
		key, value = escapeURL(key), plain.Replace(escapeURL(value))
	case syntax.escapes():
		key, value = escapeURL(key), escapeURL(value)
	case strings.ContainsAny(key, ";&={}") || syntax == teradataParameters && strings.Contains(key, ","):
		return "", errParameterName
	case !quotes:
		if strings.Contains(value, syntax.separator()) {
			return "", errParameterValue
		}
	case strings.ContainsAny(value, ";&={},") || value != strings.TrimSpace(value):
		value = string(opening) + strings.ReplaceAll(value, string(closing), string([]byte{closing, closing})) + string(closing)
	}
	if p.flag {
		return key, nil
	}
	return key + "=" + value, nil
}

// text is the list as it is stored.
func (l parameters) text() (string, error) {
	var out strings.Builder
	for i, p := range l.entries {
		text, err := p.text(l.syntax)
		if err != nil {
			return "", err
		}
		if i > 0 {
			separator := p.separator
			if separator == "" {
				separator = l.syntax.separator()
			}
			out.WriteString(separator)
		}
		out.WriteString(text)
	}
	return l.prefix + out.String() + l.rest, nil
}

// configured counts the parameters that say something.
func (l parameters) configured() int {
	n := 0
	for _, p := range l.entries {
		if !p.blank {
			n++
		}
	}
	return n
}

// queryParameter is the value of the first of the names that has one.
func queryParameter(text string, names ...string) string {
	list := parseParameters(text, queryParameters)
	for _, name := range names {
		for _, p := range list.entries {
			if p.key == name && p.value != "" {
				return p.value
			}
		}
	}
	return ""
}

// setQueryParameter changes one parameter and leaves the others as they are. An empty
// value removes it.
func setQueryParameter(text, name, value string) string {
	list := parseParameters(text, queryParameters)
	value, set := strings.TrimSpace(value), false
	list.entries = slices.DeleteFunc(list.entries, func(p parameter) bool {
		if p.key != name {
			return false
		}
		if value == "" || set {
			return true
		}
		set = true
		return false
	})
	for i := range list.entries {
		if p := &list.entries[i]; p.key == name {
			p.value, p.flag, p.opaque = value, false, false
		}
	}
	if !set && value != "" {
		list.entries = append(list.entries, parameter{key: name, value: value})
	}
	changed, err := list.text()
	if err != nil {
		return text
	}
	return changed
}

// escapeURL is encodeURIComponent.
func escapeURL(text string) string {
	return strings.NewReplacer("+", "%20", "%21", "!", "%27", "'", "%28", "(", "%29", ")", "%2A", "*").Replace(url.QueryEscape(text))
}

var secretParameter = regexp.MustCompile(`(?i)password|passwd|pwd|passphrase|token|secret|credential|private.?key|pvt.?key|access.?key|api.?key`)

// parameterDefinition is a parameter a driver knows, from connectionParameterCatalog.ts.
type parameterDefinition struct {
	name        string
	aliases     []string
	about       string
	fallback    string // the value without one
	choices     []string
	least, most int  // of a whole number, when most is not zero
	repeats     bool // it can be given more than once
	secret      bool
	shared      bool // another control of the dialog edits it too
}

func (d *parameterDefinition) named(key string) bool {
	key = strings.TrimSpace(key)
	return strings.EqualFold(d.name, key) || slices.ContainsFunc(d.aliases, func(alias string) bool { return strings.EqualFold(alias, key) })
}

func (d *parameterDefinition) complaint(value string) string {
	if d.most != 0 {
		if n, err := strconv.Atoi(value); err != nil || n < d.least || n > d.most {
			return "Enter a whole number within the supported range."
		}
	}
	if len(d.choices) > 0 && !slices.ContainsFunc(d.choices, func(choice string) bool { return strings.EqualFold(choice, value) }) {
		return "Choose one of the supported values."
	}
	return ""
}

var yesOrNo = []string{"true", "false"}

var mysqlParameters = []parameterDefinition{
	{name: "charset", about: "Connection character set. DBX uses utf8mb4 when omitted.", fallback: "utf8mb4"},
	{name: "time_zone", aliases: []string{"time-zone", "timezone"}, about: "Set the session time zone, for example +08:00 or UTC."},
	{name: "sessionVariables", about: "Session variable assignments using Connector/J syntax."},
	{name: "localInfilePath", about: "Explicitly allow a file for LOAD DATA LOCAL INFILE. Repeat for multiple files.", repeats: true},
	{name: "connect_timeout", aliases: []string{"connectTimeout"}, about: "Connection timeout in seconds.", least: 1, most: 300},
	{name: "ssl-mode", aliases: []string{"sslmode"}, about: "TLS mode, shared with the TLS/SSL tab.", choices: []string{"disabled", "preferred", "required", "verify_ca", "verify_identity"}, shared: true},
	{name: "tlsServerName", about: "For TCP forwarding, enter the database DNS name for SNI and certificate verification. This forces Verify Identity and keeps the configured host and port.", shared: true},
	{name: "ssl-cert", aliases: []string{"sslcert"}, about: "Client certificate path on the machine running DBX.", shared: true},
	{name: "ssl-key", aliases: []string{"sslkey"}, about: "Client private key path on the machine running DBX.", shared: true, secret: true},
	{name: "enable_cleartext_plugin", aliases: []string{"allowCleartextPasswords"}, about: "Allow the cleartext authentication plugin.", choices: yesOrNo},
	{name: "setupMode", aliases: []string{"setup_mode"}, about: "DBX connection initialization mode for MySQL-compatible gateways.", choices: []string{"standard", "compatible", "literal_floor"}},
	{name: "proxysql", about: "Use initialization compatible with ProxySQL.", choices: yesOrNo},
}

var postgresParameters = []parameterDefinition{
	{name: "application_name", about: "Application name reported to the server."},
	{name: "connect_timeout", about: "Connection timeout in seconds.", least: 1, most: 1<<31 - 1},
	{name: "options", about: "Server startup options, such as -c search_path=app,public."},
	{name: "currentSchema", about: "Default schema translated by DBX into PostgreSQL startup options."},
	{name: "sslmode", about: "TLS mode, shared with the TLS/SSL tab.", choices: []string{"disable", "prefer", "require", "verify-ca", "verify-full"}, shared: true},
	{name: "sslrootcert", about: "Root CA certificate path.", shared: true},
	{name: "sslcert", about: "Client certificate path.", shared: true},
	{name: "sslkey", about: "Client private key path.", shared: true, secret: true},
}

// parameterCatalog lists the parameters the driver of a kind knows.
func parameterCatalog(kind *connectionKind) []parameterDefinition {
	switch kind.databaseType {
	case "mysql":
		// These speak to a server with a fixed setup, which the core does not let change.
		fixed := kind.is("doris", "selectdb", "starrocks", "oceanbase")
		known := slices.DeleteFunc(slices.Clone(mysqlParameters), func(d parameterDefinition) bool {
			return fixed && (slices.Contains([]string{"charset", "setupMode", "proxysql", "enable_cleartext_plugin"}, d.name) ||
				d.shared && !kind.is("doris", "starrocks"))
		})
		if kind.is("doris", "selectdb", "starrocks") {
			known = append(known, parameterDefinition{name: "catalog", about: "External catalog selected before the database."})
		}
		return known
	case "postgres", "redshift":
		return postgresParameters
	case "oracle":
		return []parameterDefinition{{name: "DBX_LEGACY_CHARSET", about: "Historical byte compatibility for US7ASCII databases using the Thin driver.",
			choices: []string{"ZHS16GBK", "ZHS32GB18030", "AL32UTF8", "ZHT16MSWIN950"}}}
	case "sqlserver":
		return []parameterDefinition{
			{name: "sqlserverEncryption", aliases: []string{"encrypt"}, about: "Encryption setting for DBX's native SQL Server transport. Omit to use automatic negotiation.", choices: []string{"disabled"}, shared: true},
		}
	case "sqlite":
		return []parameterDefinition{
			{name: "dbx_sqlite_encoding", about: "Text encoding for new local SQLite databases only.", choices: sqliteEncodings, shared: true},
			{name: "sqlite_extension", about: "An explicitly configured SQLite extension to load.", repeats: true},
		}
	}
	return nil
}
