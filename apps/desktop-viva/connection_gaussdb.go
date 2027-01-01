package main

import (
	"errors"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/ui"
)

// GaussDB is reached with the driver for PostgreSQL, or in its M mode with the JDBC driver
// of its vendor.

const (
	gaussMMode  = "gaussdb-m"
	gaussMClass = "com.huawei.gaussdb.jdbc.Driver"

	gaussProduct     = "gaussdbProductProfile"
	gaussDWS         = "huawei-dws"
	gaussQuotes      = "gaussdbIdentifierQuoteStyle"
	gaussTarget      = "gaussdbTargetServerType"
	gaussParallelism = "gaussdbCountQueryDop"
)

var gaussModes = []struct{ value, name, about string }{
	{"native", "PostgreSQL compatible (built-in driver)", "Uses DBX's built-in PostgreSQL-compatible protocol for GaussDB A/PG/Oracle compatibility modes."},
	{"m-jdbc", "M mode (vendor JDBC driver)", "Uses jdbc:gaussdb with com.huawei.gaussdb.jdbc.Driver for GaussDB M mode."},
	{"dws", "Huawei DWS (native PostgreSQL-compatible driver)", "Explicitly marks this connection as Huawei DWS. The Estimated Plan Host API is enabled for this profile without pinning a GaussDB minor version; generic GaussDB and M-JDBC connections remain unsupported. It uses the built-in PostgreSQL-compatible driver. Select only for verified DWS connections."},
}

func (c *connectionConfig) gaussMode() string {
	switch {
	case strings.EqualFold(c.DriverProfile, gaussMMode):
		return "m-jdbc"
	case c.external()[gaussProduct] == gaussDWS:
		return "dws"
	}
	return "native"
}

func (c *connectionConfig) setGaussMode(mode string) {
	c.DriverProfile, c.DriverLabel, c.DriverClass, c.ConnectionString = "gaussdb", "GaussDB", "", ""
	c.setExternal(gaussProduct, nil)
	switch mode {
	case "m-jdbc":
		c.DriverProfile, c.DriverClass = gaussMMode, gaussMClass
	case "dws":
		c.setExternal(gaussProduct, gaussDWS)
	}
}

// gaussTargetServer is the node of a cluster that the JDBC driver goes to.
func (c *connectionConfig) gaussTargetServer() string {
	stored, _ := c.external()[gaussTarget].(string)
	for _, value := range []string{stored, queryParameter(c.URLParams, "targetServerType")} {
		if value = strings.ToLower(strings.TrimSpace(value)); slices.Contains([]string{"master", "slave", "any"}, value) {
			return value
		}
	}
	return "any"
}

func (c *connectionConfig) gaussQuoteStyle() string {
	if style, _ := c.external()[gaussQuotes].(string); style == "double" || style == "backtick" {
		return style
	}
	return ""
}

func (c *connectionConfig) gaussQueryDop() string {
	if dop, _ := c.external()[gaussParallelism].(float64); slices.Contains([]float64{2, 4, 8, 16}, dop) {
		return strconv.Itoa(int(dop))
	}
	return "1"
}

func (c *connectionConfig) completeGaussDB() error {
	c.ConnectionString = ""
	if c.gaussMode() != "m-jdbc" {
		c.DriverClass, c.DriverPaths = "", []string{}
		return nil
	}
	if c.DriverPaths = lines(c.DriverPaths); len(c.DriverPaths) == 0 {
		return errors.New(tr("GaussDB M mode requires the vendor JDBC driver. Select gaussdbjdbc.jar matching the server version."))
	}
	c.DriverClass = gaussMClass
	c.setExternal(gaussTarget, c.gaussTargetServer())
	return nil
}

func (w *workspace) declareGaussDB() {
	config, grid := &w.dialog.config, advancedGrid
	pick := func(label, value string, from options, about string) string {
		grid.tall(label, func() {
			ui.Row().FillWidth().Children(func() {
				var box ui.Box
				value, box = choose(label, value, from)
				box.FillWidth()
			})
			hint(tr(about))
		})
		return value
	}
	mode, about := config.gaussMode(), ""
	modes := words{}
	for _, one := range gaussModes {
		modes = append(modes, struct{ value, text string }{one.value, one.name})
		if one.value == mode {
			about = one.about
		}
	}
	if chosen := pick("Connection mode", mode, modes.options(), about); chosen != mode {
		config.setGaussMode(chosen)
	}
	jdbc := config.gaussMode() == "m-jdbc"
	if jdbc {
		w.declareJARsIn(grid, "GaussDB JDBC driver", "Select gaussdbjdbc.jar matching the server version")
		grid.row("", func() {
			hint(tr("The driver is released with each GaussDB server version. Obtain gaussdbjdbc.jar from the matching GaussDB driver package."))
		})
	}
	style := config.gaussQuoteStyle()
	if chosen := pick("Identifier compatibility", style, words{
		{"", "Auto (driver/default)"}, {"double", "Oracle/PostgreSQL (double quotes \")"}, {"backtick", "MySQL/M (backticks `)"},
	}.options(), "Auto uses JDBC driver metadata or the native GaussDB default. Select a mode manually only when generated SQL uses the wrong identifier quotes."); chosen != style {
		config.setExternal(gaussQuotes, chosen)
		if chosen == "" {
			config.setExternal(gaussQuotes, nil)
		}
	}
	if jdbc {
		target := config.gaussTargetServer()
		if chosen := pick("Target server type", target, words{
			{"master", "Master (primary)"}, {"slave", "Slave (standby)"}, {"any", "Any (no preference)"},
		}.options(), "Controls which node in a GaussDB cluster the JDBC driver connects to. Master tries the primary, slave tries a standby, any connects to whichever is available. Only applies in M (JDBC) mode."); chosen != target {
			config.setExternal(gaussTarget, chosen)
		}
	}
	dop := config.gaussQueryDop()
	if chosen := pick("Query parallelism (query_dop)", dop, options{{"1", trf("1 (%s)", tr("Disabled"))}, {"2", "2"}, {"4", "4"}, {"8", "8"}, {"16", "16"}},
		"Sets the query_dop (degree of parallelism) for row counting and result pagination on large tables. Higher values use more resources. Set to 1 (default) to disable the optimizer hint."); chosen != dop {
		config.setExternal(gaussParallelism, nil)
		if number, _ := strconv.Atoi(chosen); number > 1 {
			config.setExternal(gaussParallelism, number)
		}
	}
}
