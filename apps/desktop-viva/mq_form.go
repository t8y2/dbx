package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"github.com/vivaui/viva/ui"
)

// The settings of a connection to a message queue, as in ConnectionDialog.vue. All of them
// are stored in the external configuration of the connection.

const (
	kafkaQueue  = "kafka"
	rocketQueue = "rocketmq"
	rabbitQueue = "rabbitmq"
	pulsarQueue = "pulsar"

	mqNoAuth       = "none"
	mqBasicAuth    = "basic"
	mqTokenAuth    = "token"
	mqKeyAuth      = "apiKey"
	mqOAuth        = "oauth2"
	mqKerberosAuth = "kerberos" // stored as none, with the login among the properties of Kafka

	kafkaByServers   = "bootstrap"
	kafkaByZooKeeper = "zookeeper"

	rocketRemoting = "remoting"
	rocketProxied  = "proxy"
)

var (
	mqSecurityProtocols = words{{"", "Auto"}, {"PLAINTEXT", "PLAINTEXT"}, {"SSL", "SSL"}, {"SASL_PLAINTEXT", "SASL_PLAINTEXT"}, {"SASL_SSL", "SASL_SSL"}}
	mqMechanisms        = options{{"PLAIN", "PLAIN"}, {"SCRAM-SHA-256", "SCRAM-SHA-256"}, {"SCRAM-SHA-512", "SCRAM-SHA-512"}}
	mqSigningModes      = words{{"", "Not configured"}, {"hs256", "HS256 SECRET"}, {"rs256", "RS256 PRIVATE"}}
	mqPulsarVersions    = options{{"", "Auto detect"}, {"3.1.x", "Apache Pulsar 3.1.x"}}
	rocketModes         = options{{rocketRemoting, "Remoting"}, {rocketProxied, "Proxy (gRPC)"}}
)

func (o options) offers(value string) bool {
	return slices.ContainsFunc(o, func(option struct{ value, name string }) bool { return option.value == value })
}

func (k *connectionKind) isMq() bool { return k.isType("mq") }

// mqConfig is the configuration as the core reads it.
type mqConfig struct {
	System         string         `json:"systemKind"`
	AdminURL       string         `json:"adminUrl"`
	Auth           mqAuth         `json:"auth"`
	ManagementAuth *mqLogin       `json:"managementAuth,omitempty"`
	SkipVerify     bool           `json:"tlsSkipVerify,omitempty"`
	TLS            *mqTLS         `json:"tls,omitempty"`
	PinnedVersion  string         `json:"pinnedVersion,omitempty"`
	TokenSigning   *mqSigning     `json:"tokenSigning,omitempty"`
	Extra          map[string]any `json:"extra,omitempty"`
}

type mqAuth struct {
	Kind         string `json:"kind"`
	Token        string `json:"token"`
	Username     string `json:"username"`
	Password     string `json:"password"`
	Header       string `json:"header"`
	Value        string `json:"value"`
	IssuerURL    string `json:"issuerUrl"`
	ClientID     string `json:"clientId"`
	ClientSecret string `json:"clientSecret"`
	Audience     string `json:"audience"`
	Scope        string `json:"scope"`
}

// MarshalJSON writes the fields of the kind of login, of which the core wants all, also
// those that are empty.
func (a mqAuth) MarshalJSON() ([]byte, error) {
	fields := map[string]string{"kind": a.Kind}
	switch a.Kind {
	case mqTokenAuth:
		fields["token"] = a.Token
	case mqBasicAuth:
		fields["username"], fields["password"] = a.Username, a.Password
	case mqKeyAuth:
		fields["header"], fields["value"] = a.Header, a.Value
	case mqOAuth:
		fields["issuerUrl"], fields["clientId"], fields["clientSecret"] = a.IssuerURL, a.ClientID, a.ClientSecret
		if a.Audience != "" {
			fields["audience"] = a.Audience
		}
		if a.Scope != "" {
			fields["scope"] = a.Scope
		}
	}
	return json.Marshal(fields)
}

type mqLogin struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

type mqTLS struct {
	CA   string `json:"ca_cert_path"`
	Cert string `json:"client_cert_path"`
	Key  string `json:"client_key_path"`
}

type mqSigning struct {
	Algorithm string `json:"algorithm"`
	Key       string `json:"key"`
}

// mqSettings are the fields of the form. They hold passwords: do not log them.
type mqSettings struct {
	system   string
	admin    string
	authKind string
	auth     mqAuth // the fields of every kind of login, without the kind
	skip     bool   // the check of certificates

	// Kafka
	source       string
	servers      string
	oneAddress   bool // the brokers are reached at the address of the first
	zooKeeper    string
	protocol     string
	mechanism    string
	principal    string
	keytab       string
	service      string
	krb5         string
	tls          mqTLS
	ownsCert     bool
	mode         string // RocketMQ
	proxy        string
	proxyTLS     bool
	manages      bool
	nameServers  string
	cluster      string
	addresses    string // RabbitMQ
	virtualHost  string
	managesApart bool
	management   mqLogin
	version      string // Pulsar
	signing      string
	signingKey   string
}

// begin fills the form in from a stored configuration, or for a new connection.
func (s *mqSettings) begin(kind *connectionKind, stored json.RawMessage) {
	var config mqConfig
	_ = json.Unmarshal(stored, &config) // what cannot be read is entered again
	extra := config.Extra
	text := func(names ...string) string {
		for _, name := range names {
			if value, _ := extra[name].(string); value != "" {
				return value
			}
		}
		return ""
	}
	flag := func(name string, fallback bool) bool {
		if value, ok := extra[name].(bool); ok {
			return value
		}
		return fallback
	}
	properties, _ := extra["properties"].(map[string]any)
	property := func(name string) string {
		value, _ := properties[name].(string)
		return value
	}
	*s = mqSettings{
		system: firstText(config.System, kind.profile), admin: strings.TrimSpace(config.AdminURL),
		authKind: firstText(config.Auth.Kind, mqNoAuth), auth: config.Auth, skip: config.SkipVerify,
		source: firstText(text("connectionSource"), kafkaByServers), servers: firstText(text("bootstrapServers"), "127.0.0.1:9092"),
		oneAddress: flag("useBootstrapForBrokers", false), zooKeeper: text("zookeeperServers"),
		protocol: text("securityProtocol"), mechanism: firstText(text("saslMechanism"), "PLAIN"),
		principal: jaasValue(property("sasl.jaas.config"), "principal"), keytab: jaasValue(property("sasl.jaas.config"), "keyTab"),
		service: firstText(property("sasl.kerberos.service.name"), "kafka"), krb5: property("java.security.krb5.conf"),
		mode: firstText(text("connectionMode"), rocketRemoting), proxy: text("proxyEndpoint"), proxyTLS: flag("proxyTls", true),
		manages: flag("managementEnabled", false), nameServers: text("namesrvAddr", "namesrv_addr"), cluster: text("clusterName", "cluster_name"),
		addresses: firstText(text("addresses"), "127.0.0.1:5672"), virtualHost: firstText(text("virtualHost"), "/"),
	}
	if text("bootstrapServers") == "" && s.zooKeeper != "" {
		s.source = kafkaByZooKeeper
	}
	if s.system == pulsarQueue && s.admin == "" {
		s.admin = "http://127.0.0.1:8080"
	}
	if s.system == rocketQueue && stored == nil {
		s.nameServers = "127.0.0.1:9876"
	}
	s.auth.Kind, s.auth.Header = "", firstText(s.auth.Header, "Authorization")
	switch {
	case s.system == kafkaQueue && strings.EqualFold(s.mechanism, "GSSAPI") && strings.Contains(property("sasl.jaas.config"), "Krb5LoginModule"):
		s.authKind = mqKerberosAuth
	case s.system != pulsarQueue && s.authKind != mqBasicAuth:
		s.authKind = mqNoAuth
	}
	if strings.EqualFold(s.mechanism, "GSSAPI") {
		s.mechanism = "PLAIN" // what a password is sent with
	}
	if config.TLS != nil {
		s.tls = *config.TLS
		s.ownsCert = strings.TrimSpace(s.tls.Cert+s.tls.Key) != ""
	}
	if config.ManagementAuth != nil && s.system == rabbitQueue {
		s.managesApart, s.management = true, *config.ManagementAuth
	}
	if strings.HasPrefix(config.PinnedVersion+".", "3.") {
		s.version = "3.1.x"
	}
	if signing := config.TokenSigning; signing != nil && mqSigningModes.options().offers(signing.Algorithm) {
		s.signing, s.signingKey = signing.Algorithm, signing.Key
	}
}

// config is the configuration that is stored, and the server the connection is listed
// with. With an error it has what could be read of the fields.
func (s *mqSettings) config() (config mqConfig, target mqTarget, err error) {
	config = mqConfig{System: s.system, SkipVerify: s.skip, Extra: map[string]any{}}
	keep := func(problem error) {
		if err == nil {
			err = problem
		}
	}
	need := func(value, problem string) string {
		if value = strings.TrimSpace(value); value == "" {
			keep(errors.New(problem))
		}
		return value
	}
	switch s.authKind {
	case mqTokenAuth:
		config.Auth.Token = need(s.auth.Token, "Token auth requires a token")
	case mqBasicAuth:
		config.Auth.Username, config.Auth.Password = need(s.auth.Username, "Basic auth requires a username"), s.auth.Password
	case mqKeyAuth:
		config.Auth.Header = need(s.auth.Header, "API key auth requires a header")
		config.Auth.Value = need(s.auth.Value, "API key auth requires a value")
	case mqOAuth:
		config.Auth.IssuerURL = need(s.auth.IssuerURL, tr("OAuth2 auth requires an issuer URL"))
		config.Auth.ClientID = need(s.auth.ClientID, tr("OAuth2 auth requires a client ID"))
		config.Auth.ClientSecret = need(s.auth.ClientSecret, tr("OAuth2 auth requires a client secret"))
		config.Auth.Audience, config.Auth.Scope = strings.TrimSpace(s.auth.Audience), strings.TrimSpace(s.auth.Scope)
	}
	if config.Auth.Kind = s.authKind; s.authKind == mqKerberosAuth {
		config.Auth.Kind = mqNoAuth
	}
	switch s.system {
	case kafkaQueue:
		target, err = s.kafkaConfig(&config, err)
	case rocketQueue:
		config.Extra["connectionMode"] = s.mode
		if s.mode == rocketRemoting || s.manages {
			servers, first, problem := nameServers(s.nameServers)
			if target = first; problem != "" {
				keep(errors.New(problem))
			}
			config.Extra["namesrvAddr"] = firstText(servers, s.nameServers)
		}
		if cluster := strings.TrimSpace(s.cluster); cluster != "" {
			config.Extra["clusterName"] = cluster
		}
		if s.mode == rocketProxied {
			endpoint, proxy, problem := rocketProxy(s.proxy)
			keep(problem)
			target = proxy
			target.tls = s.proxyTLS
			config.Extra["proxyEndpoint"], config.Extra["proxyTls"], config.Extra["managementEnabled"] = firstText(endpoint, s.proxy), s.proxyTLS, s.manages
		}
	case rabbitQueue:
		servers, first, problem := rabbitServers(s.addresses)
		keep(problem)
		target = first
		config.AdminURL = strings.TrimSpace(s.admin)
		config.Extra["addresses"], config.Extra["virtualHost"] = firstText(servers, s.addresses), firstText(strings.TrimSpace(s.virtualHost), "/")
		if s.managesApart {
			config.ManagementAuth = &mqLogin{strings.TrimSpace(s.management.Username), s.management.Password}
			if config.ManagementAuth.Username == "" || config.ManagementAuth.Password == "" {
				keep(errors.New(tr("Enter the Management API username and password.")))
			}
		}
	default:
		config.Extra = nil
		if config.AdminURL = need(s.admin, tr("MQ Admin URL is required")); config.AdminURL != "" {
			var problem error
			target, problem = pulsarAdmin(config.AdminURL)
			keep(problem)
		}
		config.PinnedVersion = s.version
		if s.signing != "" {
			config.TokenSigning = &mqSigning{s.signing, need(s.signingKey, tr("Broker token signing key is required"))}
		}
	}
	return config, target, err
}

func (s *mqSettings) kafkaConfig(config *mqConfig, err error) (target mqTarget, _ error) {
	extra, protocol := config.Extra, s.protocol
	keep := func(problem error) {
		if err == nil {
			err = problem
		}
	}
	if s.source == kafkaByZooKeeper {
		servers, first, problem := zooKeeperServers(s.zooKeeper)
		keep(problem)
		target = first
		extra["connectionSource"], extra["zookeeperServers"] = kafkaByZooKeeper, firstText(servers, s.zooKeeper)
	} else {
		servers, own, first, problem := kafkaServers(s.servers)
		keep(problem)
		target, protocol = first, firstText(protocol, own)
		target.tls = protocol == "SSL" || protocol == "SASL_SSL"
		if extra["bootstrapServers"] = firstText(servers, s.servers); s.oneAddress {
			extra["useBootstrapForBrokers"] = true
		}
	}
	if protocol != "" {
		extra["securityProtocol"] = protocol
	}
	switch s.authKind {
	case mqBasicAuth:
		extra["saslMechanism"] = s.mechanism
	case mqKerberosAuth:
		principal, keytab := strings.TrimSpace(s.principal), strings.TrimSpace(s.keytab)
		if principal == "" {
			keep(errors.New(tr("Kafka Kerberos principal is required")))
		} else if keytab == "" {
			keep(errors.New(tr("Kafka Kerberos keytab path is required")))
		}
		properties := map[string]string{
			"sasl.jaas.config": fmt.Sprintf(`com.sun.security.auth.module.Krb5LoginModule required useKeyTab=true storeKey=true keyTab="%s" principal="%s";`,
				jaasEscapes.Replace(keytab), jaasEscapes.Replace(principal)),
			"sasl.kerberos.service.name": firstText(strings.TrimSpace(s.service), "kafka"),
		}
		if krb5 := strings.TrimSpace(s.krb5); krb5 != "" {
			properties["java.security.krb5.conf"] = krb5
		}
		extra["saslMechanism"], extra["properties"] = "GSSAPI", properties
	}
	if !s.kafkaTLS() {
		return target, err // what the fields that are not shown have is not used
	}
	tls := mqTLS{CA: strings.TrimSpace(s.tls.CA)}
	if s.ownsCert {
		if tls.Cert, tls.Key = strings.TrimSpace(s.tls.Cert), strings.TrimSpace(s.tls.Key); (tls.Cert == "") != (tls.Key == "") {
			keep(errors.New(tr("Client certificate and private key must be filled in together, or both left empty")))
		}
	}
	if tls != (mqTLS{}) {
		config.TLS = &tls
	}
	return target, err
}

// kafkaTLS reports whether the connection to Kafka is encrypted.
func (s *mqSettings) kafkaTLS() bool {
	protocol := s.protocol
	if protocol == "" && s.source == kafkaByServers {
		_, protocol, _, _ = kafkaServers(s.servers)
	}
	return protocol == "SSL" || protocol == "SASL_SSL"
}

var jaasEscapes = strings.NewReplacer(`\`, `\\`, `"`, `\"`)

// jaasValue is a value of a login configuration of Java.
func jaasValue(config, name string) string {
	parts := regexp.MustCompile(`(?i)` + regexp.QuoteMeta(name) + `\s*=\s*"((?:\\.|[^"\\])*)"`).FindStringSubmatch(config)
	if parts == nil {
		return ""
	}
	return regexp.MustCompile(`\\(["\\])`).ReplaceAllString(parts[1], "$1")
}

// apply puts the settings into the connection. The fields that name the server decide
// whether the connection can be tested and saved.
func (s *mqSettings) apply(c *connectionConfig) error {
	config, target, err := s.config()
	c.External, _ = json.Marshal(config)
	c.Username, c.Password, c.Database, c.ConnectionString, c.URLParams = "", "", "", "", ""
	c.Host, c.Port, c.SSL = target.host, target.port, target.tls
	if target.host == "" {
		c.Host = strings.TrimSpace(map[string]string{
			kafkaQueue: map[bool]string{true: s.zooKeeper, false: s.servers}[s.source == kafkaByZooKeeper], rabbitQueue: s.addresses, pulsarQueue: s.admin,
		}[s.system])
	}
	return err
}

func (d *connectionDialog) declareMq() {
	s, grid := &d.mq, basicGrid
	switch s.system {
	case kafkaQueue:
		d.declareKafka()
	case rocketQueue:
		d.declareRocket()
	case rabbitQueue:
		d.declareRabbit()
	default:
		grid.row(tr("Admin URL"), func() { lineField(&s.admin, "Admin URL", "http://127.0.0.1:8080") })
	}
	d.declareMqAuth()
	if s.system != kafkaQueue || s.kafkaTLS() {
		grid.row(tr("TLS"), func() { checkRow(&s.skip, "Skip certificate verification", "Skip certificate verification") })
	}
	switch s.system {
	case kafkaQueue:
		if s.kafkaTLS() {
			d.declareKafkaTLS()
		}
	case pulsarQueue:
		grid.row(tr("Pinned Version"), func() {
			s.version = wideChoice("Pinned Version", s.version, mqPulsarVersions.called("", tr("Auto detect")))
			if s.version == "" {
				hint(tr("Probe /admin/v2/brokers/version and use the default 3.1.x profile if probing fails."))
			} else {
				hint(tr("Supported Pulsar 3.x admin API profile, compatible with the 3.0/3.1 LTS line."))
			}
		})
		grid.row(tr("Broker token signing"), func() { s.signing = wideChoice("Broker token signing", s.signing, mqSigningModes.options()) })
		if s.signing != "" {
			grid.tall(tr("Signing key"), func() {
				sample := "-----BEGIN PRIVATE KEY-----"
				if s.signing == "hs256" {
					sample = tr("Broker SECRET")
				}
				ui.TextArea(&s.signingKey, tr("Signing key"), sample).FillWidth().Height(76)
				hint(tr("Choose based on the broker jwt.broker.token.mode: SECRET uses HS256, PRIVATE uses RS256. The key is stored with connection secrets."))
			})
		}
	}
	_ = s.apply(&d.config) // the error is told when the connection is used
}

// wideChoice is a select as wide as the fields.
func wideChoice(label, value string, from options) string {
	ui.Row().FillWidth().Children(func() {
		var box ui.Box
		value, box = choose(label, value, from)
		box.FillWidth()
	})
	return value
}

func (d *connectionDialog) declareKafka() {
	s, grid := &d.mq, basicGrid
	grid.row(tr("Connection Source"), func() {
		s.source = wideChoice("Connection Source", s.source, words{{kafkaByServers, "Bootstrap Servers"}, {kafkaByZooKeeper, "ZooKeeper (Kafka 1.x)"}}.options())
	})
	if s.source == kafkaByZooKeeper {
		grid.row(tr("ZooKeeper Servers"), func() { lineField(&s.zooKeeper, "ZooKeeper Servers", "zk1:2181,zk2:2181/kafka") })
	} else {
		grid.row(tr("Bootstrap Servers"), func() { lineField(&s.servers, "Bootstrap Servers", "127.0.0.1:9092") })
		grid.tall(tr("Use bootstrap address for broker connections"), func() {
			settingSwitch("Use bootstrap address for broker connections", &s.oneAddress, 32, 18)
			hint(tr("For a single broker reached through port forwarding or NAT. Enter one bootstrap address that maps directly to that broker."))
		})
	}
	grid.row(tr("Security"), func() { s.protocol = wideChoice("Security", s.protocol, mqSecurityProtocols.options()) })
}

func (d *connectionDialog) declareRocket() {
	s, grid := &d.mq, basicGrid
	grid.row(tr("Connection mode"), func() { s.mode = wideChoice("Connection mode", s.mode, rocketModes) })
	if s.mode == rocketProxied {
		grid.row(tr("Proxy endpoint"), func() { lineField(&s.proxy, "Proxy endpoint", "proxy.example.com:8081") })
		grid.row(tr("Proxy TLS"), func() { ui.Checkbox(&s.proxyTLS, tr("Proxy TLS")).Size(14, 14) })
		grid.row(tr("Enable Remoting management"), func() { ui.Checkbox(&s.manages, tr("Enable Remoting management")).Size(14, 14) })
		grid.row("", func() {
			hint(tr("Proxy sends ordinary messages only. Enter a Topic manually. Optional management requires a reachable NameServer and Brokers; management failure does not disable sending."))
		})
	}
	if s.mode == rocketRemoting || s.manages {
		grid.row(tr("NameServer Address"), func() {
			lineField(&s.nameServers, "NameServer Address", "127.0.0.1:9876")
			if _, _, problem := nameServers(s.nameServers); problem != "" {
				ui.Wrap(problem).FontSize(12).LineHeight(20).Color(danger).FillWidth()
			}
		})
		grid.row(tr("Cluster Name"), func() { lineField(&s.cluster, "Cluster Name", tr("Optional, e.g. DefaultCluster")) })
	}
}

func (d *connectionDialog) declareRabbit() {
	s, grid := &d.mq, basicGrid
	grid.row(tr("Addresses"), func() { lineField(&s.addresses, "Addresses", "127.0.0.1:5672") })
	grid.row(tr("Virtual Host"), func() { lineField(&s.virtualHost, "Virtual Host", "/") })
	grid.tall(tr("Management URL"), func() {
		lineField(&s.admin, "Management URL", "http://192.168.1.1:15672")
		hint(tr("Leave empty only for the default AMQP port; custom AMQP ports require the independently configured Management API URL. Reverse-proxy paths like https://proxy/rmq are supported"))
		checkRow(&s.managesApart, "Use a separate management account", "Use a separate management account")
	})
	if s.managesApart {
		grid.row(tr("Management user"), func() { lineField(&s.management.Username, "Management user", "") })
		grid.row(tr("Management password"), func() { d.secret(&s.management.Password, "Management password", "") })
	}
}

func (d *connectionDialog) declareMqAuth() {
	s, grid := &d.mq, basicGrid
	offered := words{{mqNoAuth, "None"}, {mqBasicAuth, "Basic"}}
	switch s.system {
	case kafkaQueue:
		offered = append(offered, struct{ value, text string }{mqKerberosAuth, "Kerberos"})
	case rocketQueue:
		offered[1].text = "ACL"
	case pulsarQueue:
		offered = words{{mqNoAuth, "None"}, {mqTokenAuth, "Token"}, {mqBasicAuth, "Basic"}, {mqKeyAuth, "API Key"}, {mqOAuth, "OAuth2"}}
	}
	label := tr("Auth")
	if s.system == rabbitQueue && s.managesApart {
		label = trf("AMQP %s", label)
	}
	grid.row(label, func() { s.authKind = choices(s.authKind, "", offered.options()) })
	switch s.authKind {
	case mqTokenAuth:
		grid.row(tr("Token"), func() { d.secret(&s.auth.Token, "Token", "") })
	case mqBasicAuth:
		user, password, placeholder := "User", "Password", ""
		switch s.system {
		case rocketQueue:
			user, password = "Access Key", "Secret Key"
		case rabbitQueue:
			placeholder = "Defaults to guest"
		}
		grid.row(tr(user), func() { lineField(&s.auth.Username, user, tr(placeholder)) })
		grid.row(tr(password), func() { d.secret(&s.auth.Password, password, placeholder) })
		if s.system == kafkaQueue {
			grid.row(tr("SASL Mechanism"), func() { s.mechanism = wideChoice("SASL Mechanism", s.mechanism, mqMechanisms) })
		}
	case mqKerberosAuth:
		grid.row(tr("Principal"), func() { lineField(&s.principal, "Principal", "user@EXAMPLE.COM") })
		grid.row(tr("Keytab"), func() {
			d.path(&s.keytab, tr("Keytab"), tr("Path on DBX Agent machine, e.g. /etc/security/keytabs/user.keytab"), true)
		})
		grid.row(tr("Service Name"), func() { lineField(&s.service, "Service Name", "kafka") })
		grid.row("krb5.conf", func() {
			d.path(&s.krb5, "krb5.conf", tr("Optional path on DBX Agent machine, e.g. /etc/krb5.conf"), true)
		})
		grid.row("", func() {
			hint(tr("Uses GSSAPI + keytab login. If the server requires encrypted transport, set Security to SASL_SSL; otherwise Auto or SASL_PLAINTEXT can be used."))
		})
	case mqKeyAuth:
		grid.row(tr("Header"), func() { lineField(&s.auth.Header, "Header", "Authorization") })
		grid.row(tr("Value"), func() { d.secret(&s.auth.Value, "Value", "") })
	case mqOAuth:
		grid.row(tr("Issuer URL"), func() { lineField(&s.auth.IssuerURL, "Issuer URL", "https://issuer.example.com/oauth/token") })
		grid.row(tr("Client ID"), func() { lineField(&s.auth.ClientID, "Client ID", "") })
		grid.row(tr("Client Secret"), func() { d.secret(&s.auth.ClientSecret, "Client Secret", "") })
		grid.row(tr("Audience"), func() { lineField(&s.auth.Audience, "Audience", "") })
		grid.row(tr("Scope"), func() { lineField(&s.auth.Scope, "Scope", "") })
	}
}

func (d *connectionDialog) declareKafkaTLS() {
	s, grid := &d.mq, basicGrid
	grid.row(tr("CA certificate (PEM)"), func() { d.path(&s.tls.CA, tr("CA certificate (PEM)"), "/certs/ca-chain.pem", true) })
	grid.row("", func() {
		checkRow(&s.ownsCert, "Use client certificate (mTLS)", "Use client certificate (mTLS)")
		hint(tr("When checked, a client certificate proves your identity; with only a CA certificate you can connect to brokers using one-way TLS"))
	})
	if s.ownsCert {
		grid.row(tr("Client certificate (PEM)"), func() { d.path(&s.tls.Cert, tr("Client certificate (PEM)"), "/certs/client.crt", true) })
		grid.row(tr("Client private key (PEM)"), func() { d.path(&s.tls.Key, tr("Client private key (PEM)"), "/certs/client.key", true) })
	}
}

// beginMq fills in the form of a message queue, when that is what the dialog edits.
func (d *connectionDialog) beginMq() {
	switch {
	case d.kind.isMq():
		d.mq.begin(d.kind, d.config.External)
	case d.kind.isMqtt():
		d.mqtt.begin(d.config.External)
		d.mqtt.apply(&d.config)
		return
	default:
		return
	}
	_ = d.takeMq() // the error is told when the connection is used
}

// takeMq puts what is in the form of a message queue into the connection.
func (d *connectionDialog) takeMq() error {
	switch {
	case d.kind.isMq():
		return d.mq.apply(&d.config)
	case d.kind.isMqtt():
		d.mqtt.name()
		d.mqtt.apply(&d.config)
	}
	return nil
}
