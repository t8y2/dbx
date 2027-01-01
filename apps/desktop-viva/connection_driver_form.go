package main

import (
	"cmp"
	"errors"
	"net/netip"
	"regexp"
	"slices"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// neededDriver is the driver that the connection of the dialog needs and that is missing.
type neededDriver struct {
	of      string // the type and the profile it was asked for
	missing bool
	driver  string
}

// readNeededDriver finds out whether the driver is there, once for each kind of driver.
func (w *workspace) readNeededDriver() {
	d := &w.dialog
	of := d.config.DatabaseType + " " + d.config.DriverProfile
	if d.config.DatabaseType == "sqlite" {
		of = "sqlite over SSH"
	}
	if d.needs.of == of || !d.limits.loaded {
		return
	}
	d.needs = neededDriver{of: of}
	config := d.config
	config.Layers, config.ProductionDatabases = slices.DeleteFunc(slices.Clone(config.Layers), func(l transportLayer) bool {
		return config.DatabaseType != "sqlite" || l.Type != sshLayer // which is what a file needs a driver for
	}), []string{}
	config.DriverPaths, config.JavaOptions = []string{}, []string{}
	draft, err := d.limits.draft(&config)
	if err != nil {
		return
	}
	w.background.run(func() func() {
		var missing *struct {
			Driver string `json:"driver"`
		}
		err := w.core.call("drivers.missing", map[string]any{"draft": draft}, &missing)
		return func() {
			if n := &w.dialog.needs; err == nil && missing != nil && n.of == of {
				n.missing, n.driver = true, missing.Driver
			}
		}
	})
}

// visitDrivers shows the driver manager in place of the dialog, which comes back after it.
func (w *workspace) visitDrivers(tab driverTab, key string) {
	w.dialog.away, w.dialog.explain = true, false
	w.openDrivers(tab, key)
}

// declareNeededDriver tells how to get a driver that is missing.
func (w *workspace) declareNeededDriver() {
	w.readNeededDriver()
	n := &w.dialog.needs
	if !n.missing {
		return
	}
	basicGrid.row("", func() {
		w.declareDriverHint("Install the required driver from ", " in the top toolbar before connecting.", n.driver)
	})
}

func (w *workspace) declareDriverHint(before, after, driver string) {
	ui.Flow().FillWidth().Items(ui.Center).Children(func() {
		word := func(text string) { ui.Text(text).FontSize(12).LineHeight(20).Color(mutedInk) }
		words := func(text string) {
			for part := range strings.SplitAfterSeq(text, " ") {
				if part != "" {
					word(part)
				}
			}
		}
		words(tr(before))
		link := ui.ButtonBase(tr("Driver Manager")).Focus(focusLook()).Children(func() {
			ui.Text(tr("Driver Manager")).FontSize(12).LineHeight(20).Color(primaryInk)
		}).Draw(func(d *ui.DrawContext) {
			d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y + d.Rect.Height - 4, Width: d.Rect.Width, Height: 1}, primaryInk)
		})
		if link.Clicked() {
			w.visitDrivers(agentTab, driver)
		}
		words(tr(after))
	})
}

// segments is a choice of which the chosen one looks raised.
func segments(label, value string, from options) string {
	ui.Row().FillWidth().Height(32).Pad(2).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
		for _, option := range from {
			ui.Key(label + option.value)
			tint := mutedInk
			segment := ui.TabBase(&value, option.value, option.name).Basis(0).Grow(1).FillHeight().Items(ui.Center).Justify(ui.Center).Radius(4).Focus(focusLook())
			if value == option.value {
				tint = ink
				segment.Background(paper).Shadow(gfx.ShadowSM)
			} else if segment.State().Hovered {
				tint = ink
			}
			segment.Children(func() { ui.Text(option.name).FontSize(14).Color(tint).Ellipsis() })
		}
	})
	return value
}

// choices are buttons of which one is pressed, with a hint after them.
func choices(value string, about string, from options) string {
	chosen := value
	ui.Flow().Gap(8).Items(ui.Center).Children(func() {
		for _, option := range from {
			ui.Key(option.value)
			if choiceButton(option.name, value == option.value).Clicked() {
				chosen = option.value
			}
		}
		if about != "" {
			help(about)
		}
	})
	return chosen
}

// declareModes offers the kinds that share an entry of the list with this one.
func (d *connectionDialog) declareModes() {
	for _, shared := range kindModes {
		if d.kind.entry().profile != shared.modes[0].value || d.kind.isType("ignite", "ignite3", "influxdb", "influxdb3") {
			continue
		}
		basicGrid.row(shared.label, func() {
			if mode := choices(d.kind.profile, "", shared.modes.called("oceanbase", tr("MySQL Mode")).called("oceanbase-oracle", tr("Oracle Mode"))); mode != d.kind.profile {
				d.changeMode(kindByProfile(mode))
			}
		})
	}
}

// declareIgnite chooses the version, of which each has a driver of its own.
func (d *connectionDialog) declareIgnite() {
	basicGrid.tall("Ignite version", func() {
		ui.Row().FillWidth().Gap(8).Children(func() {
			for _, version := range []struct{ profile, name string }{{"ignite", "Ignite 2.x"}, {"ignite3", "Ignite 3.x"}} {
				ui.Key(version.profile)
				card := ui.ButtonBase(tr(version.name)).Basis(0).Grow(1).Height(42).PadX(13).Items(ui.Center).Justify(ui.Start).Radius(6).Border(1, hairline).Focus(focusLook())
				if d.kind.is(version.profile) {
					card.Border(1, primaryInk).Background(primaryInk.WithAlpha(0.05)).Shadow(gfx.ShadowSM)
				} else {
					card.Background(paper).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.5)))
				}
				card.Children(func() {
					ui.Text(tr(version.name)).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
				})
				if card.Clicked() && !d.kind.is(version.profile) {
					d.changeMode(kindByProfile(version.profile))
				}
			}
		})
	})
}

// changeMode goes to another kind of the same product, which can be of a saved connection
// too. The server is still the one the user has entered.
func (d *connectionDialog) changeMode(to *connectionKind) {
	was, before := d.kind, d.config
	config := &d.config
	d.kind = to
	config.become(to)
	config.Host = before.Host
	if before.Port != was.port {
		config.Port = before.Port
	}
	if before.Username != was.user && !to.is("gbase", "gbase8s", "gbase8c") {
		config.Username = before.Username
	}
	d.forget()
}

var driverModeOptions = map[string]struct {
	about string
	from  words
}{
	"dameng": {"Use the bundled driver for DM8. For DM6 or another compatible version, select its official JDBC JAR.",
		words{{"", "Bundled DM8"}, {damengCustom, "DM6 / Custom JAR"}}},
	"goldendb": {"Use the bundled MySQL driver for direct node access. For GoldenDB official cluster URLs (e.g. jdbc:goldendb:masterslave://...), select the official GoldenDB JDBC JAR.",
		words{{"", "Bundled MySQL"}, {goldenCustom, "GoldenDB / Custom JAR"}}},
	"sqlserver": {"For SQL Server instances limited to TLS 1.0, login-only encryption, or no encryption.\nSome features may be limited; use only on trusted networks.",
		words{{"", "Auto"}, {sqlLegacy, "Legacy"}}},
}

// declareDriverMode chooses between the drivers of a type.
func (d *connectionDialog) declareDriverMode() {
	mode, ok := driverModeOptions[d.kind.databaseType]
	if !ok {
		return
	}
	config, now := &d.config, ""
	if config.customDriver() || config.DatabaseType == "sqlserver" && config.legacySQLServer() {
		now = mode.from[1].value
	}
	basicGrid.row(tr("Driver"), func() {
		chosen := choices(now, mode.about, mode.from.options())
		if chosen == now {
			return
		}
		switch {
		case config.DatabaseType == "sqlserver":
			config.DriverProfile, config.DriverLabel = "sqlserver", "SQL Server"
			if chosen != "" {
				config.DriverProfile, config.DriverLabel = sqlLegacy, "SQL Server legacy compatibility component"
			}
		case chosen == damengCustom:
			config.useDriver(chosen, damengClass)
		case chosen == goldenCustom:
			config.useDriver(chosen, goldenClass)
		default:
			config.useDriver(d.kind.storedProfile(), "")
		}
	})
}

// declareAddress is the part of the form of a server that says which it is.
func (w *workspace) declareAddress() {
	d := &w.dialog
	config, kind, grid := &d.config, d.kind, basicGrid
	if kind.isType("oracle") && config.oracleMode() == oracleTNS {
		return
	}
	if kind.hasHosts() {
		d.declareHosts()
	} else {
		grid.row(tr("Host"), func() {
			ui.Row().FillWidth().Gap(16).Children(func() {
				ui.TextField(&config.Host, tr("Host"), "").Basis(0).Grow(2.11)
				d.number("port", "Port", &config.Port).Basis(0).Grow(1)
			})
		})
	}
	if !config.customDriver() || kind.isType("h2") {
		return
	}
	example := config.damengURL()
	if kind.isType("goldendb") {
		example = config.goldenURL()
	}
	grid.row("JDBC URL", func() { lineField(&config.ConnectionString, "JDBC URL", example) })
}

// declareServerName is the name some servers have beside their address.
func (d *connectionDialog) declareServerName() {
	switch config := &d.config; d.kind.databaseType {
	case "gbase8s":
		basicGrid.tall("GBASEDBTSERVER", func() {
			lineField(&config.GBaseServer, "GBASEDBTSERVER", "gbase01")
			hint(tr("Must match the server DBSERVERNAME or DBSERVERALIASES."))
		})
	case "informix":
		basicGrid.row("INFORMIXSERVER", func() { lineField(&config.InformixServer, "INFORMIXSERVER", "ol_informix1170") })
	}
}

func (d *connectionDialog) declareDatabase() {
	config, kind, grid := &d.config, d.kind, basicGrid
	if !kind.hasDatabase() {
		return
	}
	label, placeholder := "Database", tr("Optional")
	switch {
	case kind.isType("oracle") && config.oracleMode() == oracleTNS:
		label, placeholder = "Network Alias", tr("Alias from tnsnames.ora")
	case kind.isType("oracle"):
		label, placeholder = "Service/SID", trf("Optional, defaults to %s", "ORCL")
	case kind.isType("h2"):
		placeholder = tr("Optional, defaults to test")
	case kind.needsDatabase() != "":
		placeholder = tr("Required, enter an existing database")
	case kind.defaultDatabase != "":
		placeholder = trf("Optional, defaults to %s", kind.defaultDatabase)
	}
	if !kind.isType("saphana") {
		grid.row(tr(label), func() { lineField(&config.Database, label, placeholder) })
		return
	}
	given := hasParameter(strings.ReplaceAll(config.URLParams, ";", "&"), "databasename")
	grid.tall("Tenant database", func() {
		field := lineField(&config.Database, "Tenant database", placeholder)
		if given {
			off(field)
			hint(tr("The databaseName connection parameter takes precedence. Remove it to enter the tenant database name here."))
			return
		}
		hint(tr("To connect to a tenant, enter its database name (databaseName) here and use the SQL port configured on the server."))
	})
}

// declareOwn has the settings that only one type has, below those all have.
func (w *workspace) declareOwn() {
	d := &w.dialog
	config, grid := &d.config, basicGrid
	switch {
	case d.kind.isType("cnosdb"):
		grid.tall("CnosDB Tenant", func() {
			tenant := config.tenant()
			typed := d.text("tenant", tenant)
			if lineField(typed, "CnosDB Tenant", "cnosdb"); strings.TrimSpace(*typed) != tenant {
				config.setTenant(*typed)
			}
			hint(tr("Multi-tenant isolation namespace, not the login username. Optional; defaults to cnosdb for open-source deployments."))
		})
	case d.kind.isType("spanner"):
		d.declareSpanner()
	case d.kind.isType("oracle"):
		d.declareOracle()
	case d.kind.isHive():
		d.declareHive()
	}
	w.declareNeededDriver()
	if d.kind.isType("firebird") {
		d.declareCharset("Charset", "charSet", []string{"UTF8", "GBK", "GB18030", "BIG5", "ISO8859_1", "Cp1252"},
			"Controls the connection charset and decoding of CHARACTER SET NONE fields. For GBK or other legacy data stored in ISO8859_1 fields, also set Legacy data encoding.")
		d.declareCharset("Legacy data encoding", "dataCharset", []string{"GBK", "GB18030", "BIG5"},
			"For fields declared as ISO8859_1 but stored as GBK or another encoding. Select ISO8859_1 as the connection charset. SQL writes use this encoding, and text and comments are decoded with it.")
	}
	d.declareDataCharset()
	d.declareParameters()
	if d.kind.isType("dameng") {
		grid.tall("JVM system properties", func() {
			d.multiline(&config.JavaOptions, "JVM system properties", "-Djava.net.preferIPv4Stack=true", 64)
			hint(tr("One -Dkey or -Dkey=value per line. Values with spaces do not need shell quotes."))
		})
	}
	about := ""
	switch {
	case d.kind.isType("dameng") && config.customDriver():
		about = "Select a Dameng JDBC JAR from a licensed source. The custom driver is isolated inside the Dameng agent and does not require the generic JDBC plugin."
	case d.kind.isType("goldendb") && config.customDriver():
		about = "Select an official GoldenDB JDBC JAR. The custom driver is isolated inside the GoldenDB agent and preserves native GoldenDB import/export and metadata features."
	case d.kind.isType("sundb"):
		about = "The SunDB Agent ships the vendor JDBC driver, so no JAR is needed (driver class csii.sundb.jdbc.SundbDriver). Provide a JAR here only to load a newer vendor driver; custom drivers are loaded in isolation inside the Agent."
	case d.kind.isType("gbase8c"):
		about = "The GBase 8c Agent ships the vendor JDBC driver, so no JAR is needed (driver class com.gbase8c.Driver). Provide a JAR here only to load a newer vendor driver; custom drivers are loaded in isolation inside the Agent."
	case d.kind.isType("bigquery", "prestosql"):
		about = jdbcPluginHint
	}
	if about != "" {
		w.declareJARs()
		w.declareDriverClass(classExample)
		w.declareDriverLinks(about, !d.kind.isType("dameng", "goldendb"))
	}
	if d.kind.isType("sqlserver") {
		d.declareInitScript("SET ARITHABORT ON;", "SQL statements run each time the connection is opened; use them for session settings such as SET ARITHABORT ON.")
	}
}

// text is what is typed in a field that shows a value in another form. It starts over when
// the value comes from elsewhere.
func (f *fieldStates) text(name, value string) *string {
	typed := f.texts[name]
	if typed == nil {
		typed = new(value)
		f.texts[name] = typed
	}
	return typed
}

// multiline edits a list as lines. What is typed is kept as it is until it is saved.
func (d *connectionDialog) multiline(of *[]string, label, placeholder string, height float32) ui.Box {
	text := strings.Join(*of, "\n")
	before := text
	area := ui.TextArea(&text, tr(label), tr(placeholder)).FillWidth().Height(height)
	if text != before {
		if *of = strings.Split(text, "\n"); text == "" {
			*of = nil
		}
	}
	return area
}

func (d *connectionDialog) declareInitScript(placeholder, about string) {
	basicGrid.tall("Init Script", func() {
		ui.TextArea(&d.config.InitScript, tr("Init Script"), tr(placeholder)).FillWidth().Height(76)
		hint(tr(about))
	})
}

// declareCharset chooses a character set that is kept in the parameters.
func (d *connectionDialog) declareCharset(label, name string, known []string, about string) {
	config := &d.config
	basicGrid.tall(label, func() {
		value := queryParameter(config.URLParams, name)
		from := options{{"", tr("Default")}}
		if value != "" && !slices.Contains(known, value) {
			known = append([]string{value}, known...)
		}
		for _, charset := range known {
			from = append(from, struct{ value, name string }{charset, charset})
		}
		ui.Row().FillWidth().Children(func() {
			chosen, box := choose(label, value, from)
			if box.FillWidth(); chosen != value {
				config.URLParams = setQueryParameter(config.URLParams, name, chosen)
			}
		})
		hint(tr(about))
	})
}

func (d *connectionDialog) declareOracle() {
	config, grid := &d.config, basicGrid
	if config.oracleMode() == oracleTNS {
		grid.tall("TNS_ADMIN", func() {
			directory, _ := config.tnsAdmin()
			before := directory
			ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
				ui.TextField(&directory, "TNS_ADMIN", tr("Directory containing tnsnames.ora")).Basis(0).Grow(1)
				if squareButton(tr("Select the TNS_ADMIN directory"), lucide.FolderOpen).Clicked() {
					chosen, err := app.OpenDirectory(app.OpenDirectoryOptions{Title: "Select the TNS_ADMIN directory"})
					if err == nil && chosen != "" {
						directory = chosen
					}
				}
			})
			if directory != before {
				config.setTNSAdmin(directory)
			}
			hint(tr("The DBX backend/Oracle agent reads this path. Desktop paths are local; Web and Docker paths are on the server."))
		})
	}
	grid.row(tr("Connection Mode"), func() {
		mode := config.oracleMode()
		if chosen := segments("Connection Mode", mode, options{{oracleService, tr("Service Name")}, {oracleSID, "SID"}, {oracleTNS, "TNS"}}); chosen != mode {
			config.OracleType = chosen
		}
	})
}

// declareAdministrator is the way in for the user SYS.
func (d *connectionDialog) declareAdministrator() {
	if !d.kind.isType("oracle") {
		return
	}
	const about = "Connect with Oracle's high-level administrative privilege for tasks such as starting, stopping and recovering a database. Usually leave off for queries and development. The account must already have SYSDBA privilege. DBX enables it automatically for SYS accounts."
	advancedGrid.explained("SYSDBA", about, ui.Center, func() {
		sys := d.config.isSys()
		on := d.config.SysDBA || sys
		box := checkRow(&on, "SYSDBA", "Connect as administrator")
		if sys {
			box.Disabled(true)
			return
		}
		d.config.SysDBA = on
	})
}

func (d *connectionDialog) declareLegacyCharset() {
	if !d.kind.isType("oracle") || d.config.DriverProfile == "oci" {
		return
	}
	const label, name = "Legacy encoding compatibility", "DBX_LEGACY_CHARSET"
	config := &d.config
	advancedGrid.tall(label, func() {
		value := ""
		for _, p := range parseParameters(config.URLParams, queryParameters).entries {
			if strings.EqualFold(strings.TrimSpace(p.key), name) {
				value = strings.ToUpper(strings.TrimSpace(p.value))
				break
			}
		}
		from := options{{"", tr("Default (recommended)")}}
		for _, charset := range []string{"ZHS16GBK", "ZHS32GB18030", "AL32UTF8", "ZHT16MSWIN950"} {
			from = append(from, struct{ value, name string }{charset, charset})
		}
		ui.Row().FillWidth().Children(func() {
			chosen, box := choose(label, value, from)
			if box.FillWidth(); chosen != value {
				rest := editList(config.URLParams, queryParameters, func(p *parameter) bool { return !strings.EqualFold(strings.TrimSpace(p.key), name) })
				config.URLParams = setQueryParameter(rest, name, chosen)
			}
		})
		hint(tr("Only for legacy text in US7ASCII databases. Use the Thin driver and select the encoding verified from the original data."))
	})
}

func (d *connectionDialog) declareSpanner() {
	config, grid := &d.config, basicGrid
	grid.row("", func() {
		hint(tr("Leave the host empty for Google Cloud. For the local emulator, set the host to localhost with port 9010; plaintext gRPC is enabled automatically for loopback hosts."))
	})
	const names, path = "Resource IDs", "Resource path"
	if d.spanner == "" {
		if d.spanner = names; strings.TrimSpace(config.Database) != "" && !spannerPath.MatchString(strings.Trim(config.Database, "/ ")) {
			d.spanner = path
		}
	}
	grid.row(tr("Connection Mode"), func() {
		d.spanner = segments("Connection Mode", d.spanner, options{{names, tr(names)}, {path, tr(path)}})
	})
	if d.spanner == path {
		grid.row(tr(path), func() {
			lineField(&config.Database, path, "projects/my-project/instances/my-instance/databases/my-database")
		})
	} else {
		parts := spannerNames(config.Database)
		before := parts
		for i, label := range []string{"Project ID", "Instance ID", "Database ID"} {
			grid.row(tr(label), func() { lineField(&parts[i], label, tr([]string{"my-project", "my-instance", "my-database"}[i])) })
		}
		if parts != before {
			config.Database = spannerDatabase(parts)
		}
	}
	grid.row("", func() {
		hint(tr("Authentication uses Application Default Credentials. To use a service account key file, add credentials=/path/key.json to URL Params."))
	})
}

func (d *connectionDialog) declareHive() {
	config, grid := &d.config, basicGrid
	login := config.hiveLogin()
	login.kerberos = login.kerberos || d.kerberos // which has no principal yet
	before := login
	ldap, mechanism := config.impalaLDAP()
	impala := d.kind.isType("impala")
	const none, password, kerberos = "None", "LDAP", "Kerberos"
	mode := none
	switch {
	case login.kerberos:
		mode = kerberos
	case impala && ldap:
		mode = password
	}
	grid.row(tr("Auth"), func() {
		from := options{{none, tr(none)}, {kerberos, tr(kerberos)}}
		if impala {
			from = options{{none, tr(none)}, {password, password}, {kerberos, tr(kerberos)}}
		}
		chosen := segments("Auth", mode, from)
		if chosen == mode {
			return
		}
		mode = chosen
		login.kerberos = mode == kerberos
		d.kerberos = login.kerberos
		if !login.kerberos {
			login.principal, login.krb5, login.jaas, login.ticketCache = "", "", "", false
		}
		if impala && mode != kerberos {
			config.setImpalaLDAP(mode == password)
		}
	})
	if mode == none && impala && mechanism {
		hint(tr("The built-in Impala driver does not enable LDAP from AuthMech=3. For LDAP authentication, select LDAP above."))
	}
	if mode == kerberos {
		example := "hive/_HOST@EXAMPLE.COM"
		if impala {
			example = "impala/_HOST@EXAMPLE.COM"
		}
		grid.row(tr("Principal"), func() { lineField(&login.principal, "Principal", example) })
		file := func(label, placeholder, browse string, value *string) {
			grid.row(tr(label), func() {
				ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
					ui.TextField(value, tr(label), placeholder).Basis(0).Grow(1)
					d.browse(value, tr(browse), true)
				})
			})
		}
		file("krb5.conf", "/etc/krb5.conf", "Choose krb5.conf", &login.krb5)
		file("JAAS", "/etc/hive-jaas.conf", "Choose JAAS config", &login.jaas)
		grid.row(tr("Ticket Cache"), func() { checkRow(&login.ticketCache, "Ticket Cache", "Set useSubjectCredsOnly=false") })
		grid.tall("JVM Options", func() {
			ui.TextArea(&login.options, tr("JVM Options"), "-Dsun.security.krb5.debug=true").FillWidth().Height(64)
		})
	}
	if login != before {
		config.setHiveLogin(login)
	}
}

// Files.

func (w *workspace) declareFileDatabase() {
	d := &w.dialog
	config, kind, grid := &d.config, d.kind, basicGrid
	placeholder := "/path/to/database.mv.db"
	switch kind.databaseType {
	case "duckdb":
		placeholder = "/path/to/database.duckdb or :memory:"
	case "access":
		placeholder = "/path/to/database.accdb"
	}
	grid.row(tr("File Path"), func() {
		ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
			ui.TextField(&config.Host, tr("File Path"), tr(placeholder)).Basis(0).Grow(1)
			d.browse(&config.Host, tr("Browse"), true)
			if kind.isType("duckdb") {
				d.create(&config.Host, "Create DuckDB file", "database.duckdb")
			}
		})
		if kind.isType("duckdb") {
			hint(tr("Use :memory: to create an in-memory SQLite or DuckDB database."))
		}
	})
	if kind.isType("duckdb") {
		grid.tall("Engine version", func() {
			profile := "duckdb"
			if config.DriverProfile == duckdbPreview {
				profile = duckdbPreview
			}
			if chosen := choices(profile, "", options{{"duckdb", tr("DuckDB 1.5.6")}, {duckdbPreview, tr("DuckDB 2.0.1")}}); chosen != profile {
				config.DriverProfile = chosen
			}
			if profile == duckdbPreview {
				caution(trf("Databases created by DuckDB 2.0.1 use the 2.0 storage format, which 1.x cannot open, and some SQL syntax and defaults differ from %s. Existing database files stay readable.", "1.5.6"))
			}
		})
		d.declareInitScript("INSTALL quack;\nLOAD quack;\nATTACH 'quack:host' AS remote (TOKEN '...');",
			"SQL statements run each time the connection is opened (INSTALL/LOAD, SET, CREATE SECRET, ATTACH ...). Databases attached here appear in the sidebar.")
		w.declareNeededDriver()
		return
	}
	user, password, example := trIn("connection.user", "User"), "Password", "sa"
	if kind.isType("access") {
		user, password, example = "User (optional)", "Password (optional)", ""
	}
	grid.row(tr(user), func() { lineField(&config.Username, "User", tr(example)) })
	grid.row(tr(password), func() { d.secret(&config.Password, "Password", "") })
	d.declareSavePassword()
	if kind.isType("access") {
		w.declareNeededDriver()
	}
}

// create is the button that names a file that does not have to be there.
func (d *connectionDialog) create(value *string, name, suggested string) {
	if !squareButton(tr(name), lucide.FilePlus2).Clicked() {
		return
	}
	path, err := app.SaveFile(app.SaveFileOptions{Title: name, SuggestedName: suggested})
	switch {
	case path != "":
		*value = path
	case err != nil && !errors.Is(err, app.ErrCanceled):
		d.said(err.Error(), true)
	}
}

func (w *workspace) declareH2() {
	d := &w.dialog
	config, grid := &d.config, basicGrid
	file := config.isH2File()
	mode := map[bool]string{true: "file", false: "tcp"}[file]
	grid.row(tr("Connection Mode"), func() {
		if chosen := choices(mode, "", options{{"file", tr("File")}, {"tcp", "TCP"}}); chosen != mode {
			config.setH2File(chosen == "file")
		}
	})
	grid.row(tr("Driver"), func() {
		profile := map[string]string{"h2-v1": "h2-v1", "h2-v2": "h2-v2", "h2-legacy": "h2-v2", "h2-v3": "h2-v3", h2Custom: h2Custom}[config.DriverProfile]
		chosen := choices(profile, "", options{{"", tr("Auto")}, {"h2-v1", tr("H2 1.x")}, {"h2-v2", "H2 2.0–2.1"}, {"h2-v3", "H2 2.2+"}, {h2Custom, tr("Custom JAR")}})
		if chosen != profile {
			address := config.ConnectionString
			config.useDriver(firstText(chosen, "h2"), map[string]string{h2Custom: h2Class}[chosen])
			config.ConnectionString = address
		}
	})
	if config.DriverProfile == h2Custom {
		w.declareJARs()
		w.declareDriverClass(h2Class)
	}
	if config.isH2File() {
		w.declareNeededDriver()
		w.declareFileDatabase()
		return
	}
	w.declareServer()
}

// JDBC.

const (
	classExample   = "Most drivers auto-register; use com.vendor.jdbc.Driver if needed"
	jdbcPluginHint = "Install the DBX JDBC plugin first. For drivers with external dependencies, install from Maven in Driver Manager or import the driver and all dependency JARs together."
)

func (w *workspace) declareJDBCDriver() {
	d := &w.dialog
	config, kind, grid := &d.config, d.kind, basicGrid
	modes := jdbcModesOf(kind)
	if len(modes) > 1 {
		now := config.jdbcMode(modes)
		grid.row(tr("Connection Mode"), func() {
			from := options{}
			for _, mode := range modes {
				from = append(from, struct{ value, name string }{mode.name, mode.name})
			}
			if chosen := choices(modes[now].name, "", from); chosen != modes[now].name {
				d.urls[modes[now].name] = config.ConnectionString
				for _, mode := range modes {
					if mode.name != chosen {
						continue
					}
					config.ConnectionString = firstText(d.urls[mode.name], mode.url)
					if class := strings.TrimSpace(config.DriverClass); class == "" || class == modes[now].class {
						config.DriverClass = mode.class
					}
				}
			}
		})
		if about := modes[now].about; about != "" {
			grid.row("", func() {
				hint(tr(about))
				w.declareDriverHint("Install or uninstall the default runtime in ", ". Manually selected compatible driver paths take precedence.", kind.profile)
			})
		}
	}
	grid.row("JDBC URL", func() { lineField(&config.ConnectionString, "JDBC URL", "jdbc:postgresql://localhost:5432/database") })
	if kind.is("jdbc") && config.ConnectionString == "" {
		grid.row("", func() { d.builder.declare(&d.fieldStates, func(url string) { config.ConnectionString = url }) })
	}
	if kind.is("jdbcx") {
		grid.tall("JDBCX extensions", func() {
			on := config.jdbcxPrivileged()
			card := ui.Row().FillWidth().Gap(16).PadX(12).PadY(8).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2))
			if on {
				card.Border(1, warning.WithAlpha(0.6)).Background(warning.WithAlpha(0.1))
			}
			card.Children(func() {
				ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
					ui.Text(tr("Allow high-privilege extensions")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
					hint(tr("Disabled by default. Enabling allows Shell, Script, Web, MCP, and other extensions to execute local commands or access the network."))
				})
				if settingSwitch("Allow high-privilege extensions", &on, 32, 18).Changed() {
					config.setJDBCXPrivileged(on)
				}
			})
		})
	}
	user := "sa"
	if kind.is("dremio", "phoenix") {
		user = ""
	}
	grid.row(trIn("connection.user", "User"), func() { lineField(&config.Username, "User", tr(user)) })
	grid.row(tr("Password"), func() { d.secret(&config.Password, "Password", "") })
	d.declareSavePassword()
	w.declareJARs()
	w.declareDriverClass(classExample)
	about := jdbcPluginHint
	if kind.is("phoenix") {
		about = ""
	}
	w.declareDriverLinks(about, true)
	d.declareParameters()
}

// declareJARs chooses the driver of the user's own: one that was imported, or its files.
func (w *workspace) declareJARs() {
	w.declareJARsIn(basicGrid, "Driver JARs", "/path/to/driver.jar\n/path/to/another-driver.jar")
}

func (w *workspace) declareJARsIn(grid formGrid, label, example string) {
	d, store := &w.dialog, &w.drivers.jdbc
	config := &d.config
	if !d.asked {
		d.asked = true
		w.readJDBC(false)
	}
	grid.tall(label, func() {
		ui.Column().FillWidth().Gap(8).Children(func() {
			if choices := store.classpaths(); len(choices) > 0 {
				from := options{{"", tr("Choose imported driver")}}
				now := ""
				for _, choice := range choices {
					from = append(from, struct{ value, name string }{choice.id, choice.name})
					if now == "" && !slices.ContainsFunc(choice.paths, func(path string) bool { return !slices.Contains(config.DriverPaths, path) }) {
						now = choice.id
					}
				}
				ui.Row().FillWidth().Children(func() {
					chosen, box := choose("Driver JARs", now, from)
					if box.FillWidth(); chosen == now {
						return
					}
					for _, choice := range choices {
						if choice.id != chosen {
							continue
						}
						for _, path := range choice.paths {
							if !slices.Contains(config.DriverPaths, path) {
								config.DriverPaths = append(slices.Clone(config.DriverPaths), path)
							}
						}
					}
				})
			}
			custom := config.customDriver() || d.kind.isType("gaussdb")
			ui.Row().FillWidth().Height(36).PadX(12).Gap(8).Items(ui.Center).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
				ui.Text(tr("Manual classpath")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
				ui.Row().Height(20).PadX(7).Items(ui.Center).Radius(10).Border(1, hairline).Children(func() {
					ui.Text(trf("%d paths", len(lines(config.DriverPaths)))).FontSize(10).Weight(gfx.WeightMedium).Color(ink)
				})
				ui.Spacer()
				open := d.manual || (custom || d.kind.isType("bigquery")) && len(lines(config.DriverPaths)) == 0
				if settingSwitch("Manual classpath", &open, 32, 18).Changed() {
					d.manual = open
				}
			})
			if !d.manual && !((custom || d.kind.isType("bigquery")) && len(lines(config.DriverPaths)) == 0) {
				return
			}
			d.manual = true
			ui.Row().FillWidth().Gap(4).Children(func() {
				d.multiline(&config.DriverPaths, label, example, 52).Basis(0).Grow(1)
				if squareButton(tr("Choose JDBC driver JAR"), lucide.FolderOpen).Clicked() {
					paths, err := app.OpenFiles(app.OpenFileOptions{Title: "Choose JDBC driver JAR", AllowMultiple: true, Filters: []app.FileFilter{{Name: "JDBC Driver", Pattern: "*.jar"}}})
					if _, ok := w.picked(paths, err); ok {
						config.DriverPaths = append(lines(config.DriverPaths), paths...)
					}
				}
			})
		})
	})
}

func (w *workspace) declareDriverClass(example string) {
	basicGrid.row(tr("Driver Class (optional)"), func() {
		lineField(&w.dialog.config.DriverClass, "Driver Class (optional)", tr(example))
	})
}

func (w *workspace) declareDriverLinks(about string, documented bool) {
	basicGrid.row("", func() {
		ui.Column().FillWidth().Gap(8).Children(func() {
			if about != "" {
				hint(tr(about))
			}
			ui.Flow().Gap(8).Children(func() {
				if compactButton("Driver Manager", &lucide.FolderOpen).Clicked() {
					if w.dialog.kind.is("phoenix") {
						w.visitDrivers(agentTab, "phoenix")
					} else {
						w.visitDrivers(jdbcTab, "")
					}
				}
				label, address := "View JDBC docs", "https://dbxio.com"
				if w.dialog.kind.is("phoenix") {
					label, address = "View Phoenix docs", "https://phoenix.apache.org/docs/fundamentals/client-classpath-and-jdbc-url/"
				}
				if documented && compactButton(label, &lucide.ExternalLink).Clicked() {
					w.report(app.OpenURL(address))
				}
			})
		})
	})
}

// classpath is a driver that was imported, with its files.
type classpath struct {
	id, name string
	paths    []string
}

func (s *jdbcStore) classpaths() []classpath {
	var all []classpath
	bundle := func(b *jdbcBundle, name string) {
		c := classpath{id: b.ID, name: name}
		for _, file := range b.Files {
			c.paths = append(c.paths, file.Path)
		}
		all = append(all, c)
	}
	for i := range s.Maven {
		bundle(&s.Maven[i], s.Maven[i].Coordinate)
	}
	for i := range s.Local {
		bundle(&s.Local[i], s.Local[i].Name)
	}
	for _, file := range s.Drivers {
		if file.Bundle == "" {
			all = append(all, classpath{file.Path, file.Name, []string{file.Path}})
		}
	}
	slices.SortStableFunc(all, func(a, b classpath) int { return cmp.Compare(strings.ToLower(a.name), strings.ToLower(b.name)) })
	return all
}

// urlBuilder makes the JDBC URL of a database that is common.
type urlBuilder struct {
	open           bool
	profile        string
	host, database string
	port           int
}

var (
	builtHost    = regexp.MustCompile(`^[^\s/@\\?#;,%=]+$`)
	builtService = regexp.MustCompile(`^[a-zA-Z0-9._$-]+$`)
)

func (b *urlBuilder) url() string {
	host, database := strings.TrimSpace(b.host), strings.TrimSpace(b.database)
	kind := kindByProfile(b.profile)
	if kind == nil || !builtHost.MatchString(host) || b.port < 1 || b.port > 65535 || database == "" ||
		kind.is("oracle") && !builtService.MatchString(database) {
		return ""
	}
	if strings.Contains(host, ":") {
		if _, err := netip.ParseAddr(strings.Trim(host, "[]")); err != nil {
			return ""
		}
	}
	config := connectionConfig{DatabaseType: kind.databaseType, DriverProfile: kind.profile, Host: host, Port: b.port, Database: database}
	return config.jdbcURL(kind, false)
}

func (b *urlBuilder) declare(fields *fieldStates, apply func(string)) {
	kinds := options{}
	for _, profile := range []string{"postgres", "mysql", "mariadb", "sqlserver", "oracle"} {
		kinds = append(kinds, struct{ value, name string }{profile, kindByProfile(profile).label})
	}
	if b.profile == "" {
		b.profile, b.port = "postgres", 5432
	}
	ui.Column().FillWidth().PadX(12).PadY(8).Gap(12).Radius(4).Border(1, hairline).Children(func() {
		head := ui.ButtonBase(tr("Build a JDBC URL")).FillWidth().Gap(6).Items(ui.Center).Focus(focusLook()).Children(func() {
			icon := lucide.ChevronRight
			if b.open {
				icon = lucide.ChevronDown
			}
			ui.Icon(icon).Size(12, 12).Color(ink)
			ui.Text(tr("Build a JDBC URL")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
		})
		if head.Clicked() {
			b.open = !b.open
		}
		if !b.open {
			return
		}
		labelled := func(label string, field func()) {
			ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
				ui.Text(tr(label)).FontSize(12).Color(ink)
				field()
			})
		}
		ui.Row().FillWidth().Gap(8).Children(func() {
			labelled("Type", func() {
				chosen, box := choose("Type", b.profile, kinds)
				if box.FillWidth(); chosen != b.profile {
					b.profile, b.port = chosen, kindByProfile(chosen).port
				}
			})
			labelled("Host", func() { lineField(&b.host, "Host", "localhost") })
			labelled("Port", func() { fields.number("built port", "Port", &b.port).FillWidth() })
		})
		name := "Database"
		if b.profile == "oracle" {
			name = "Service Name"
		}
		ui.Row().FillWidth().Children(func() { labelled(name, func() { lineField(&b.database, name, "") }) })
		url := b.url()
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			ui.Wrap(url).FontSize(12).LineHeight(16).Mono().Color(mutedInk).Basis(0).Grow(1)
			if enabled(compactButton("Apply", nil), url != "").Clicked() {
				apply(url)
			}
		})
	})
}
