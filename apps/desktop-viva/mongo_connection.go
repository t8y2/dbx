package main

import (
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/ui"
)

// The settings of a MongoDB connection, as in ConnectionDialog.vue. It is entered in
// fields, or as a connection string that says everything.

const (
	mongoOIDC   = "MONGODB-OIDC"
	mongoLegacy = "mongodb-legacy"

	mongoLegacyLabel = "MongoDB (Legacy)" // as the web client stores it
)

func (c *connectionConfig) useMongoDriver(profile, label string) {
	c.DriverProfile, c.DriverLabel = profile, label
}

// legacyMongo reports whether a server of long ago is spoken to by a driver of its own.
func (c *connectionConfig) legacyMongo() bool {
	return slices.Contains([]string{mongoLegacy, "mongodb_legacy", "legacy"}, c.DriverProfile)
}

var mongoMechanisms = options{
	{"", "Default"}, {"SCRAM-SHA-1", "SCRAM-SHA-1"}, {"SCRAM-SHA-256", "SCRAM-SHA-256"}, {mongoOIDC, mongoOIDC},
}

func (k *connectionKind) isMongo() bool { return k.isType("mongodb") }

// mongoOption is an option of the connection. MongoDB does not tell the case of their
// names apart.
func (c *connectionConfig) mongoOption(name string) string {
	for _, p := range parseParameters(c.URLParams, queryParameters).entries {
		if strings.EqualFold(p.key, name) {
			return p.value
		}
	}
	return ""
}

// setMongoOption changes an option, or removes it with an empty value. The driver refuses
// one that is there twice, also when only the case differs.
func (c *connectionConfig) setMongoOption(name, value string) {
	list := parseParameters(c.URLParams, queryParameters)
	list.entries = slices.DeleteFunc(list.entries, func(p parameter) bool { return strings.EqualFold(p.key, name) || p.blank })
	if value = strings.TrimSpace(value); value != "" {
		list.entries = append(list.entries, parameter{key: name, value: value})
	}
	if text, err := list.text(); err == nil {
		c.URLParams = text
	}
}

func (c *connectionConfig) mongoFlag(name string, fallback bool) bool {
	value := c.mongoOption(name)
	if value == "" {
		return fallback
	}
	return slices.Contains([]string{"true", "1", "yes"}, strings.ToLower(value))
}

func (c *connectionConfig) setMongoFlag(name string, on, fallback bool) {
	value := strconv.FormatBool(on)
	if on == fallback {
		value = ""
	}
	c.setMongoOption(name, value)
}

// mongoBrowserLogin reports whether the user logs in on a page of the browser.
func (c *connectionConfig) mongoBrowserLogin(byURL bool) bool {
	if !byURL {
		return strings.EqualFold(c.mongoOption("authMechanism"), mongoOIDC)
	}
	_, query, _ := strings.Cut(c.ConnectionString, "?")
	return strings.EqualFold((&connectionConfig{URLParams: query}).mongoOption("authMechanism"), mongoOIDC)
}

var atlasCluster = regexp.MustCompile(`^[a-z0-9-]+\.[a-z0-9-]+\.mongodb\.net\.?$`)

// namesCluster reports whether a host is the name of an Atlas cluster, which only a
// mongodb+srv URL finds.
func namesCluster(host string) bool {
	host = strings.ToLower(strings.TrimSpace(host))
	return atlasCluster.MatchString(host) && !strings.Contains(host, "-shard-")
}

var hostPort = regexp.MustCompile(`:\d+$`)

// mongoClusterURL is what the fields say as a mongodb+srv URL. That finds the members and
// turns TLS on by itself.
func (c connectionConfig) mongoClusterURL() string {
	for _, name := range []string{"directConnection", "tls", "ssl"} {
		c.setMongoOption(name, "")
	}
	if certificate := strings.TrimSpace(c.CACert); certificate != "" && c.mongoOption("tlsCAFile") == "" {
		c.setMongoOption("tlsCAFile", certificate)
	}
	login := escapeURL(strings.TrimSpace(c.Username))
	if login != "" {
		if !c.mongoBrowserLogin(false) {
			login += ":" + escapeURL(c.Password)
		}
		login += "@"
	}
	url := "mongodb+srv://" + login + hostPort.ReplaceAllString(strings.TrimSpace(c.Host), "") + "/" + escapeURL(strings.TrimSpace(c.Database))
	if params := strings.TrimPrefix(c.URLParams, "?"); params != "" {
		url += "?" + params
	}
	return url
}

var (
	mongoLogin   = regexp.MustCompile(`(?i)^(mongodb(?:\+srv)?://)(.+)@`)
	mongoAddress = regexp.MustCompile(`^(mongodb(?:\+srv)?)://(?:(.+)@)?([^/?]+)(/[^?]*)?(\?.*)?$`)
)

// escapeMongoLogin escapes what has to be in the login of a connection string, whether it
// was before or not.
func escapeMongoLogin(text string) string {
	text = strings.TrimSpace(text)
	found := mongoLogin.FindStringSubmatchIndex(text)
	if found == nil {
		return text
	}
	user, password, _ := strings.Cut(text[found[4]:found[5]], ":")
	login := escapeURL(unescapeURL(user))
	if password != "" {
		login += ":" + escapeURL(unescapeURL(password))
	}
	return text[:found[3]] + login + text[found[5]:]
}

// parseMongoURL reads a connection string, which is kept as it is: it can have what the
// fields do not.
func parseMongoURL(text string) (parsed connectionURL, ok bool) {
	found := mongoAddress.FindStringSubmatch(text)
	if found == nil {
		return parsed, false
	}
	kind := kindByProfile("mongodb")
	parsed = connectionURL{kind: kind, port: kind.port, ssl: found[1] == "mongodb+srv", connectionString: escapeMongoLogin(text)}
	user, password, _ := strings.Cut(found[2], ":")
	parsed.username, parsed.password = unescapeURL(user), unescapeURL(password)
	parsed.database, parsed.params = unescapeURL(strings.TrimPrefix(found[4], "/")), strings.TrimPrefix(found[5], "?")
	parsed.host = found[3]
	if !strings.Contains(parsed.host, ",") && parsed.address(found[3]) != nil {
		return parsed, false
	}
	return parsed, true
}

// completeMongo takes out what the way the connection is entered does not use.
func (c *connectionConfig) completeMongo(byURL bool) {
	if byURL {
		c.ConnectionString = escapeMongoLogin(c.ConnectionString)
	} else {
		c.ConnectionString = ""
	}
	if c.mongoBrowserLogin(byURL) {
		c.Password = ""
	}
	c.CACert = strings.TrimSpace(c.CACert)
	if !c.SSL {
		c.CACert = ""
		c.setMongoOption("tlsAllowInvalidCertificates", "")
		c.setMongoOption("tlsAllowInvalidHostnames", "")
	}
	if !c.SSL || c.CACert != "" {
		c.setMongoOption("tlsCAFile", "")
	}
}

func (d *connectionDialog) declareMongo() {
	config, grid := &d.config, basicGrid
	legacy := ""
	if config.legacyMongo() {
		legacy = mongoLegacy
	}
	grid.row(tr("Driver"), func() {
		chosen := choices(legacy, "Use Legacy for older MongoDB servers, especially versions below 4.2. If authentication fails and the user was created in admin, set Auth DB to admin.", options{{"", tr("Auto")}, {mongoLegacy, tr("Legacy")}})
		switch {
		case chosen == legacy:
		case chosen == "":
			config.useMongoDriver(d.kind.storedProfile(), d.kind.driverLabel())
		default:
			config.useMongoDriver(mongoLegacy, mongoLegacyLabel)
		}
	})
	const browserLogin = "Authentication opens in your system browser. No database password is required."
	grid.row(tr("Connection Mode"), func() {
		ui.Row().Gap(8).Children(func() {
			for _, mode := range []struct {
				byURL bool
				label string
			}{{false, "Form"}, {true, "URL"}} {
				ui.Key(mode.label)
				if choiceButton(tr(mode.label), d.byURL == mode.byURL).Clicked() {
					d.byURL = mode.byURL
				}
			}
		})
	})
	if d.byURL {
		grid.tall("URL", func() {
			ui.TextArea(&config.ConnectionString, tr("Connection string"), tr("mongodb+srv://user:pass@cluster.mongodb.net/mydb")).FillWidth().Height(80)
			if config.mongoBrowserLogin(true) {
				hint(tr(browserLogin))
			}
		})
		return
	}
	grid.row(tr("Host"), func() {
		ui.Row().FillWidth().Gap(16).Children(func() {
			ui.TextField(&config.Host, tr("Host"), "").Basis(0).Grow(2.11)
			d.number("port", "Port", &config.Port).Basis(0).Grow(1)
		})
	})
	if namesCluster(config.Host) {
		grid.row("", func() {
			ui.Column().FillWidth().Gap(8).Items(ui.Start).Children(func() {
				hint(tr("This looks like a MongoDB Atlas cluster name, which only has SRV DNS records and cannot be reached as host:port."))
				if compactButton("Use mongodb+srv:// URL", nil).Clicked() {
					config.ConnectionString, d.byURL = config.mongoClusterURL(), true
				}
			})
		})
	}
	grid.row("", func() {
		ui.Row().Gap(8).Items(ui.Center).Children(func() {
			on := ui.Checkbox(&config.SSL, tr("Enable encrypted connection")).Size(14, 14)
			ui.Text(tr("Enable encrypted connection")).FontSize(14).Color(ink).LabelFor(on.N().ID)
		})
	})
	if config.SSL {
		d.declareMongoTLS()
	}
	mechanism := config.mongoOption("authMechanism")
	browser := config.mongoBrowserLogin(false)
	grid.row(trIn("connection.user", "User"), func() { lineField(&config.Username, "User", "") })
	if !browser {
		grid.row(tr("Password"), func() { d.secret(&config.Password, "Password", "") })
		d.declareSavePassword()
	}
	grid.row(tr("Default DB"), func() { lineField(&config.Database, "Default DB", tr("Optional")) })
	grid.row(tr("Auth DB"), func() {
		source, placeholder := config.mongoOption("authSource"), "Optional, often admin"
		if browser {
			placeholder = "$external"
		}
		before := source
		lineField(&source, "Auth DB", tr(placeholder)).Disabled(browser)
		if source != before {
			config.setMongoOption("authSource", source)
		}
	})
	grid.row(tr("Auth Mechanism"), func() {
		chosen, box := choose("Auth Mechanism", mechanism, mongoMechanisms.called("", tr("Default")))
		box.FillWidth()
		if chosen == mechanism {
			return
		}
		config.setMongoOption("authMechanism", chosen)
		if chosen == mongoOIDC {
			config.Password = ""
			config.setMongoOption("authSource", "$external")
		} else if browser && config.mongoOption("authSource") == "$external" {
			config.setMongoOption("authSource", "")
		}
	})
	if browser {
		grid.row("", func() { hint(tr(browserLogin)) })
	}
	grid.row(tr("URL Params"), func() { lineField(&config.URLParams, "URL Params", "replicaSet=rs0&authSource=admin") })
}

func (d *connectionDialog) declareMongoTLS() {
	config, grid := &d.config, basicGrid
	flag := func(label, about, name string, fallback bool) {
		grid.tall(label, func() {
			on := config.mongoFlag(name, fallback)
			if checkRow(&on, label, about).Changed() {
				config.setMongoFlag(name, on, fallback)
				if name == "tlsAllowInvalidCertificates" {
					config.setMongoOption("tlsAllowInvalidHostnames", "")
				}
			}
		})
	}
	flag("Disable TLS certificate verification", "Maps to tlsAllowInvalidCertificates=true and disables all certificate validation, not just hostname checks. This increases MITM risk. Commonly required for AWS DocumentDB over an SSH tunnel.",
		"tlsAllowInvalidCertificates", false)
	flag("Retry writes", "Maps to retryWrites. Disable for AWS DocumentDB, which does not support retryable writes.", "retryWrites", true)
	grid.row(tr("CA Certificate"), func() { d.path(&config.CACert, "CA Certificate", "Optional, e.g. ~/.yandex/RootCA.crt", true) })
}

var unreachableHost = regexp.MustCompile(`Address:\s*([^\s,:]+):\d+`)
var failedLookup = regexp.MustCompile(`(?i)os error 11001|no such host is known|failed to lookup address|nodename nor servname|name or service not known`)

// mongoAdvice is what the user can do about an error of the driver, or "".
func mongoAdvice(message string) string {
	has := func(text string) bool { return strings.Contains(message, text) }
	host := ""
	if found := unreachableHost.FindStringSubmatch(message); found != nil && failedLookup.MatchString(message) {
		host = found[1]
	}
	switch {
	case strings.Contains(strings.ToLower(message), "tlsallowinvalidhostnames is an invalid option"):
		return tr("DBX uses the Rust MongoDB driver (rustls), which does not accept tlsAllowInvalidHostnames in the connection string. Use tlsAllowInvalidCertificates=true instead. This is commonly required for AWS DocumentDB over an SSH tunnel because the local endpoint is 127.0.0.1 while the server certificate is issued for the DocumentDB hostname.")
	case has(`certificate not valid for name "127.0.0.1"`), has("invalid peer certificate") && has("127.0.0.1") && has("docdb"):
		return tr("TLS hostname verification failed because the SSH tunnel connects to 127.0.0.1, but the DocumentDB certificate is issued for the cluster hostname. Add tlsAllowInvalidCertificates=true to URL params. Keep tlsCAFile configured so the certificate chain is still trusted when possible.")
	case has("cannot specify multiple seeds with directConnection=true"):
		return tr("MongoDB directConnection=true can only be used with a single host. Remove directConnection=true when using a multi-host replica set URL, or keep only one reachable host if you need a direct connection.")
	case has("no records found") && has("_mongodb._tcp."):
		return tr("MongoDB SRV URLs require a DNS hostname with SRV records. For an IP address or normal host:port endpoint, use mongodb://host:port instead of mongodb+srv://host.")
	case namesCluster(host):
		return trf("%s looks like a MongoDB Atlas cluster name, which only has SRV DNS records. Switch to URL mode and connect with mongodb+srv://%s instead of host:port.", host, host)
	case has("ReplicaSetNoPrimary") && has("127.0.0.1:27017"):
		return tr("The replica set is advertising 127.0.0.1:27017, which points back to this app machine instead of the MongoDB server. Add directConnection=true for a single reachable endpoint, or reconfigure the replica set members to advertise addresses reachable from this app.")
	case has("must be URL encoded"), has("cannot contain unescaped %"):
		return tr("MongoDB URL mode requires reserved characters in usernames and passwords to be percent-encoded. For example, @ becomes %40, # becomes %23, / becomes %2F, : becomes %3A, and % becomes %25.")
	case has("not authorized") && has("listDatabases"):
		return tr("This MongoDB user can authenticate but does not have permission to run listDatabases on admin. Grant listDatabases/cluster monitor privileges, or set a specific default database that the user can access.")
	}
	return ""
}
