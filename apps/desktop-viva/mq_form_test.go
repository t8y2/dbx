package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func mqDraft(t *testing.T, profile string, edit func(*mqSettings)) (connectionConfig, error) {
	t.Helper()
	kind := kindByProfile(profile)
	if kind == nil {
		t.Fatalf("no kind for %s", profile)
	}
	config := newConfig(kind)
	var settings mqSettings
	settings.begin(kind, nil)
	edit(&settings)
	return config, settings.apply(&config)
}

func TestMqConfigurations(t *testing.T) {
	for _, test := range []struct {
		name, profile string
		edit          func(*mqSettings)
		external      string
		host          string
		port          int
		tls           bool
		problem       string
	}{
		{"kafka", "kafka", func(s *mqSettings) { s.servers = "a:9092, b:9093；c:1" },
			`{"adminUrl":"","auth":{"kind":"none"},"extra":{"bootstrapServers":"a:9092,b:9093,c:1"},"systemKind":"kafka"}`, "a", 9092, false, ""},
		{"kafka with a scheme", "kafka", func(s *mqSettings) { s.servers, s.tls.CA = "SSL://[::1]:9093", " /ca.pem " },
			`{"adminUrl":"","auth":{"kind":"none"},"extra":{"bootstrapServers":"[::1]:9093","securityProtocol":"SSL"},"systemKind":"kafka","tls":{"ca_cert_path":"/ca.pem","client_cert_path":"","client_key_path":""}}`, "::1", 9093, true, ""},
		{"kafka without TLS", "kafka", func(s *mqSettings) { s.tls.Cert, s.ownsCert = "/cert", true },
			`{"adminUrl":"","auth":{"kind":"none"},"extra":{"bootstrapServers":"127.0.0.1:9092"},"systemKind":"kafka"}`, "127.0.0.1", 9092, false, ""},
		{"kafka with half a certificate", "kafka", func(s *mqSettings) { s.protocol, s.tls.Cert, s.ownsCert = "SASL_SSL", "/cert", true },
			"", "127.0.0.1", 9092, true, "Client certificate and private key"},
		{"kafka with a password", "kafka", func(s *mqSettings) {
			s.authKind, s.auth.Username, s.auth.Password, s.mechanism, s.oneAddress = mqBasicAuth, "me", "", "SCRAM-SHA-512", true
		}, `{"adminUrl":"","auth":{"kind":"basic","password":"","username":"me"},"extra":{"bootstrapServers":"127.0.0.1:9092","saslMechanism":"SCRAM-SHA-512","useBootstrapForBrokers":true},"systemKind":"kafka"}`, "127.0.0.1", 9092, false, ""},
		{"kafka by zookeeper", "kafka", func(s *mqSettings) { s.source, s.zooKeeper = kafkaByZooKeeper, "zookeeper://z1:2181,z2:2181/kafka" },
			`{"adminUrl":"","auth":{"kind":"none"},"extra":{"connectionSource":"zookeeper","zookeeperServers":"z1:2181,z2:2181/kafka"},"systemKind":"kafka"}`, "z1", 2181, false, ""},
		{"kafka with two protocols", "kafka", func(s *mqSettings) { s.servers = "SSL://a:1,PLAINTEXT://b:1" }, "", "SSL://a:1,PLAINTEXT://b:1", 0, false, "one security protocol"},
		{"kafka with an unknown protocol", "kafka", func(s *mqSettings) { s.servers = "http://a:1" }, "", "http://a:1", 0, false, "protocol is invalid"},
		{"rabbitmq", "rabbitmq", func(s *mqSettings) { s.addresses, s.virtualHost = "a [::1]:5673", " " },
			`{"adminUrl":"","auth":{"kind":"none"},"extra":{"addresses":"a:5672,[::1]:5673","virtualHost":"/"},"systemKind":"rabbitmq"}`, "a", 5672, false, ""},
		{"rabbitmq with a scheme", "rabbitmq", func(s *mqSettings) { s.addresses = "amqp://a" }, "", "amqp://a", 0, false, "without amqp://"},
		{"rabbitmq without a management password", "rabbitmq", func(s *mqSettings) { s.managesApart, s.management.Username = true, "admin" }, "", "127.0.0.1", 5672, false, "Management API"},
		{"rocketmq", "rocketmq", func(s *mqSettings) { s.nameServers = "a:9876,b:9876" },
			`{"adminUrl":"","auth":{"kind":"none"},"extra":{"connectionMode":"remoting","namesrvAddr":"a:9876;b:9876"},"systemKind":"rocketmq"}`, "a", 9876, false, ""},
		{"rocketmq by a proxy", "rocketmq", func(s *mqSettings) { s.mode, s.proxy = rocketProxied, "p:8081" },
			`{"adminUrl":"","auth":{"kind":"none"},"extra":{"connectionMode":"proxy","managementEnabled":false,"proxyEndpoint":"p:8081","proxyTls":true},"systemKind":"rocketmq"}`, "p", 8081, true, ""},
		{"rocketmq with a bad server", "rocketmq", func(s *mqSettings) { s.nameServers = "a:9876;b" }, "", "", 0, false, "Address 2 is invalid"},
		{"pulsar", "pulsar", func(s *mqSettings) { s.admin, s.version = "https://p/", "3.1.x" },
			`{"adminUrl":"https://p/","auth":{"kind":"none"},"pinnedVersion":"3.1.x","systemKind":"pulsar"}`, "p", 443, true, ""},
		{"pulsar without a URL", "pulsar", func(s *mqSettings) { s.admin = "" }, "", "", 0, false, "MQ Admin URL is required"},
		{"pulsar with a bad URL", "pulsar", func(s *mqSettings) { s.admin = "p:8080" }, "", "p:8080", 0, false, "MQ Admin URL is invalid"},
	} {
		t.Run(test.name, func(t *testing.T) {
			config, err := mqDraft(t, test.profile, test.edit)
			if test.problem == "" && err != nil || test.problem != "" && (err == nil || !strings.Contains(err.Error(), test.problem)) {
				t.Fatalf("error: %v, want %q", err, test.problem)
			}
			if config.Host != test.host || config.Port != test.port || config.SSL != test.tls {
				t.Errorf("server: %s %d %v", config.Host, config.Port, config.SSL)
			}
			var fields any
			if err := json.Unmarshal(config.External, &fields); err != nil {
				t.Fatal(err)
			}
			if sorted, _ := json.Marshal(fields); test.external != "" && string(sorted) != test.external {
				t.Errorf("configuration:\n%s, want\n%s", sorted, test.external)
			}
		})
	}
}

// What is stored comes back in the form as it was entered.
func TestMqSettingsComeBack(t *testing.T) {
	for profile, edit := range map[string]func(*mqSettings){
		"kafka": func(s *mqSettings) {
			s.authKind, s.principal, s.keytab, s.krb5, s.service, s.protocol = mqKerberosAuth, `a"b\c@X`, "/k t", "/krb5", "svc", "SASL_SSL"
			s.tls, s.ownsCert, s.skip = mqTLS{"/ca", "/cert", "/key"}, true, true
		},
		"rabbitmq": func(s *mqSettings) { s.managesApart, s.management, s.admin = true, mqLogin{"u", "p"}, "http://m" },
		"rocketmq": func(s *mqSettings) {
			s.mode, s.proxy, s.proxyTLS, s.manages, s.cluster, s.authKind, s.auth.Username = rocketProxied, "p:1", false, true, "c", mqBasicAuth, "key"
		},
		"pulsar": func(s *mqSettings) {
			s.authKind, s.auth.IssuerURL, s.auth.ClientID, s.auth.ClientSecret, s.auth.Scope = mqOAuth, "i", "c", "s", "x"
			s.signing, s.signingKey = "rs256", "key"
		},
	} {
		kind := kindByProfile(profile)
		var entered, back mqSettings
		entered.begin(kind, nil)
		edit(&entered)
		config := newConfig(kind)
		if err := entered.apply(&config); err != nil {
			t.Fatalf("%s: %v", profile, err)
		}
		back.begin(kind, config.External)
		if back != entered {
			t.Errorf("%s:\n%+v\n%+v", profile, back, entered)
		}
	}
}

func TestMqttSettings(t *testing.T) {
	var settings mqttSettings
	settings.begin(nil)
	config := newConfig(kindByProfile("mqtt"))
	settings.Host, settings.Auth, settings.MostPacket = " broker ", mqttAuth{Kind: mqttPassword, Username: "u", CA: "/ca"}, 1
	settings.name()
	settings.apply(&config)
	var stored map[string]any
	if err := json.Unmarshal(config.External, &stored); err != nil {
		t.Fatal(err)
	}
	auth := stored["auth"].(map[string]any)
	if password, there := auth["password"]; config.Host != "broker" || config.Port != 1883 || !there || password != "" || len(auth) != 3 {
		t.Errorf("%s:%d %v", config.Host, config.Port, auth)
	}
	if _, path := stored["wsPath"]; path || stored["maxPacketSizeBytes"] != 1024.0 || !strings.HasPrefix(stored["clientId"].(string), "dbx-") {
		t.Errorf("%v", stored)
	}
}

func TestOnlyQueuesWithPagesAreOffered(t *testing.T) {
	picker := kindPicker{category: queues}
	for _, search := range []string{"", "queue", "mq"} {
		picker.search = search
		for _, kind := range picker.kinds(queues) {
			if kind.is(withoutPages...) {
				t.Errorf("%q offers %s", search, kind.label)
			}
		}
	}
	if picker.search = ""; !picker.offers(kindByProfile("kafka")) {
		t.Error("Kafka is not offered")
	}
	for _, stored := range []struct{ databaseType, profile string }{{"mq", "rocketmq"}, {"mqtt", ""}} {
		if kind := kindOf(stored.databaseType, stored.profile); kind != nil && kind.is(withoutPages...) {
			t.Errorf("a stored connection %v is edited as %s", stored, kind.label)
		}
	}
	if kind := kindOf("mq", "kafka"); kind == nil || !kind.is("kafka") {
		t.Error("a stored connection to Kafka cannot be edited")
	}
}
