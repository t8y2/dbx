package main

import (
	"encoding/json"
	"math/rand/v2"
	"strconv"
	"strings"
)

// The settings of a connection to an MQTT broker, as in ConnectionDialog.vue. The core
// reads them from the external configuration as they are here.

const (
	mqttTCP        = "tcp"
	mqttWebSocket  = "websocket"
	mqttNoAuth     = "none"
	mqttPassword   = "password"
	mqttCert       = "certificate"
	mqttMostPacket = 268435455
)

var (
	mqttVersions   = options{{"v5", "MQTT 5.0"}, {"v4", "MQTT 3.1.1"}, {"v3", "MQTT 3.1"}}
	mqttTransports = options{{mqttTCP, "TCP"}, {mqttWebSocket, "WebSocket"}}
	mqttAuthKinds  = words{{mqttNoAuth, "None"}, {mqttPassword, "Basic"}, {mqttCert, "Client certificate"}}
)

func (k *connectionKind) isMqtt() bool { return k.isType("mqtt") }

type mqttSettings struct {
	Host           string          `json:"host"`
	Port           int             `json:"port"`
	ClientID       string          `json:"clientId"`
	Version        string          `json:"protocolVersion"`
	Transport      string          `json:"transport"`
	Path           string          `json:"wsPath,omitempty"`
	TLS            bool            `json:"tls"`
	SkipVerify     bool            `json:"tlsSkipVerify"`
	Auth           mqttAuth        `json:"auth"`
	Keepalive      int             `json:"keepAliveSecs"`
	ConnectTimeout int             `json:"connectTimeoutSecs"`
	MostPacket     int             `json:"maxPacketSizeBytes"`
	Topics         json.RawMessage `json:"savedTopics"` // which the page of the connection changes
}

type mqttAuth struct {
	Kind     string `json:"kind"`
	Username string `json:"username"`
	Password string `json:"password"`
	CA       string `json:"caCertPath"`
	Cert     string `json:"clientCertPath"`
	Key      string `json:"clientKeyPath"`
}

// MarshalJSON writes the fields of the kind of login. The core wants a password of the
// kind that is named after it, also an empty one.
func (a mqttAuth) MarshalJSON() ([]byte, error) {
	fields := map[string]string{"kind": a.Kind}
	put := func(name, value string, always bool) {
		if value != "" || always {
			fields[name] = value
		}
	}
	if a.Kind != mqttNoAuth {
		put("username", a.Username, a.Kind == mqttPassword)
		put("password", a.Password, a.Kind == mqttPassword)
	}
	if a.Kind == mqttCert {
		put("caCertPath", a.CA, false)
		put("clientCertPath", a.Cert, false)
		put("clientKeyPath", a.Key, false)
	}
	return json.Marshal(fields)
}

func (s *mqttSettings) begin(stored json.RawMessage) {
	*s = mqttSettings{}
	_ = json.Unmarshal(stored, s) // what cannot be read is entered again
	or := func(value *int, usual int) {
		if *value <= 0 {
			*value = usual
		}
	}
	or(&s.Port, 1883)
	or(&s.Keepalive, 60)
	or(&s.ConnectTimeout, 30)
	or(&s.MostPacket, 16<<20)
	s.Host, s.Version, s.Transport = firstText(strings.TrimSpace(s.Host), "127.0.0.1"), firstText(s.Version, "v5"), firstText(s.Transport, mqttTCP)
	s.Path, s.Auth.Kind = firstText(s.Path, "/mqtt"), firstText(s.Auth.Kind, mqttNoAuth)
	if len(s.Topics) == 0 || string(s.Topics) == "null" {
		s.Topics = json.RawMessage("[]")
	}
}

// apply puts the settings into the connection.
func (s *mqttSettings) apply(c *connectionConfig) {
	stored := *s
	stored.Host, stored.ClientID = strings.TrimSpace(s.Host), strings.TrimSpace(s.ClientID)
	stored.Keepalive, stored.ConnectTimeout = max(s.Keepalive, 1), max(s.ConnectTimeout, 1)
	stored.MostPacket = min(max(s.MostPacket, 1024), mqttMostPacket)
	if stored.Path = ""; s.Transport == mqttWebSocket {
		stored.Path = firstText(s.Path, "/mqtt")
	}
	if s.Auth.Kind == mqttCert && s.Auth.Username == "" {
		stored.Auth.Password = ""
	}
	c.External, _ = json.Marshal(stored)
	c.Username, c.Password, c.Database, c.ConnectionString, c.URLParams = "", "", "", "", ""
	if c.Host, c.Port, c.SSL = stored.Host, stored.Port, stored.TLS; stored.Port <= 0 {
		c.Host = ""
	}
}

// name gives the client an identity, which a broker takes from one connection at a time.
func (s *mqttSettings) name() {
	if strings.TrimSpace(s.ClientID) == "" {
		s.ClientID = "dbx-" + strconv.FormatInt(1<<39+rand.Int64N(1<<40), 36)
	}
}

func (d *connectionDialog) declareMqtt() {
	s, grid := &d.mqtt, basicGrid
	number := func(name, label string, value *int) {
		grid.row(tr(label), func() { d.number(name, label, value).FillWidth() })
	}
	grid.row(tr("Broker Address"), func() { lineField(&s.Host, "Broker Address", "127.0.0.1") })
	number("mqtt port", "Port", &s.Port)
	grid.row(tr("Client ID"), func() { lineField(&s.ClientID, "Client ID", tr("Auto-generated")) })
	grid.row(tr("Protocol Version"), func() { s.Version = wideChoice("Protocol Version", s.Version, mqttVersions) })
	grid.row(tr("Transport"), func() { s.Transport = choices(s.Transport, "", mqttTransports) })
	if s.Transport == mqttWebSocket {
		grid.row(tr("WebSocket Path"), func() { lineField(&s.Path, "WebSocket Path", "/mqtt") })
	}
	grid.row(tr("Auth"), func() { s.Auth.Kind = choices(s.Auth.Kind, "", mqttAuthKinds.options()) })
	if s.Auth.Kind != mqttNoAuth {
		grid.row(tr("Username"), func() { lineField(&s.Auth.Username, "Username", tr("Optional")) })
		grid.row(tr("Password"), func() { d.secret(&s.Auth.Password, "Password", "Optional") })
	}
	if s.Auth.Kind == mqttCert {
		grid.row(tr("CA certificate path"), func() { d.path(&s.Auth.CA, tr("CA certificate path"), "/path/to/ca.pem", true) })
		grid.row(tr("Client certificate path"), func() { d.path(&s.Auth.Cert, tr("Client certificate path"), "/path/to/client.crt", true) })
		grid.row(tr("Client private key path"), func() { d.path(&s.Auth.Key, tr("Client private key path"), "/path/to/client.key", true) })
	}
	grid.row(tr("TLS"), func() {
		checkRow(&s.TLS, "TLS", "TLS")
		if s.TLS {
			checkRow(&s.SkipVerify, "Skip certificate verification", "Skip certificate verification")
		}
	})
	number("mqtt keepalive", "Keep Alive (seconds)", &s.Keepalive)
	number("mqtt connect", "Connect Timeout (seconds)", &s.ConnectTimeout)
	number("mqtt packet", "Max Packet Size (bytes)", &s.MostPacket)
	s.apply(&d.config)
}
