package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"slices"
	"strconv"
	"strings"
)

// The web client's limits on how long a manual transaction may be idle.
const leastTransactionTimeout, mostTransactionTimeout = 30, 86400

// connectionConfig is a connection as its dialog edits it, with the names the core
// stores. The core puts it over the saved one, which keeps everything that is not here.
// It holds passwords: do not log it.
type connectionConfig struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	Note          string `json:"note"`
	NotesFile     string `json:"docs_notes_path"` // of the documentation of its databases
	DatabaseType  string `json:"db_type"`
	DriverProfile string `json:"driver_profile"`
	DriverLabel   string `json:"driver_label"`
	URLParams     string `json:"url_params"`
	Host          string `json:"host"`
	Port          int    `json:"port"`
	Username      string `json:"username"`
	Password      string `json:"password"`
	SavePassword  bool   `json:"save_password"`
	Database      string `json:"database"`
	Color         string `json:"color"`

	// ConnectionString is what the driver gets in place of the address, where it has one.
	ConnectionString string          `json:"connection_string"`
	OracleType       string          `json:"oracle_connection_type"`
	SysDBA           bool            `json:"sysdba"`
	GBaseServer      string          `json:"gbase_server"`
	InformixServer   string          `json:"informix_server"`
	DriverClass      string          `json:"jdbc_driver_class"`
	DriverPaths      []string        `json:"jdbc_driver_paths"`
	JavaOptions      []string        `json:"agent_java_options"`
	InitScript       string          `json:"init_script"`
	External         json.RawMessage `json:"external_config"` // what only one type has

	// Which plugin it is of, and what only the plugin knows and must stay secret.
	PluginID     string            `json:"plugin_id,omitempty"`
	Provider     string            `json:"plugin_connection_provider,omitempty"`
	ProviderType string            `json:"plugin_connection_type,omitempty"`
	Secrets      map[string]string `json:"connection_secrets,omitzero"`

	// Info is what the server said about itself when the connection was last tested.
	Info *databaseInfo `json:"database_info"`

	Layers []transportLayer `json:"transport_layers"`

	ConnectTimeout int `json:"connect_timeout_secs"`
	QueryTimeout   int `json:"query_timeout_secs"`
	WriteTimeout   int `json:"write_timeout_secs"`
	IdleDisconnect int `json:"idle_disconnect_secs"`
	Keepalive      int `json:"keepalive_interval_secs"`

	ConnectionLimit    int `json:"mysql_connection_limit"`
	IdleTimeout        int `json:"idle_timeout_secs"`
	TransactionTimeout int `json:"manual_transaction_timeout_secs"`

	SSL           bool   `json:"ssl"`
	CACert        string `json:"ca_cert_path"`
	EtcdEndpoints string `json:"etcd_endpoints"`
	ClientCert    string `json:"client_cert_path"`
	ClientKey     string `json:"client_key_path"`

	ReadOnly            bool     `json:"read_only"`
	Production          bool     `json:"is_production"`
	ProductionDatabases []string `json:"production_databases"`
	BadgeScope          string   `json:"production_badge_scope"`

	VisibleDatabases []string            `json:"visible_databases"`
	VisiblePatterns  []string            `json:"visible_database_patterns"`
	VisibleSchemas   map[string][]string `json:"visible_schemas"`
	ShowSystem       bool                `json:"show_system_schemas"`
	ShowUsers        *bool               `json:"show_user_admin"` // nil when they are
	ShowLinks        *bool               `json:"show_database_links"`
	LoadsAll         bool                `json:"sidebar_auto_load_all_tables"`
	Watermark        *watermark          `json:"watermark"`

	redisSettings
}

// transportLayer is a step on the way to the server. Its type decides which of the
// fields count, and the core ignores the others.
type transportLayer struct {
	Type      string `json:"type"`
	ID        string `json:"id"`
	Name      string `json:"name"`
	Enabled   bool   `json:"enabled"`
	ProfileID string `json:"profile_id"`

	Host     string `json:"host"`
	Port     int    `json:"port"`
	Password string `json:"password"`

	User             string `json:"user"`
	KeyPath          string `json:"key_path"`
	KeyPassphrase    string `json:"key_passphrase"`
	ConnectTimeout   int    `json:"connect_timeout_secs"`
	ExposeLAN        bool   `json:"expose_lan"`
	LocalPort        *int   `json:"local_port"`
	UseAgent         bool   `json:"use_ssh_agent"`
	AgentSocket      string `json:"ssh_agent_sock_path"`
	AgentFingerprint string `json:"ssh_agent_key_fingerprint"`
	AuthMethod       string `json:"auth_method"`
	AllowExecChannel bool   `json:"allow_exec_channel_proxy"`
	ProxyCommand     string `json:"proxy_command"`

	ProxyType  string  `json:"proxy_type"`
	Username   string  `json:"username"`
	TestTarget *string `json:"test_target,omitempty"`

	URL      string `json:"url"`
	Token    string `json:"token"`
	Protocol string `json:"protocol"`
}

const (
	sshLayer   = "ssh"
	proxyLayer = "proxy"
	httpLayer  = "http_tunnel"
)

func newLayer(kind string) transportLayer {
	layer := transportLayer{
		Type: kind, ID: randomID(), Enabled: true, User: "root", AuthMethod: "password", ProxyType: "socks5",
		Protocol: "dbx_tcp", ConnectTimeout: 5,
	}
	switch kind {
	case sshLayer:
		layer.Port = 22
	case proxyLayer:
		layer.Port = 1080
	case httpLayer:
		layer.ConnectTimeout = 10
	}
	return layer
}

func newConfig(kind *connectionKind) connectionConfig {
	config := connectionConfig{
		ID: randomID(), SavePassword: true, Host: "127.0.0.1", IdleTimeout: 60, TransactionTimeout: 300, BadgeScope: "database",
		// They are replaced by the global ones, which a new connection follows.
		ConnectTimeout: 10, QueryTimeout: 60, Keepalive: 30,
	}
	config.become(kind)
	return config
}

// become makes a new connection one of another kind, with what is usual for that.
func (c *connectionConfig) become(kind *connectionKind) {
	c.DatabaseType, c.DriverProfile, c.DriverLabel = kind.databaseType, kind.storedProfile(), kind.driverLabel()
	if kind.customName() {
		c.DriverLabel = "" // the user gives it
	}
	c.Port, c.Username, c.URLParams = kind.port, kind.user, kind.usualParameters()
	c.ConnectionString, c.OracleType, c.SysDBA, c.GBaseServer, c.InformixServer = "", "", false, "", ""
	c.DriverClass, c.DriverPaths, c.JavaOptions, c.InitScript, c.External = "", nil, nil, "", nil
	c.PluginID, c.Provider, c.ProviderType, c.Secrets = "", "", "", nil
	c.redisSettings.reset(kind)
	switch {
	case kind.isType("h2"):
		c.Host, c.Port = "", 0 // a file, until the user wants a server
	case kind.isType("jdbc"):
		c.Host, c.Port = "", 0
		if modes := jdbcModesOf(kind); modes != nil {
			c.ConnectionString, c.DriverClass = modes[0].url, modes[0].class
		}
	case kind.is("bigquery"):
		c.Host = "https://www.googleapis.com/bigquery/v2"
	case kind.isType(dynamoStore):
		c.Host, c.Database, c.SSL = dynamoHost, dynamoRegion, true
	case kind.isFile() || kind.isType("turso", "spanner", "salesforce", "cloudflare-d1", pluginDatabase):
		c.Host = ""
	case c.Host == "":
		c.Host = "127.0.0.1"
	}
}

// MarshalJSON writes a connection for DBX core, which takes no null for a list.
func (c connectionConfig) MarshalJSON() ([]byte, error) {
	type plain connectionConfig
	if c.Layers == nil {
		c.Layers = []transportLayer{}
	}
	for _, list := range []*[]string{&c.DriverPaths, &c.JavaOptions, &c.ProductionDatabases} {
		if *list == nil {
			*list = []string{}
		}
	}
	return json.Marshal(plain(c))
}

// decodeConfig reads a stored connection.
func decodeConfig(stored json.RawMessage) (config connectionConfig, err error) {
	config.KeySeparator = defaultKeySeparator // which is not stored
	if err = json.Unmarshal(stored, &config); err != nil {
		return config, err
	}
	if config.BadgeScope == "" {
		config.BadgeScope = "database"
	}
	for i := range config.Layers {
		layer := &config.Layers[i]
		if layer.Type == sshLayer && layer.AuthMethod == "" {
			layer.AuthMethod = layer.inferredAuth()
		}
	}
	return config, nil
}

// inferredAuth is how a layer from before auth_method logs in.
func (l *transportLayer) inferredAuth() string {
	switch {
	case strings.TrimSpace(l.KeyPath) != "":
		return "key"
	case l.Password != "":
		return "password"
	case l.UseAgent:
		return "agent"
	}
	return "none"
}

// logInWith changes how a layer logs in, and drops what the new way does not use.
func (l *transportLayer) logInWith(method string) {
	l.AuthMethod, l.UseAgent = method, method == "agent"
	if method != "password" && method != "key+password" {
		l.Password = ""
	}
	if method != "key" && method != "key+password" {
		l.KeyPath, l.KeyPassphrase = "", ""
	}
}

func (l *transportLayer) defaultName(index int) string {
	switch l.Type {
	case proxyLayer:
		return trf("Proxy %d", index+1)
	case httpLayer:
		return trf("HTTP Tunnel %d", index+1)
	}
	return trf("Layer %d", index+1)
}

func (l *transportLayer) target() string {
	if l.Type == httpLayer {
		return strings.TrimSpace(l.URL)
	}
	return strings.TrimSpace(l.Host)
}

// displayName is what a layer is called in the path to the server.
func (l *transportLayer) displayName(index int, profiles []transportLayer) string {
	name := strings.TrimSpace(l.Name)
	if l.ProfileID != "" {
		if profile := profileByID(profiles, l.ProfileID); profile != nil {
			return firstText(strings.TrimSpace(profile.Name), profile.summary(), profile.defaultName(index))
		}
		return firstText(name, tr("Missing tunnel profile"))
	}
	return firstText(name, l.target(), l.defaultName(index))
}

func firstText(texts ...string) string {
	for _, text := range texts {
		if text != "" {
			return text
		}
	}
	return ""
}

func profileByID(profiles []transportLayer, id string) *transportLayer {
	i := slices.IndexFunc(profiles, func(p transportLayer) bool { return p.ID == id })
	if i < 0 {
		return nil
	}
	return &profiles[i]
}

// summary is where a tunnel profile goes.
func (l *transportLayer) summary() string {
	switch {
	case l.Type == httpLayer:
		return l.URL
	case l.Host == "":
		return ""
	case l.Type == proxyLayer:
		return fmt.Sprintf("%s://%s:%d", l.ProxyType, l.Host, l.Port)
	case l.User != "":
		return fmt.Sprintf("%s@%s:%d", l.User, l.Host, l.Port)
	}
	return fmt.Sprintf("%s:%d", l.Host, l.Port)
}

// route is the path to the server, from step to step.
func (c *connectionConfig) route(profiles []transportLayer) []string {
	route := []string{"DBX"}
	n := 0
	for _, layer := range c.Layers {
		if layer.Enabled {
			route = append(route, layer.displayName(n, profiles))
			n++
		}
	}
	return append(route, firstText(c.Host, tr("Database")))
}

// complete checks a connection and gives it what the web client makes up for it.
func (c *connectionConfig) complete() error {
	kind := kindOf(c.DatabaseType, c.DriverProfile)
	if c.DriverLabel = strings.TrimSpace(c.DriverLabel); c.DriverLabel == "" && kind != nil {
		c.DriverLabel = kind.driverLabel()
	}
	if strings.TrimSpace(c.Name) == "" {
		c.Name = c.DriverLabel + "_" + strconv.FormatInt(36*36*36+rand.Int64N(35*36*36*36), 36)
	}
	c.Note, c.NotesFile = strings.TrimSpace(c.Note), strings.TrimSpace(c.NotesFile)
	c.ConnectionLimit = min(max(c.ConnectionLimit, 0), 100)
	c.IdleTimeout = min(max(c.IdleTimeout, 0), 3600)
	if c.TransactionTimeout <= 0 {
		c.TransactionTimeout = 300
	}
	c.TransactionTimeout = min(max(c.TransactionTimeout, leastTransactionTimeout), mostTransactionTimeout)
	if kind != nil && kind.singleDatabase() && len(c.ProductionDatabases) > 0 {
		c.Production, c.ProductionDatabases = true, []string{}
	}
	if problem := c.dataCharsetProblem(); problem != "" {
		return errors.New(problem)
	}
	if c.DatabaseType == "manticoresearch" {
		c.URLParams = ""
	}
	if kind != nil {
		if err := c.completeDriver(kind); err != nil {
			return err
		}
	}
	if err := errors.Join(c.completeRedis(), c.completeNacos(), c.completeConsul()); err != nil {
		return err
	}
	if problem := c.fileRouteProblem(); problem != "" {
		return errors.New(problem)
	}
	last := -1
	for i, layer := range c.Layers {
		if layer.Enabled {
			last = i
		}
	}
	for i := range c.Layers {
		layer := &c.Layers[i]
		if !layer.Enabled || layer.ProfileID != "" {
			continue // a profile has the settings, and what is off is not used
		}
		if problem := layer.problem(i, i == last, c.DatabaseType); problem != "" {
			return fmt.Errorf("%s: %s", firstText(strings.TrimSpace(layer.Name), layer.defaultName(i)), problem)
		}
	}
	return nil
}

func (l *transportLayer) problem(index int, last bool, databaseType string) string {
	timeout := l.ConnectTimeout < 1 || l.ConnectTimeout > 300
	if l.Type == httpLayer {
		switch {
		case index != 0:
			return tr("HTTP tunnel must be the first tunnel / proxy layer")
		case strings.TrimSpace(l.URL) == "":
			return tr("tunnel script URL is required")
		case timeout:
			return tr("HTTP tunnel timeout must be between 1 and 300 seconds")
		}
		return ""
	}
	switch {
	case strings.TrimSpace(l.Host) == "":
		return tr("SSH host is required")
	case l.Port < 1 || l.Port > 65535:
		return tr("SSH port must be between 1 and 65535")
	}
	if l.Type != sshLayer {
		return ""
	}
	l.User = firstText(strings.TrimSpace(l.User), "root")
	switch {
	case timeout:
		return tr("SSH timeout must be between 1 and 300 seconds")
	case l.LocalPort == nil:
	case *l.LocalPort < 1 || *l.LocalPort > 65535:
		return tr("Local port must be between 1 and 65535")
	case !last:
		return tr("Local port only applies to the last enabled layer")
	case databaseType == "clickhouse" || databaseType == "turso":
		return tr("Local port is not supported for this connection type")
	}
	return ""
}

// What the TLS tab edits is in the parameters, which the user can edit as text too.

func (c *connectionConfig) mysqlTLS() string {
	if c.mysqlServerName() != "" {
		return "verify_identity"
	}
	yes := func(name string) bool {
		return slices.Contains([]string{"true", "1", "yes", "on"}, strings.ToLower(queryParameter(c.URLParams, name)))
	}
	switch strings.Replace(strings.ToLower(queryParameter(c.URLParams, "ssl-mode", "sslmode")), "-", "_", 1) {
	case "disabled", "disable":
		return "disabled"
	case "preferred", "prefer":
		return "preferred"
	case "required", "require":
		return "required"
	case "verify_ca":
		return "verify_ca"
	case "verify_identity":
		return "verify_identity"
	}
	use := strings.ToLower(queryParameter(c.URLParams, "useSSL"))
	switch {
	case yes("verifyServerCertificate") && (yes("useSSL") || yes("requireSSL")):
		return "verify_ca"
	case yes("requireSSL"):
		return "required"
	case slices.Contains([]string{"false", "0", "no", "off"}, use):
		return "disabled"
	case yes("useSSL"):
		return "preferred"
	case !c.SSL && queryParameter(c.URLParams, "require_ssl") != "true":
		return "disabled"
	case queryParameter(c.URLParams, "verify_identity") == "true":
		return "verify_identity"
	case queryParameter(c.URLParams, "verify_ca") == "true":
		return "verify_ca"
	}
	return "required"
}

func (c *connectionConfig) setMySQLTLS(mode string) {
	c.SSL = mode != "preferred" && mode != "disabled"
	params := c.URLParams
	for _, name := range []string{"ssl-mode", "sslmode", "sslMode", "require_ssl", "verify_ca", "verify_identity", "useSSL", "requireSSL", "verifyServerCertificate"} {
		params = setQueryParameter(params, name, "")
	}
	if !c.SSL {
		c.URLParams = setQueryParameter(params, "ssl-mode", mode)
		return
	}
	params = setQueryParameter(params, "require_ssl", "true")
	params = setQueryParameter(params, "verify_ca", strconv.FormatBool(mode != "required"))
	c.URLParams = setQueryParameter(params, "verify_identity", strconv.FormatBool(mode == "verify_identity"))
}

// mysqlServerName is the name to verify in place of the host. With one the mode is given.
func (c *connectionConfig) mysqlServerName() string {
	for _, p := range parseParameters(c.URLParams, queryParameters).entries {
		if strings.EqualFold(p.key, "tlsServerName") {
			return strings.TrimSpace(p.value)
		}
	}
	return ""
}

func (c *connectionConfig) postgresTLS() string {
	switch mode := strings.ToLower(strings.TrimSpace(queryParameter(c.URLParams, "sslmode"))); mode {
	case "disable", "prefer", "require", "verify-ca", "verify-full":
		return mode
	case "verify_identity", "verify-identity":
		return "verify-full"
	}
	if c.SSL {
		return "require"
	}
	return "prefer"
}

func (c *connectionConfig) setPostgresTLS(mode string) {
	c.SSL = mode != "disable"
	c.URLParams = setQueryParameter(c.URLParams, "sslmode", mode)
}

// boolParameter is a switch that is kept in the parameters.
func (c *connectionConfig) boolParameter(names ...string) bool {
	return slices.Contains([]string{"1", "true", "yes", "on"}, strings.ToLower(queryParameter(c.URLParams, names...)))
}

// sqliteExtensions are the extensions to load, one on a line.
func (c *connectionConfig) sqliteExtensions() string {
	var paths []string
	for _, p := range parseParameters(c.URLParams, queryParameters).entries {
		if p.key == "sqlite_extension" {
			paths = append(paths, p.value)
		}
	}
	return strings.Join(paths, "\n")
}

func (c *connectionConfig) setSQLiteExtensions(lines string) {
	list := parseParameters(setQueryParameter(c.URLParams, "sqlite_extension", ""), queryParameters)
	for line := range strings.Lines(lines) {
		if path := strings.TrimSpace(line); path != "" {
			list.entries = append(list.entries, parameter{key: "sqlite_extension", value: path})
		}
	}
	if text, err := list.text(); err == nil {
		c.URLParams = text
	}
}

// randomID is a version 4 UUID, as the other clients name connections. It is a name and
// not a secret.
func randomID() string {
	const hex = "0123456789abcdef"
	id := []byte("xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx")
	for i, c := range id {
		switch c {
		case 'x':
			id[i] = hex[rand.IntN(16)]
		case 'y':
			id[i] = hex[8+rand.IntN(4)]
		}
	}
	return string(id)
}
