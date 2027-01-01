package main

import (
	"errors"
	"net"
	"regexp"
	"strconv"
	"strings"

	"github.com/vivaui/viva/ui"
)

// The forms of etcd and ZooKeeper.

const (
	etcdV2           = "etcd-v2"
	etcdMessage      = "grpc_max_inbound_message_size"
	zookeeperSasl    = "sasl_digest"
	zookeeperExample = "127.0.0.1:2181\nzk-2:2181"
	mebibyte         = 1 << 20
)

func (k *connectionKind) isEtcd() bool      { return k.isType("etcd") }
func (k *connectionKind) isZooKeeper() bool { return k.isType("zookeeper") }

// hasKeys reports whether the connection has keys with values, and no databases.
func (k *connectionKind) hasKeys() bool { return k.isEtcd() || k.isZooKeeper() }

var endpointEnds = regexp.MustCompile(`[\n,;]+`)

// endpointsOf are the addresses in a text that has them in lines or between commas.
func endpointsOf(text string) []string {
	var endpoints []string
	for _, endpoint := range endpointEnds.Split(text, -1) {
		if endpoint = strings.TrimSpace(endpoint); endpoint != "" {
			endpoints = append(endpoints, endpoint)
		}
	}
	return endpoints
}

// parseEndpoint is the address in http://user@host:port/path, of which only the host has to
// be there.
func parseEndpoint(text string, usual int) (secure bool, host string, port int) {
	scheme, rest, found := strings.Cut(text, "://")
	if !found {
		scheme, rest = "", text
	}
	rest = rest[strings.LastIndex(rest, "@")+1:]
	if end := strings.IndexAny(rest, "/?#"); end >= 0 {
		rest = rest[:end]
	}
	host, port = rest, usual
	if name, own, err := net.SplitHostPort(rest); err == nil {
		number, _ := strconv.Atoi(own)
		host, port = name, validPort(number, usual)
	}
	return strings.EqualFold(scheme, "https"), strings.Trim(host, "[]"), port
}

func (w *workspace) declareKeyServer() {
	d := &w.dialog
	config, grid := &d.config, basicGrid
	if d.kind.isEtcd() {
		grid.row("API", func() {
			profile := "etcd"
			if config.DriverProfile == etcdV2 {
				profile = etcdV2
			}
			if chosen := choices(profile, "", options{{"etcd", "v3 (etcd 3.x)"}, {etcdV2, "v2 (etcd 2.x)"}}); chosen != profile {
				config.DriverProfile = chosen
			}
			if config.DriverProfile == etcdV2 {
				hint(tr("The v2 API is only available on etcd 2.x, or etcd 3.0–3.5 started with --enable-v2. Key history, leases, compaction, and defragmentation are not available."))
			}
		})
	}
	w.declareAddress()
	if d.kind.isEtcd() {
		grid.tall("Endpoints", func() {
			ui.TextArea(&config.EtcdEndpoints, tr("Endpoints"), "http://127.0.0.1:2379\nhttps://etcd-2:2379").FillWidth().Height(76)
			hint(tr("One endpoint per line. Leave blank to use the host and port above."))
		})
	} else {
		grid.tall("Connect String", func() {
			ui.TextArea(&config.ConnectionString, tr("Connect String"), zookeeperExample).FillWidth().Height(76)
			hint(tr("Comma or line separated host:port entries, with an optional shared /chroot. Leave blank to use the host and port above."))
		})
		grid.row(tr("Authentication"), func() {
			method := ""
			if strings.EqualFold(queryParameter(config.URLParams, "auth_scheme"), zookeeperSasl) {
				method = zookeeperSasl
			}
			chosen, box := choose("Authentication", method, words{{"", "Digest (default)"}, {zookeeperSasl, "SASL DIGEST-MD5"}}.options())
			if box.FillWidth(); chosen != method {
				config.URLParams = setQueryParameter(config.URLParams, "auth_scheme", chosen)
			}
		})
	}
	grid.row(trIn("connection.user", "User"), func() { lineField(&config.Username, "User", "") })
	grid.row(tr("Password"), func() { d.secret(&config.Password, "Password", "") })
	d.declareSavePassword()
	w.declareNeededDriver()
}

// declareKeyServerTLS are the files of the TLS tab.
func (d *connectionDialog) declareKeyServerTLS() {
	config, grid := &d.config, basicGrid
	grid.row(tr("CA Certificate"), func() { d.path(&config.CACert, "CA Certificate", "/path/to/ca.crt", true) })
	grid.tall("Client Auth", func() {
		d.path(&config.ClientCert, "Client Certificate", "/path/to/client.crt", true)
		d.path(&config.ClientKey, "Client key", "/path/to/client.key", true)
		if d.kind.hasKeys() {
			hint(tr("Client certificate and private key must be provided together when etcd requires mTLS."))
		}
	})
}

// declareMessageSize is the largest answer that etcd may give, in the advanced settings.
func (d *connectionDialog) declareMessageSize() {
	config := &d.config
	advancedGrid.tall("gRPC receive limit (MiB)", func() {
		size := 32
		if bytes, err := strconv.Atoi(queryParameter(config.URLParams, etcdMessage)); err == nil && bytes > 0 {
			size = min(max((bytes+mebibyte/2)/mebibyte, 1), 256)
		}
		before := size
		if d.number("message size", "gRPC receive limit (MiB)", &size).FillWidth(); size != before {
			config.URLParams = setQueryParameter(config.URLParams, etcdMessage, strconv.Itoa(min(max(size, 1), 256)*mebibyte))
		}
		hint(tr("Maximum size of one etcd response. Defaults to 32 MiB and is capped at 256 MiB."))
	})
}

func (c *connectionConfig) completeKeyServer() error {
	c.ClientCert, c.ClientKey = strings.TrimSpace(c.ClientCert), strings.TrimSpace(c.ClientKey)
	if (c.ClientCert == "") != (c.ClientKey == "") {
		return errors.New(tr("Client certificate and private key must be provided together."))
	}
	if c.DatabaseType == "etcd" {
		endpoints := endpointsOf(c.EtcdEndpoints)
		c.ConnectionString, c.EtcdEndpoints = "", strings.Join(endpoints, "\n")
		if len(endpoints) > 0 {
			secure, host, port := parseEndpoint(endpoints[0], 2379)
			c.Host, c.Port, c.SSL = host, port, c.SSL || secure
		}
		return nil
	}
	endpoints := endpointsOf(c.ConnectionString)
	for i, endpoint := range endpoints {
		if scheme, rest, found := strings.Cut(endpoint, "://"); found && strings.EqualFold(scheme, "zookeeper") {
			endpoints[i] = rest
		}
	}
	c.EtcdEndpoints, c.Database, c.ConnectionString = "", "", strings.Join(endpoints, ",")
	if len(endpoints) > 0 {
		_, c.Host, c.Port = parseEndpoint(endpoints[0], 2181)
	}
	return nil
}
