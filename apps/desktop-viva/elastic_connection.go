package main

import (
	"cmp"
	"encoding/json"
	"regexp"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The settings of an Elasticsearch connection, as in ConnectionDialog.vue and
// elasticsearchKibanaProxy.ts. Easysearch has the plain form of other servers.

// elasticSettings are what only an Elasticsearch connection has. What is usual is left out.
type elasticSettings struct {
	Auth     string `json:"authType,omitempty"`
	Mode     string `json:"mode,omitempty"`
	BasePath string `json:"kibanaBasePath,omitempty"`
	// CheckPath is asked for to see whether the server is there, in place of /.
	CheckPath string `json:"connectivityCheckPath,omitempty"`
	Unchecked bool   `json:"connectivityCheckDisabled,omitempty"`
	// Grouping is the regular expression of what ends the names of indices that go together.
	Grouping string `json:"indexGroupingPattern,omitempty"`
}

const (
	apiKeyAuth  = "apiKey"
	kibanaProxy = "kibana"

	elasticPort, kibanaPort = 9200, 5601
)

// speaksElastic reports whether a server of the type has the API of Elasticsearch.
func speaksElastic(databaseType string) bool {
	return databaseType == "elasticsearch" || databaseType == "easysearch"
}

// productName is what a server of the type is called.
func productName(databaseType string) string {
	if databaseType == "easysearch" {
		return "Easysearch"
	}
	return "Elasticsearch"
}

// elastic reads the settings. The core also takes the flag as a text, as people write it.
func (c *connectionConfig) elastic() elasticSettings {
	var stored map[string]any
	_ = json.Unmarshal(c.External, &stored) // there can be none
	text := func(name string) string { text, _ := stored[name].(string); return text }
	settings := elasticSettings{
		Auth: text("authType"), Mode: text("mode"), BasePath: text("kibanaBasePath"), CheckPath: text("connectivityCheckPath"), Grouping: text("indexGroupingPattern"),
	}
	flag, on := stored["connectivityCheckDisabled"].(bool)
	settings.Unchecked = flag && on || slices.Contains([]string{"true", "1", "yes", "on"}, strings.ToLower(strings.TrimSpace(text("connectivityCheckDisabled"))))
	if settings.Auth != apiKeyAuth {
		settings.Auth = ""
	}
	if settings.Mode != kibanaProxy {
		settings.Mode = ""
	}
	return settings
}

func (c *connectionConfig) setElastic(settings elasticSettings) {
	if settings == (elasticSettings{}) {
		c.External = nil
		return
	}
	c.External, _ = json.Marshal(settings) // it has nothing that cannot be written
}

var requestMethod = regexp.MustCompile(`(?i)^GET\s+`)

// completeElastic gives the settings the form the core takes.
func (c *connectionConfig) completeElastic() {
	settings := c.elastic()
	path := func(text string) string {
		if text = strings.Trim(strings.TrimSpace(text), "/"); text != "" {
			return "/" + text
		}
		return ""
	}
	if settings.BasePath = path(settings.BasePath); settings.Mode == "" {
		settings.BasePath = ""
	}
	line, _, _ := strings.Cut(strings.TrimSpace(settings.CheckPath), "\n")
	line = strings.TrimSpace(requestMethod.ReplaceAllString(strings.TrimSpace(line), ""))
	if line != "" && !strings.HasPrefix(line, "/") {
		line = "/" + line
	}
	if settings.CheckPath = line; line == "/" {
		settings.CheckPath = ""
	}
	settings.Grouping = strings.TrimSpace(settings.Grouping)
	if settings.Auth == apiKeyAuth {
		c.Username, c.Password = "", strings.TrimSpace(c.Password)
	}
	c.setElastic(settings)
}

// declareElastic is the form between the color and the notes.
func (w *workspace) declareElastic() {
	d := &w.dialog
	config, grid := &d.config, basicGrid
	settings := config.elastic()
	before := settings
	grid.row(tr("Connection Mode"), func() {
		ui.Row().FillWidth().Height(32).Pad(3).Radius(6).Border(1, fieldLine).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
			for _, mode := range []struct{ value, label string }{{"", "Direct"}, {kibanaProxy, "Kibana Proxy"}} {
				ui.Key(mode.label)
				button := stripButton(mode.label, settings.Mode == mode.value, func(tint gfx.Color) { ui.Text(tr(mode.label)).FontSize(14).Color(tint) })
				if button.Basis(0).Grow(1).FillHeight().Clicked() && settings.Mode != mode.value {
					usual := elasticPort
					if mode.value == kibanaProxy {
						usual = kibanaPort
					}
					settings.Mode = mode.value
					config.Port, d.otherPort = cmp.Or(d.otherPort, usual), config.Port
				}
			}
		})
	})
	host := "Host"
	if settings.Mode == kibanaProxy {
		host = "Kibana Host"
	}
	grid.row(tr(host), func() {
		ui.Row().FillWidth().Gap(16).Children(func() {
			ui.TextField(&config.Host, tr(host), "").Basis(0).Grow(2.11)
			d.number("port", "Port", &config.Port).Basis(0).Grow(1)
		})
	})
	if settings.Mode == kibanaProxy {
		grid.row(tr("Base Path"), func() { lineField(&settings.BasePath, "Base Path", "/kibana/s/default") })
	}
	grid.row(tr("Connectivity Path"), func() { lineField(&settings.CheckPath, "Connectivity Path", tr("/ or /my-index/_search")) })
	grid.explained(tr("Index grouping regex"), "Off by default (naming schemes vary). Enter a regular expression to enable: matched rolling or time-series indices are aggregated into one queryable wildcard pattern, hiding per-day detail.", ui.Center, func() {
		lineField(&settings.Grouping, "Index grouping regex", tr("off by default; enter a regex to enable"))
	})
	grid.row(tr("Auth"), func() {
		ui.Row().Gap(8).Children(func() {
			for _, auth := range []struct{ value, label string }{{"", "Basic"}, {apiKeyAuth, "API Key"}} {
				ui.Key(auth.label)
				if choiceButton(tr(auth.label), settings.Auth == auth.value).Clicked() && settings.Auth != auth.value {
					settings.Auth, config.Password = auth.value, ""
				}
			}
		})
	})
	if settings.Auth == apiKeyAuth {
		grid.row(tr("API Key"), func() { d.secret(&config.Password, "API Key", "Base64(id:api_key)") })
	} else {
		grid.row(trIn("connection.user", "User"), func() { lineField(&config.Username, "User", "") })
		grid.row(tr("Password"), func() { d.secret(&config.Password, "Password", "") })
	}
	d.declareSavePassword()
	d.declareDatabase()
	d.declareParameters()
	if settings != before {
		config.setElastic(settings)
	}
}

func (d *connectionDialog) declareElasticTLS() {
	config, grid := &d.config, basicGrid
	grid.certificate(lucide.ShieldCheck, "CA Certificate", func() { d.path(&config.CACert, "CA Certificate", "/path/to/ca.crt", true) })
	grid.certificate(KeyRound, "Client Auth", func() {
		d.path(&config.ClientCert, "Client certificate", "/path/to/client.crt", true)
		d.path(&config.ClientKey, "Client private key", "/path/to/client.key", true)
		hint(tr("Client certificate and private key must be provided together when etcd requires mTLS."))
	})
}

// declareElasticCheck is at the top of the advanced settings.
func (d *connectionDialog) declareElasticCheck() {
	settings := d.config.elastic()
	const label = "Disable connectivity check"
	basicGrid.explained(tr(label), "When on, connect and test skip the probe request and treat the server as reachable. Use it when the account lacks permission for the root path and any check path, or when permissions differ across clusters.", ui.Center, func() {
		if settingSwitch(label, &settings.Unchecked, 32, 18).Changed() {
			d.config.setElastic(settings)
		}
	})
}
