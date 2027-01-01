package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"
)

// What the databases with a driver to install have of their own in a connection. It is
// stored as the web client does, in the parameters where the drivers read it there.

// completeDriver checks and completes what the driver of a kind reads.
func (c *connectionConfig) completeDriver(kind *connectionKind) error {
	c.DriverPaths, c.JavaOptions = lines(c.DriverPaths), lines(c.JavaOptions)
	c.DriverClass, c.ConnectionString = strings.TrimSpace(c.DriverClass), strings.TrimSpace(c.ConnectionString)
	if problem := kind.needsDatabase(); problem != "" && strings.TrimSpace(c.Database) == "" && c.ConnectionString == "" {
		return errors.New(problem)
	}
	switch kind.databaseType {
	case "oracle":
		return c.completeOracle()
	case "h2":
		return c.completeH2()
	case "spanner":
		if !spannerPath.MatchString(strings.Trim(strings.TrimSpace(c.Database), "/")) {
			return errors.New(tr("Cloud Spanner project, instance, and database are required."))
		}
	case "dameng":
		return c.completeDameng()
	case "etcd", "zookeeper":
		return c.completeKeyServer()
	case "influxdb", "influxdb3":
		return c.completeInflux()
	case "salesforce":
		return c.completeSalesforce()
	case "cloudflare-d1":
		return c.completeD1()
	case "victoriametrics":
		return c.completeMetrics()
	case "gaussdb":
		return c.completeGaussDB()
	case "cassandra":
		return c.completeCassandra()
	case "goldendb":
		if !c.customDriver() {
			c.ConnectionString, c.DriverClass, c.DriverPaths = "", "", []string{}
		} else if len(c.DriverPaths) == 0 {
			return errors.New(tr("Select a GoldenDB JDBC driver JAR."))
		} else {
			c.DriverClass = firstText(c.DriverClass, goldenClass)
		}
	case "informix":
		if c.InformixServer = strings.TrimSpace(c.InformixServer); c.InformixServer != "" {
			c.URLParams = editList(c.URLParams, literalParameters, func(p *parameter) bool { return !strings.EqualFold(strings.TrimSpace(p.key), "INFORMIXSERVER") })
		}
	case "prestosql":
		c.ConnectionString, c.DriverClass = "", firstText(c.DriverClass, "io.prestosql.jdbc.PrestoDriver")
	case "jdbc":
		if modes := jdbcModesOf(kind); modes != nil {
			mode := modes[c.jdbcMode(modes)]
			c.ConnectionString, c.DriverClass = firstText(c.ConnectionString, mode.url), firstText(c.DriverClass, mode.class)
		}
		if kind.is("dremio") {
			c.completeDremio()
		}
	}
	return nil
}

// lines are those with something in them.
func lines(of []string) []string {
	kept := []string{}
	for _, line := range of {
		if line = strings.TrimSpace(line); line != "" {
			kept = append(kept, line)
		}
	}
	return kept
}

// editList keeps the parameters that keep does, which can change them.
func editList(text string, syntax parameterSyntax, keep func(*parameter) bool) string {
	list := parseParameters(text, syntax)
	list.entries = slices.DeleteFunc(list.entries, func(p parameter) bool { return !p.blank && !keep(&p) })
	changed, err := list.text()
	if err != nil {
		return text
	}
	return changed
}

// Oracle.

const (
	oracleService = "service_name"
	oracleSID     = "sid"
	oracleTNS     = "tns"
	oracleThin    = "jdbc:oracle:thin:@"
)

// oracleMode is the way to name a database, of which a stored connection can have more.
func (c *connectionConfig) oracleMode() string {
	switch c.OracleType {
	case oracleSID, "descriptor_sid":
		return oracleSID
	case oracleTNS:
		return oracleTNS
	}
	return oracleService
}

func (c *connectionConfig) isSys() bool {
	return strings.EqualFold(strings.TrimSpace(c.Username), "sys")
}

// tnsAdmin is the directory in a connection string this client or the web client made for
// a network alias. ok tells whether it is one.
func (c *connectionConfig) tnsAdmin() (directory string, ok bool) {
	text := strings.TrimSpace(c.ConnectionString)
	if len(text) < len(oracleThin) || !strings.EqualFold(text[:len(oracleThin)], oracleThin) {
		return "", false
	}
	alias, query, _ := strings.Cut(text[len(oracleThin):], "?")
	if strings.HasPrefix(alias, "(") || strings.HasPrefix(alias, "//") || strings.Contains(alias, ":") {
		return "", false
	}
	values, _ := url.ParseQuery(query)
	return strings.TrimSpace(values.Get("TNS_ADMIN")), true
}

func (c *connectionConfig) setTNSAdmin(directory string) {
	c.ConnectionString = oracleThin + escapeURL(strings.TrimSpace(c.Database)) + "?" + url.Values{"TNS_ADMIN": {directory}}.Encode()
}

var tnsFile = regexp.MustCompile(`(?i)[\\/]tnsnames\.ora$`)

func (c *connectionConfig) completeOracle() error {
	c.SysDBA = c.SysDBA || c.isSys()
	c.OracleType = firstText(c.OracleType, oracleService)
	directory, generated := c.tnsAdmin()
	if c.OracleType != oracleTNS {
		if generated {
			c.ConnectionString = ""
		}
		return nil
	}
	if directory = strings.TrimSpace(directory); tnsFile.MatchString(directory) {
		directory = firstText(tnsFile.ReplaceAllString(directory, ""), "/")
	}
	switch {
	case slices.ContainsFunc(c.Layers, func(l transportLayer) bool { return l.Enabled }):
		return errors.New(tr("Oracle TNS connections cannot use SSH, proxy, or HTTP tunnel layers. Remove the transport layer or use Service Name/SID mode."))
	case strings.TrimSpace(c.Database) == "":
		return errors.New(tr("Oracle TNS mode requires a network alias."))
	case directory == "":
		return errors.New(tr("Oracle TNS mode requires the TNS_ADMIN directory containing tnsnames.ora."))
	}
	c.setTNSAdmin(directory)
	return nil
}

// H2.

const h2File, h2Split = "jdbc:h2:file:", "jdbc:h2:split:"

// cutPrefix is strings.CutPrefix for text in any case.
func cutPrefix(text, prefix string) (string, bool) {
	if len(text) < len(prefix) || !strings.EqualFold(text[:len(prefix)], prefix) {
		return text, false
	}
	return text[len(prefix):], true
}

// h2Path is the file in a URL of H2, and what is around it.
func h2Path(text string) (block, path, settings string, ok bool) {
	text = strings.TrimSpace(text)
	if rest, isFile := cutPrefix(text, h2File); isFile {
		path, settings, _ = strings.Cut(rest, ";")
		return "", path, settings, true
	}
	if rest, isSplit := cutPrefix(text, h2Split); isSplit {
		path, settings, _ = strings.Cut(rest, ";")
		if size, name, sized := strings.Cut(path, ":"); sized && size != "" && strings.Trim(size, "0123456789") == "" {
			return size + ":", name, settings, true
		}
		return "", path, settings, true
	}
	return "", "", "", false
}

func (c *connectionConfig) isH2File() bool {
	if c.DatabaseType != "h2" {
		return false
	}
	_, _, _, ok := h2Path(c.ConnectionString)
	return ok || c.Port == 0
}

func (c *connectionConfig) setH2File(file bool) {
	if file == c.isH2File() {
		return
	}
	c.ConnectionString = ""
	if c.Host, c.Port = "127.0.0.1", 9092; file {
		c.Host, c.Port = "", 0
	}
}

func (c *connectionConfig) completeH2() error {
	if c.DriverProfile != h2Custom {
		c.DriverClass, c.DriverPaths = "", []string{}
	} else {
		c.DriverClass = firstText(c.DriverClass, h2Class)
	}
	if !c.isH2File() {
		return nil
	}
	block, path, settings, _ := h2Path(c.ConnectionString)
	if path = firstText(strings.TrimSpace(c.Host), path); path == "" {
		return errors.New(tr("H2 file path cannot be empty"))
	}
	c.Host, c.Port, c.Layers = path, 0, []transportLayer{}
	base := path
	for _, extension := range []string{".mv.db", ".h2.db"} {
		if n := len(path) - len(extension); n > 0 && strings.EqualFold(path[n:], extension) {
			base = path[:n]
		}
	}
	if rest, isSplit := cutPrefix(strings.TrimSpace(c.ConnectionString), h2Split); isSplit && rest != "" {
		c.ConnectionString = h2Split + block + base
		if settings != "" {
			c.ConnectionString += ";" + settings
		}
		return nil
	}
	// The user and the password are not in the URL. With AUTO_SERVER more than one
	// program can have the file open.
	var kept []string
	shared := false
	for _, setting := range h2Settings(settings) {
		name, _, _ := strings.Cut(setting, "=")
		switch strings.ToLower(strings.TrimSpace(name)) {
		case "", "user", "password":
			continue
		case "auto_server":
			shared = true
		}
		kept = append(kept, setting)
	}
	if !shared {
		kept = append([]string{"AUTO_SERVER=TRUE"}, kept...)
	}
	c.ConnectionString = h2File + base + ";" + strings.Join(kept, ";")
	return nil
}

// h2Settings takes the settings of a URL apart. A backslash keeps a semicolon in one.
func h2Settings(text string) []string {
	var settings []string
	start := 0
	for i := 0; i < len(text); i++ {
		switch text[i] {
		case '\\':
			i++
		case ';':
			settings = append(settings, text[start:i])
			start = i + 1
		}
	}
	return append(settings, text[start:])
}

// The drivers of the user's own.

const (
	h2Custom      = "h2-custom"
	h2Class       = "org.h2.Driver"
	damengCustom  = "dm6-custom"
	damengClass   = "dm6.jdbc.driver.DmDriver"
	goldenCustom  = "goldendb-custom"
	goldenClass   = "com.goldendb.jdbc.Driver"
	duckdbPreview = "duckdb-2"
	sqlLegacy     = "sqlserver-legacy"
)

func (c *connectionConfig) customDriver() bool {
	return slices.Contains([]string{h2Custom, damengCustom, goldenCustom}, c.DriverProfile) ||
		(c.DatabaseType == "dameng" || c.DatabaseType == "goldendb") && len(lines(c.DriverPaths)) > 0
}

func (c *connectionConfig) useDriver(profile, class string) {
	c.DriverProfile, c.DriverClass = profile, class
	if class == "" {
		c.ConnectionString, c.DriverPaths = "", nil
	}
}

var systemProperty = regexp.MustCompile(`^-D[^\s="']+(=[^"']*)?$`)

func (c *connectionConfig) completeDameng() error {
	for i, option := range c.JavaOptions {
		if !systemProperty.MatchString(option) {
			return errors.New(trf("Line %d must be a -Dkey or -Dkey=value system property without shell quotes.", i+1))
		}
	}
	files, password, protocol := c.damengTLS()
	c.SSL = c.SSL || files != "" || password != "" || protocol != ""
	if !c.SSL {
		c.setDamengTLS("", "", "")
	}
	if !c.customDriver() {
		c.DriverProfile, c.ConnectionString, c.DriverClass, c.DriverPaths = "dm", "", "", []string{}
		return nil
	}
	if len(c.DriverPaths) == 0 {
		return errors.New(tr("Select a Dameng JDBC driver JAR."))
	}
	c.DriverProfile, c.DriverClass = damengCustom, firstText(c.DriverClass, damengClass)
	c.ConnectionString = firstText(c.ConnectionString, c.damengURL())
	return nil
}

func (c *connectionConfig) damengURL() string { return c.customURL("jdbc:dm6", 5236) }

func (c *connectionConfig) goldenURL() string {
	if host := strings.TrimSpace(c.Host); strings.Contains(host, ",") {
		return strings.TrimSuffix("jdbc:goldendb:masterslave://"+host+"/"+strings.TrimSpace(c.Database), "/")
	}
	return c.customURL("jdbc:goldendb", 3306)
}

func (c *connectionConfig) customURL(prefix string, port int) string {
	if c.Port > 0 {
		port = c.Port
	}
	text := fmt.Sprintf("%s://%s:%d", prefix, firstText(strings.TrimSpace(c.Host), "127.0.0.1"), port)
	if database := strings.TrimSpace(c.Database); database != "" {
		text += "/" + database
	}
	return text
}

var damengTLSNames = []string{"sslFilesPath", "sslkeystorePass", "sslProtocol"}

// damengTLS are the settings of the TLS tab, which the driver takes from the parameters
// without decoding them.
func (c *connectionConfig) damengTLS() (files, password, protocol string) {
	var values [3]string
	for _, p := range parseParameters(c.URLParams, literalQuery).entries {
		for i, name := range damengTLSNames {
			if strings.EqualFold(strings.TrimSpace(p.key), name) {
				values[i] = strings.TrimSpace(p.value)
			}
		}
	}
	return values[0], values[1], values[2]
}

func (c *connectionConfig) setDamengTLS(values ...string) {
	c.URLParams = editList(c.URLParams, literalQuery, func(p *parameter) bool {
		return !slices.ContainsFunc(damengTLSNames, func(name string) bool { return strings.EqualFold(strings.TrimSpace(p.key), name) })
	})
	for i, value := range values {
		if value == "" {
			continue
		}
		if c.URLParams != "" {
			c.URLParams += "&"
		}
		c.URLParams += damengTLSNames[i] + "=" + value
	}
}

// Cloud Spanner names a database by a path, which has three names in it.
var (
	spannerPath  = regexp.MustCompile(`(?i)^projects/[^/]+/instances/[^/]+/databases/[^/]+$`)
	spannerParts = regexp.MustCompile(`(?i)^projects/([^/]*)/instances/([^/]*)/databases(?:/([^/]*))?$`)
)

func spannerNames(path string) (names [3]string) {
	if found := spannerParts.FindStringSubmatch(strings.Trim(strings.TrimSpace(path), "/")); found != nil {
		copy(names[:], found[1:])
	}
	return names
}

// spannerDatabase is the path of three names, of which a whole path pasted into one
// replaces all.
func spannerDatabase(names [3]string) string {
	for i, name := range names {
		if spannerPath.MatchString(strings.Trim(strings.TrimSpace(name), "/")) {
			return strings.Trim(strings.TrimSpace(name), "/")
		}
		name = strings.TrimRight(strings.TrimSpace(name), "/")
		names[i] = name[strings.LastIndexByte(name, '/')+1:]
	}
	if names == [3]string{} {
		return ""
	}
	return fmt.Sprintf("projects/%s/instances/%s/databases/%s", names[0], names[1], names[2])
}

// tenant is the namespace of a CnosDB connection.
func (c *connectionConfig) tenant() string {
	name, _ := c.external()["tenant"].(string)
	return firstText(strings.TrimSpace(name), "cnosdb")
}

func (c *connectionConfig) external() map[string]any {
	fields := map[string]any{}
	_ = json.Unmarshal(c.External, &fields)
	if fields == nil {
		fields = map[string]any{}
	}
	return fields
}

func (c *connectionConfig) setExternal(name string, value any) {
	fields := c.external()
	if fields[name] = value; value == nil {
		delete(fields, name)
	}
	if c.External = nil; len(fields) > 0 {
		c.External, _ = json.Marshal(fields)
	}
}

func (c *connectionConfig) setTenant(name string) {
	if name = strings.TrimSpace(name); name == "" || name == "cnosdb" {
		c.setExternal("tenant", nil)
		return
	}
	c.setExternal("tenant", name)
}

// The legacy driver of SQL Server.

func (c *connectionConfig) legacySQLServer() bool { return strings.Contains(c.DriverProfile, "legacy") }

// Hive and what logs in as it does.

type hiveLogin struct {
	kerberos              bool
	principal, krb5, jaas string
	ticketCache           bool
	options               string
}

const (
	krb5Option   = "-Djava.security.krb5.conf="
	jaasOption   = "-Djava.security.auth.login.config="
	ticketOption = "-Djavax.security.auth.useSubjectCredsOnly="
)

func hiveKey(p *parameter) string {
	return strings.ToLower(strings.TrimLeft(strings.TrimSpace(p.key), "?#"))
}

// hiveParameter is the last value of a parameter of the session, as the drivers take it.
func hiveParameter(text, name string) string {
	value := ""
	for _, p := range parseParameters(text, hiveParameters).entries {
		if hiveKey(&p) == name {
			value = strings.TrimSpace(p.value)
		}
	}
	return value
}

func (c *connectionConfig) hiveLogin() hiveLogin {
	l := hiveLogin{principal: hiveParameter(c.URLParams, "principal")}
	l.kerberos = l.principal != "" || strings.EqualFold(hiveParameter(c.URLParams, "auth"), "kerberos")
	var others []string
	for _, option := range c.JavaOptions {
		if value, ok := strings.CutPrefix(option, krb5Option); ok {
			l.krb5 = value
		} else if value, ok := strings.CutPrefix(option, jaasOption); ok {
			l.jaas = value
		} else if value, ok := strings.CutPrefix(option, ticketOption); ok {
			l.ticketCache = strings.EqualFold(value, "false")
		} else {
			others = append(others, option)
		}
	}
	l.options = strings.Join(others, "\n")
	return l
}

func (c *connectionConfig) setHiveLogin(l hiveLogin) {
	c.URLParams = editList(c.URLParams, hiveParameters, func(p *parameter) bool {
		switch hiveKey(p) {
		case "principal":
			return false
		case "auth": // the others contradict Kerberos, which the principal asks for
			return strings.EqualFold(strings.TrimSpace(p.value), "kerberos") == l.kerberos
		}
		return true
	})
	c.JavaOptions = nil
	if l.kerberos {
		if principal := strings.TrimSpace(l.principal); principal != "" {
			c.addHive("principal", principal)
		}
		if l.krb5 != "" {
			c.JavaOptions = append(c.JavaOptions, krb5Option+l.krb5)
		}
		if l.jaas != "" {
			c.JavaOptions = append(c.JavaOptions, jaasOption+l.jaas)
		}
		if l.ticketCache {
			c.JavaOptions = append(c.JavaOptions, ticketOption+"false")
		}
	}
	if l.options != "" {
		c.JavaOptions = append(c.JavaOptions, strings.Split(l.options, "\n")...)
	}
}

func (c *connectionConfig) addHive(name, value string) {
	list := parseParameters(c.URLParams, hiveParameters)
	list.entries = append(list.entries, parameter{key: name, value: value})
	if text, err := list.text(); err == nil {
		c.URLParams = text
	}
}

// impalaLDAP reports whether Impala gets the password. DBX's driver reads auth, and not
// the AuthMech of the JDBC driver, which mechanism tells of.
func (c *connectionConfig) impalaLDAP() (ldap, mechanism bool) {
	auth := hiveParameter(c.URLParams, "auth")
	return strings.EqualFold(auth, "ldap"), auth == "" && hiveParameter(c.URLParams, "authmech") == "3"
}

func (c *connectionConfig) setImpalaLDAP(on bool) {
	c.URLParams = editList(c.URLParams, hiveParameters, func(p *parameter) bool { return hiveKey(p) != "auth" && hiveKey(p) != "principal" })
	if on {
		c.addHive("auth", "LDAP")
	}
}

// Connections to anything with a JDBC driver.

// jdbcMode is a way a product with a JDBC driver is reached, with what it starts with.
type jdbcMode struct{ name, url, class, about string }

func jdbcModesOf(kind *connectionKind) []jdbcMode {
	switch kind.profile {
	case "dremio":
		return []jdbcMode{
			{"Legacy JDBC", "jdbc:dremio:direct=127.0.0.1:31010", "com.dremio.jdbc.Driver", ""},
			{"Arrow Flight SQL", "jdbc:arrow-flight-sql://127.0.0.1:32010", "org.apache.arrow.driver.jdbc.ArrowFlightJdbcDriver", ""},
		}
	case "phoenix":
		return []jdbcMode{
			{"Direct", "jdbc:phoenix:localhost", "org.apache.phoenix.jdbc.PhoenixDriver",
				"Connects directly to HBase. The default runtime targets Phoenix 5.2.1 with HBase 2.5; for other cluster versions, select a compatible Phoenix client and add hbase-site.xml when required."},
			{"Query Server", "jdbc:phoenix:thin:url=http://127.0.0.1:8765;serialization=PROTOBUF", "org.apache.phoenix.queryserver.client.Driver",
				"Connects over HTTP through a separately deployed Phoenix Query Server (PQS) using the Phoenix thin client."},
		}
	case "jdbcx":
		return []jdbcMode{{"", "jdbcx:", "io.github.jdbcx.WrappedDriver", ""}}
	}
	return nil
}

// jdbcMode is which of the modes the URL and the driver are of.
func (c *connectionConfig) jdbcMode(modes []jdbcMode) int {
	if len(modes) < 2 {
		return 0
	}
	url, class := strings.ToLower(strings.TrimSpace(c.ConnectionString)), strings.TrimSpace(c.DriverClass)
	switch {
	case strings.HasPrefix(url, "jdbc:phoenix:thin:"), strings.HasPrefix(url, "jdbc:arrow-flight-sql:"):
		return 1
	case url != "":
		return 0
	}
	return max(slices.IndexFunc(modes, func(m jdbcMode) bool { return strings.EqualFold(m.class, class) }), 0)
}

const jdbcxOption = "-Ddbx.jdbcx.allowHighPrivilegeExtensions="

func (c *connectionConfig) jdbcxPrivileged() bool {
	on := false
	for _, option := range c.JavaOptions {
		if value, ok := strings.CutPrefix(strings.TrimSpace(option), jdbcxOption); ok {
			on = strings.EqualFold(value, "true")
		}
	}
	return on
}

func (c *connectionConfig) setJDBCXPrivileged(on bool) {
	c.JavaOptions = slices.DeleteFunc(slices.Clone(c.JavaOptions), func(option string) bool { return strings.HasPrefix(strings.TrimSpace(option), jdbcxOption) })
	if on {
		c.JavaOptions = append(c.JavaOptions, jdbcxOption+"true")
	}
}

// completeDremio puts the parameters in the URL, which is all the driver gets, and takes
// the address out of it for the sidebar.
func (c *connectionConfig) completeDremio() {
	parsed, err := parseConnectionURL(c.ConnectionString, kindByProfile("dremio"))
	if err != nil || !parsed.kind.is("dremio") {
		return // the driver says what is wrong with it
	}
	legacy := c.jdbcMode(jdbcModesOf(kindByProfile("dremio"))) == 0
	separator, own := "&", parseParameters(parsed.params, queryParameters)
	if legacy {
		separator, own = ";", parseParameters(parsed.params, literalParameters)
	}
	c.Host, c.Port, c.Database = parsed.host, parsed.port, firstText(strings.TrimSpace(c.Database), parsed.database)
	c.Username, c.Password = firstText(c.Username, parsed.username), firstText(c.Password, parsed.password)
	has := func(name string) bool {
		return parsed.database != "" && strings.EqualFold(name, "schema") ||
			slices.ContainsFunc(own.entries, func(p parameter) bool { return strings.EqualFold(strings.TrimSpace(p.key), name) })
	}
	var added []string
	for _, part := range strings.FieldsFunc(c.URLParams, func(r rune) bool { return r == '&' || r == ';' }) {
		if name, _, _ := strings.Cut(part, "="); strings.TrimSpace(name) != "" && !has(strings.TrimSpace(name)) {
			added = append(added, strings.TrimSpace(part))
		}
	}
	if c.Database != "" && !has("schema") && !slices.ContainsFunc(added, func(part string) bool { _, ok := cutPrefix(part, "schema="); return ok }) {
		added = append(added, "schema="+c.Database)
	}
	c.URLParams = ""
	if len(added) == 0 {
		return
	}
	switch text := c.ConnectionString; {
	case strings.HasSuffix(text, separator) || strings.HasSuffix(text, "?"):
	case !legacy && !strings.Contains(text, "?"):
		c.ConnectionString += "?"
	default:
		c.ConnectionString += separator
	}
	c.ConnectionString += strings.Join(added, separator)
}
