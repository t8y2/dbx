package main

import (
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// connectionText is a way to write a connection for other programs, as
// connectionUrlBuilder.ts has them.
type connectionText struct {
	label, text string
	secret      bool // the password is in it
}

// texts are the ways a connection can be written that differ from one another.
func (c *connectionConfig) texts() []connectionText {
	kind := kindOf(c.DatabaseType, c.DriverProfile)
	if kind == nil || kind.isFile() || kind.isType("turso", "salesforce", "cloudflare-d1", "bigquery", "spanner", "mq", "mqtt") || c.isH2File() {
		return nil
	}
	if c.ConnectionString != "" && !kind.isMongo() {
		return c.givenTexts()
	}
	if strings.TrimSpace(c.Host) == "" {
		return nil
	}
	var texts []connectionText
	add := func(label, text string, secret bool) {
		if text != "" && !slices.ContainsFunc(texts, func(t connectionText) bool { return t.text == text }) {
			texts = append(texts, connectionText{label, text, secret})
		}
	}
	// Without a password there can still be a secret among the parameters.
	secret := c.Password != "" || slices.ContainsFunc(parseParameters(c.URLParams, parametersOf(c)).entries, func(p parameter) bool {
		return p.value != "" && secretParameter.MatchString(p.key)
	})
	if !kind.isType("opengauss") {
		add("Connection URL", connectionURLText(c, kind, false), false)
		if secret {
			add("Connection URL (with password)", connectionURLText(c, kind, true), true)
		}
	}
	add("JDBC URL", c.jdbcURL(kind, false), false)
	if secret {
		add("JDBC URL (with credentials)", c.jdbcURL(kind, true), true)
	}
	add("Host:Port", c.address(), false)
	if kind.isType("postgres", "redshift", "questdb", "kwdb", "gaussdb", "yashandb", "kingbase", "highgo", "uxdb", "vastbase", "sundb") {
		add("DSN (key=value)", c.libpq(false), false)
		if secret {
			add("DSN (with password)", c.libpq(true), true)
		}
		add("psql Command", c.psql(), false)
	}
	add("Password (plain)", c.Password, true)
	return texts
}

// givenTexts are those of a connection whose driver gets a string that the user has given.
func (c *connectionConfig) givenTexts() []connectionText {
	given := c.ConnectionString
	redacted := redactString(given)
	texts := []connectionText{{"JDBC URL", redacted, false}}
	if redacted != given {
		texts = append(texts, connectionText{"JDBC URL (with credentials)", given, true})
	}
	if c.Password != "" {
		texts = append(texts, connectionText{"Password (plain)", c.Password, true})
	}
	return texts
}

var (
	secretInString = regexp.MustCompile(`(?i)([?&;,:/][^?&;,:/=]*(?:password|passwd|pwd|passphrase|token|secret|credential|private.?key|access.?key|api.?key)[^=]*=)[^&;,]*`)
	loginInString  = regexp.MustCompile(`(://[^:/@?]*):[^@/]*@`)
)

// redactString leaves the secrets out of a connection string.
func redactString(text string) string {
	return secretInString.ReplaceAllString(loginInString.ReplaceAllString(text, "$1:***@"), "${1}***")
}

// jdbcPrefixes are the URLs of the drivers that take the address and then a query.
var jdbcPrefixes = map[string]string{
	"goldendb": "mysql", "gaussdb": "postgresql", "kingbase": "kingbase8", "highgo": "highgo", "dameng": "dm", "hive": "hive2", "kyuubi": "hive2",
	"argo": "hive2", "impala": "impala", "trino": "trino", "prestosql": "presto", "vertica": "vertica", "firebird": "firebirdsql", "databend": "databend",
	"cassandra": "cassandra", "neo4j": "neo4j:bolt", "ignite": "ignite:thin", "ignite3": "ignite:thin", "iotdb": "iotdb", "iris": "IRIS", "oscar": "oscar", "xugu": "xugu", "tdengine": "TAOS-RS",
}

// specialJDBC is the URL of a driver with a form of its own for it. ok is false for the
// others. Without a text the driver cannot be told these values in a URL.
func (c *connectionConfig) specialJDBC(kind *connectionKind, secret bool) (text string, ok bool) {
	database, user := strings.TrimSpace(c.Database), strings.TrimSpace(c.Username)
	params := strings.Trim(strings.TrimSpace(c.URLParams), "?&;:")
	if !secret {
		params = redactString("&" + params)[1:]
	}
	join := func(separator string, parts ...string) string {
		return strings.Join(slices.DeleteFunc(parts, func(part string) bool { return part == "" }), separator)
	}
	login := func(separator string) string {
		if !secret {
			return ""
		}
		parts := []string{}
		if user != "" {
			parts = append(parts, "user="+user)
		}
		if c.Password != "" {
			parts = append(parts, "password="+c.Password)
		}
		return strings.Join(parts, separator)
	}
	after := func(mark, text string) string {
		if text == "" {
			return ""
		}
		return mark + text
	}
	switch kind.databaseType {
	case "oracle":
		if secret && oracleBreaks.MatchString(user+c.Password) {
			return "", true
		}
		database = firstText(database, "ORCL")
		query := after("?", join("&", login("&"), params))
		switch c.OracleType {
		case oracleSID:
			return oracleThin + c.address() + ":" + database + query, true
		case "legacy_service_name":
			return oracleThin + c.address() + "/" + database + query, true
		case "descriptor_sid", "descriptor_service_name":
			if secret {
				return "", true
			}
			name := map[bool]string{true: "SID", false: "SERVICE_NAME"}[c.OracleType == "descriptor_sid"]
			return oracleThin + "(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=" + strings.TrimSpace(c.Host) + ")(PORT=" + strconv.Itoa(c.Port) + "))(CONNECT_DATA=(" + name + "=" + database + ")))", true
		}
		return oracleThin + "//" + c.address() + "/" + database + query, true
	case "db2":
		if secret && strings.ContainsAny(user+c.Password, ";\r\n") {
			return "", true
		}
		text = "jdbc:db2://" + c.address() + "/" + escapeURL(database)
		if properties := join(";", params, login(";")); properties != "" {
			text += ":" + properties + ";"
		}
		return text, true
	case "saphana":
		tenant := ""
		if database != "" && !hasParameter(strings.ReplaceAll(params, ";", "&"), "databasename") {
			tenant = "databaseName=" + escapeURL(database)
		}
		credentials := ""
		if secret {
			credentials = join("&", after("user=", escapeURL(user)), after("password=", escapeURL(c.Password)))
		}
		return "jdbc:sap://" + c.address() + after("/?", join("&", tenant, credentials, params)), true
	case "exasol":
		return "jdbc:exa:" + c.address() + after(";", join(";", after("schema=", database), login(";"), strings.ReplaceAll(params, "&", ";"))), true
	case "transwarp":
		tls := ""
		if c.SSL && !hasParameter(strings.ReplaceAll(params, ";", "&"), "ssl") {
			tls = "ssl=true"
		}
		return "jdbc:inceptor2://" + c.address() + "/" + firstText(database, "default") + after(";", join(";", params, tls)), true
	case "informix", "gbase8s":
		driver := map[string]string{"informix": "informix-sqli", "gbase8s": "gbasedbt-sqli"}[kind.databaseType]
		return fmt.Sprintf("jdbc:%s://%s/%s%s", driver, c.address(), database, after(":", join(";", params, login(";")))), true
	}
	return "", false
}

var oracleBreaks = regexp.MustCompile(`[^A-Za-z0-9^%#_+!*'()-]`)

func (c *connectionConfig) jdbcURL(kind *connectionKind, secret bool) string {
	if text, ok := c.specialJDBC(kind, secret); ok {
		return text
	}
	prefix, tls, given := "", "", []string{"ssl", "sslmode"}
	switch {
	case kind.is("cache"):
		prefix = "jdbc:Cache"
	case jdbcPrefixes[kind.databaseType] != "":
		prefix = "jdbc:" + jdbcPrefixes[kind.databaseType]
		if kind.isType("gaussdb", "kingbase", "highgo") {
			tls = "ssl=true"
		} else if kind.isType("tdengine") {
			tls, given = "useSSL=true", []string{"ssl", "usessl"}
		} else if kind.isType("goldendb") {
			tls, given = "sslMode=REQUIRED", []string{"usessl", "sslmode", "requiressl"}
		}
	case kind.isType("sqlserver"):
		return c.sqlServerJDBC(secret)
	case kind.is("mariadb", "oceanbase"):
		prefix, tls, given = "jdbc:"+kind.profile, "sslMode=REQUIRED", []string{"usessl", "sslmode", "requiressl"}
	case kind.isType("mysql", "manticoresearch"):
		prefix, tls, given = "jdbc:mysql", "sslMode=REQUIRED", []string{"usessl", "sslmode", "requiressl"}
	case kind.isType("postgres", "questdb"):
		prefix, tls = "jdbc:postgresql", "ssl=true"
	case kind.isType("redshift", "opengauss"):
		prefix, tls = "jdbc:"+kind.databaseType, "ssl=true"
	case kind.isType("clickhouse"):
		prefix, tls, given = "jdbc:clickhouse", "ssl=true", []string{"ssl", "sslmode", "secure"}
	default:
		return ""
	}
	user := strings.TrimSpace(c.Username)
	escape := escapeCredential
	switch {
	case prefix == "jdbc:oceanbase":
		// Its driver takes the text as it is, so that some of it cannot be written.
		if secret && literalBreaks.MatchString(user+c.Password) {
			return ""
		}
		escape = func(text string) string { return text }
	case prefix != "jdbc:postgresql" && !strings.HasPrefix(tls, "sslMode"):
		escape = escapeURL
	}
	params := strings.TrimLeft(strings.TrimSpace(c.URLParams), "?&")
	var query []string
	if secret && user != "" {
		query = append(query, "user="+escape(user))
	}
	if secret && c.Password != "" {
		query = append(query, "password="+escape(c.Password))
	}
	if !secret {
		params = redactParameters(params)
	}
	if params != "" {
		query = append(query, params)
	}
	if c.SSL && tls != "" && !hasParameter(params, given...) {
		query = append(query, tls)
	}
	text := prefix + "://" + c.address()
	if database := strings.TrimSpace(c.Database); database != "" {
		text += "/" + escapeURL(database)
	}
	if len(query) > 0 {
		text += "?" + strings.Join(query, "&")
	}
	return text
}

var literalBreaks = regexp.MustCompile(`[&;'"#%\s]`)

func hasParameter(params string, names ...string) bool {
	return slices.ContainsFunc(parseParameters(params, queryParameters).entries, func(p parameter) bool {
		return slices.Contains(names, strings.ToLower(strings.TrimSpace(p.key)))
	})
}

func (c *connectionConfig) sqlServerJDBC(secret bool) string {
	parts := []string{"jdbc:sqlserver://" + c.address()}
	add := func(name, value string) { parts = append(parts, name+"="+braced(value)) }
	if database := strings.TrimSpace(c.Database); database != "" {
		add("databaseName", database)
	}
	if user := strings.TrimSpace(c.Username); secret && user != "" {
		add("user", user)
	}
	if secret && c.Password != "" {
		add("password", c.Password)
	}
	encrypts := false
	for _, p := range parseParameters(c.URLParams, sqlServerParameters).entries {
		switch {
		case p.blank:
			continue
		case p.opaque || p.flag:
			return "" // it does not say where a value ends
		}
		if !secret && secretParameter.MatchString(p.key) {
			p.value = "***"
		}
		encrypts = encrypts || strings.EqualFold(p.key, "encrypt")
		add(p.key, p.value)
	}
	if c.SSL && !encrypts {
		add("encrypt", "true")
	}
	return strings.Join(parts, ";")
}

var plainProperty = regexp.MustCompile(`^[\w.~*-]+$`)

func braced(value string) string {
	if plainProperty.MatchString(value) {
		return value
	}
	return "{" + strings.ReplaceAll(value, "}", "}}") + "}"
}

// libpq is the connection string of the PostgreSQL library.
func (c *connectionConfig) libpq(secret bool) string {
	var parts []string
	add := func(name, value string) {
		if value = strings.TrimSpace(value); value == "" {
			return
		}
		if strings.ContainsAny(value, " \t\n'\\") {
			value = "'" + strings.NewReplacer("'", `\'`, `\`, `\\`).Replace(value) + "'"
		}
		parts = append(parts, name+"="+value)
	}
	add("host", c.Host)
	if c.Port > 0 && !strings.Contains(c.Host, ",") {
		add("port", strconv.Itoa(c.Port))
	}
	add("user", c.Username)
	if secret {
		add("password", c.Password)
	}
	add("dbname", c.Database)
	for _, p := range parseParameters(strings.TrimLeft(c.URLParams, "?&"), queryParameters).entries {
		if !secret && secretParameter.MatchString(p.key) {
			p.value = "***"
		}
		if !p.blank {
			add(strings.TrimSpace(p.key), p.value)
		}
	}
	if c.SSL && !hasParameter(c.URLParams, "sslmode") {
		add("sslmode", "require")
	}
	return strings.Join(parts, " ")
}

func (c *connectionConfig) psql() string {
	args := []string{"psql", "-h", strings.TrimSpace(c.Host)}
	if c.Port > 0 && !strings.Contains(c.Host, ",") {
		args = append(args, "-p", strconv.Itoa(c.Port))
	}
	if user := strings.TrimSpace(c.Username); user != "" {
		args = append(args, "-U", user)
	}
	if database := strings.TrimSpace(c.Database); database != "" {
		args = append(args, "-d", database)
	}
	return strings.Join(args, " ")
}

// connectionCopy is what the menu of a connection offers to copy, once it is known, and
// what waits until the user agrees to copy a password.
type connectionCopy struct {
	of       connection
	labels   []connectionText // without their texts
	reading  bool
	asked    *connectionText
	database string // asked is for, or "" for that of the connection
}

// copyLabels are the ways to copy a connection. They are read when the menu is first
// open, and without what they say, which can have the password.
func (w *workspace) copyLabels(id string) []connectionText {
	k := &w.copying
	c := w.connection(id)
	if c == nil {
		return nil
	}
	if k.of != *c && !k.reading {
		k.of, k.labels, k.reading = *c, nil, true
		w.background.run(func() func() {
			texts, _ := w.core.connectionTexts(id, "")
			for i := range texts {
				texts[i].text = ""
			}
			return func() { k.labels, k.reading = texts, false }
		})
	}
	if k.of != *c {
		return nil
	}
	return k.labels
}

func (core *coreSession) connectionTexts(id, database string) ([]connectionText, error) {
	saved, err := core.connectionDraft(id)
	if err != nil {
		return nil, err
	}
	config, err := decodeConfig(saved.Config)
	if err != nil {
		return nil, err
	}
	if database != "" {
		config.Database = database
	}
	return config.texts(), nil
}

// copyConnection puts one of the texts on the clipboard.
func (w *workspace) copyConnection(id, database, label string) {
	w.background.run(func() func() {
		texts, err := w.core.connectionTexts(id, database)
		return func() {
			if err != nil {
				w.report(err)
				return
			}
			for _, text := range texts {
				if text.label == label {
					_ = app.SetClipboardText(text.text)
					w.toaster.Show(tr("Copied"), "", ui.ToastSuccess)
				}
			}
		}
	})
}

// declareCopies adds them for a connection, or for a database of it.
func (w *workspace) declareCopies(menu *ui.MenuItems, id, database string) {
	for _, text := range w.copyLabels(id) {
		if menu.Item(tr("Copy Connection Info") + " · " + tr(text.label)).Icon(lucide.Link2).Clicked() {
			ui.After(func() {
				if text.secret {
					w.copying.asked, w.copying.database = &text, database
					return
				}
				w.copyConnection(id, database, text.label)
			})
		}
	}
}

func (w *workspace) declareCopyQuestion() {
	k := &w.copying
	if k.asked == nil {
		return
	}
	ui.Key("copy with password")
	ui.Part("cancel")
	cancelID := ui.ID()
	cancel, confirmed := false, false
	dismissed, closed := dialog{title: tr("Copy with Password"), icon: &lucide.TriangleAlert, danger: true, width: 480, focus: cancelID}.declare(func() {
		paragraph("The copied text will contain the stored password in plain text. Continue?")
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		confirmed = textButton("Copy", dangerButton, nil).Clicked()
	})
	if confirmed {
		id, database, label := k.of.ID, k.database, k.asked.label
		ui.After(func() { w.copyConnection(id, database, label) })
	}
	if confirmed || cancel || dismissed || closed {
		k.asked = nil
	}
}
