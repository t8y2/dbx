package main

import (
	"encoding/json"
	"errors"
	"regexp"
	"strings"

	"github.com/vivaui/viva/ui"
)

const (
	influxPort  = 8086
	influxPort3 = 8181
)

// influxSettings are what a connection to InfluxDB has of its own. Version 3 is another type,
// which the form shows as a version of the same.
type influxSettings struct {
	Version string `json:"version"` // 1, 2 or 3
	Org     string `json:"org,omitempty"`
	Path    string `json:"basePath,omitempty"` // behind a proxy
}

func (c *connectionConfig) influx() influxSettings {
	var stored struct {
		influxSettings
		Path string `json:"base_path"` // as older connections have it
	}
	_ = json.Unmarshal(c.External, &stored) // a new one has none
	settings := stored.influxSettings
	settings.Path = firstText(settings.Path, stored.Path)
	switch {
	case c.DatabaseType == "influxdb3":
		settings.Version = "3"
	case settings.Version != "2":
		settings.Version = "1"
	}
	return settings
}

func (c *connectionConfig) setInflux(settings influxSettings) {
	c.External, _ = json.Marshal(settings) // it has only texts
}

// basePath is the path of a server behind a proxy, with a slash before it and none after.
func basePath(text string) string {
	if text = strings.TrimRight(strings.TrimSpace(text), "/"); text != "" && !strings.HasPrefix(text, "/") {
		return "/" + text
	}
	return text
}

func (c *connectionConfig) completeInflux() error {
	settings := c.influx()
	settings.Path, settings.Org = basePath(settings.Path), strings.TrimSpace(settings.Org)
	c.ConnectionString, c.Database = "", strings.TrimSpace(c.Database)
	if settings.Version != "1" {
		c.Username, c.Password = "", strings.TrimSpace(c.Password)
	}
	if settings.Version != "2" {
		settings.Org = ""
	}
	c.setInflux(settings)
	if settings.Version != "2" {
		return nil
	}
	switch {
	case settings.Org == "":
		return errors.New(tr("InfluxDB 2.x organization is required"))
	case c.Password == "":
		return errors.New(tr("InfluxDB 2.x token is required"))
	case c.Database == "":
		return errors.New(tr("InfluxDB 2.x bucket is required"))
	}
	return nil
}

var influxVersions = options{{"1", "InfluxDB 1.x"}, {"2", "InfluxDB 2.x"}, {"3", "InfluxDB 3.x"}}

func (d *connectionDialog) declareInflux() {
	config, grid := &d.config, basicGrid
	settings := config.influx()
	before := settings
	grid.row(tr("Version"), func() {
		chosen, box := choose("Version", settings.Version, influxVersions)
		if box.FillWidth(); chosen != settings.Version {
			config.changeInflux(settings.Version, chosen)
			settings.Version = chosen
			d.kind = kindByProfile(config.DatabaseType)
		}
	})
	grid.row(tr("Host"), func() {
		ui.Row().FillWidth().Gap(16).Children(func() {
			ui.TextField(&config.Host, tr("Host"), "").Basis(0).Grow(2.11)
			d.number("port", "Port", &config.Port).Basis(0).Grow(1)
		})
	})
	grid.tall("API Path", func() {
		lineField(&settings.Path, "API Path", "/influxdb")
		hint("Set this when a reverse proxy such as Nginx serves InfluxDB under a sub path, for example /influxdb. Leave it empty to reach the server at the root. A trailing slash is ignored.")
	})
	d.declareUseTLS()
	switch settings.Version {
	case "1":
		grid.row(trIn("connection.user", "User"), func() { lineField(&config.Username, "User", "") })
		grid.row(tr("Password"), func() { d.secret(&config.Password, "Password", "") })
		d.declareSavePassword()
		grid.row(tr("Database"), func() { lineField(&config.Database, "Database", tr("Optional")) })
	case "2":
		grid.row(tr("Organization"), func() { lineField(&settings.Org, "Organization", "my-org") })
		grid.row(tr("Bucket"), func() { lineField(&config.Database, "Bucket", "my-bucket") })
	default:
		grid.row(tr("Database"), func() { lineField(&config.Database, "Database", "my-database") })
	}
	if settings.Version != "1" {
		grid.row(tr("Token"), func() { d.secret(&config.Password, "Token", "") })
		d.declareSavePassword()
	}
	grid.row(tr("URL Params"), func() {
		lineField(&config.URLParams, "URL Params", map[string]string{"1": "epoch=ms", "2": "precision=ns"}[settings.Version])
	})
	if settings != before {
		config.setInflux(settings)
	}
}

// changeInflux goes to another version, which logs in in another way.
func (c *connectionConfig) changeInflux(from, to string) {
	c.DatabaseType = "influxdb"
	if to == "3" {
		c.DatabaseType = "influxdb3"
	}
	if to != "1" {
		c.Username = ""
	}
	switch {
	case to == "3" && (c.Port <= 0 || c.Port == influxPort):
		c.Port = influxPort3
	case from == "3" && c.Port == influxPort3:
		c.Port = influxPort
	}
}

// declareUseTLS is the switch of the types that speak HTTP.
func (d *connectionDialog) declareUseTLS() {
	basicGrid.row("", func() { checkRow(&d.config.SSL, "SSL", "Enable encrypted connection") })
}

// metricsSettings are what a connection to VictoriaMetrics has of its own.
type metricsSettings struct {
	Path     string `json:"apiPath"`
	Lookback string `json:"lookback"` // how far back names are looked for
}

var usualMetrics = metricsSettings{"/prometheus", "1h"}

func (c *connectionConfig) metrics() metricsSettings {
	var stored struct {
		Path     *string `json:"apiPath"`
		Old      *string `json:"api_path"`
		Lookback string  `json:"lookback"`
	}
	_ = json.Unmarshal(c.External, &stored) // a new one has none
	settings := usualMetrics
	if path := cmpOr(stored.Path, stored.Old); path != nil {
		settings.Path = *path
	}
	settings.Lookback = firstText(stored.Lookback, settings.Lookback)
	return settings
}

func (c *connectionConfig) setMetrics(settings metricsSettings) {
	c.External, _ = json.Marshal(settings) // it has only texts
}

var metricsLookback = regexp.MustCompile(`^[1-9]\d*(?:ms|[smhdwy])$`)

func (c *connectionConfig) completeMetrics() error {
	settings := c.metrics()
	settings.Path, settings.Lookback = strings.TrimRight(strings.TrimSpace(settings.Path), "/"), strings.TrimSpace(settings.Lookback)
	if settings.Path != "" && !strings.HasPrefix(settings.Path, "/") {
		return errors.New(tr("The VictoriaMetrics API path must be empty or start with /."))
	}
	if !metricsLookback.MatchString(settings.Lookback) {
		return errors.New(tr("Invalid VictoriaMetrics lookback. Use a value such as 15m, 1h, or 7d."))
	}
	c.setMetrics(settings)
	c.ConnectionString, c.Database, c.Username = "", "metrics", strings.TrimSpace(c.Username)
	return nil
}

func (d *connectionDialog) declareVictoriaMetrics() {
	config, grid := &d.config, basicGrid
	settings := config.metrics()
	before := settings
	grid.row(tr("Host"), func() {
		ui.Row().FillWidth().Gap(16).Children(func() {
			ui.TextField(&config.Host, tr("Host"), "").Basis(0).Grow(2.11)
			d.number("port", "Port", &config.Port).Basis(0).Grow(1)
		})
	})
	d.declareUseTLS()
	grid.row(trIn("connection.user", "User"), func() { lineField(&config.Username, "User", "") })
	grid.row(tr("Password"), func() { d.secret(&config.Password, "Password", "") })
	d.declareSavePassword()
	grid.tall("API Path", func() {
		lineField(&settings.Path, "API Path", "/prometheus")
		hint("Use /prometheus for single-node deployments, or /select/tenantID/prometheus for clusters.")
	})
	grid.tall("Metadata Lookback", func() {
		lineField(&settings.Lookback, "Metadata Lookback", "1h")
		hint("Used for metric discovery and label columns, for example 1h or 7d. Metric previews use 1h and remain editable.")
	})
	if settings != before {
		config.setMetrics(settings)
	}
}

// takePath keeps the path of a URL for a type that is behind it, where others have the name
// of a database.
func (c *connectionConfig) takePath(path string) {
	switch c.DatabaseType {
	case "influxdb", "influxdb3":
		settings := c.influx()
		settings.Path = basePath(path)
		c.setInflux(settings)
		if settings.Version != "1" && c.Username != "" { // the token is in front of the host
			c.Username, c.Password = "", firstText(c.Password, c.Username)
		}
	case meiliStore:
		c.setMeiliPath(basePath(path))
	case "victoriametrics":
		c.setMetrics(metricsSettings{basePath(path), c.metrics().Lookback})
	}
}

// httpPath is that path, for the URL of a connection.
func (c *connectionConfig) httpPath() string {
	switch c.DatabaseType {
	case "influxdb", "influxdb3":
		return c.influx().Path
	case meiliStore:
		return c.meiliPath()
	case "victoriametrics":
		return c.metrics().Path
	}
	return ""
}

// hasPath reports whether the URL of a kind has the path of the server, and no database.
func (k *connectionKind) hasPath() bool {
	return k.isType("influxdb", "influxdb3", "victoriametrics", meiliStore)
}
