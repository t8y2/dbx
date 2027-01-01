package main

import (
	"errors"
	"fmt"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// takeURL fills the connection in from the URL field, when it has one that was not taken.
func (d *connectionDialog) takeURL() error {
	text := strings.TrimSpace(d.url)
	if text == "" || text == d.applied {
		return nil
	}
	parsed, err := parseConnectionURL(text, d.kind)
	if err != nil {
		return errors.New(trf("Failed to parse connection URL: %s", err.Error()))
	}
	parsed.apply(&d.config)
	d.config.Name = firstText(strings.TrimSpace(d.config.Name), parsed.database, parsed.host, parsed.kind.label)
	d.kind, d.applied = parsed.kind, text
	d.byURL = parsed.connectionString != ""
	return nil
}

func (d *connectionDialog) applyURL() {
	d.forget()
	if err := d.takeURL(); err != nil {
		d.said(err.Error(), true)
	}
}

func (w *workspace) declareBasics() {
	d := &w.dialog
	config, kind, grid := &d.config, d.kind, basicGrid
	if !kind.isType("jdbc", "nacos", "mq", "mqtt", "cloudflare-d1", "consul", pluginDatabase) { // which have it below, or none
		d.declareURL()
	}

	grid.row(tr("Name"), func() {
		lineField(&config.Name, "Name", tr("Connection name, auto-generated if empty")).AutoFocus()
	})
	grid.row(tr("Type"), func() { w.declareType() })
	d.declareModes()
	if kind.isType("nebula") {
		grid.row(tr("Version"), func() {
			chosen, box := choose("Version", nebulaVersions[0].value, nebulaVersions)
			config.DriverProfile = chosen
			box.FillWidth()
		})
	}
	if kind.customName() {
		grid.row(tr("Driver Name"), func() { lineField(&config.DriverLabel, "Driver Name", tr("Vendor or environment name")) })
	}
	grid.row(tr("Color"), func() { d.declareColors(w.sidebar.groups.layout.paths()) })
	switch {
	case kind.isType("h2"):
		w.declareH2()
	case kind.isType("jdbc"):
		w.declareJDBCDriver()
	case kind.isType("duckdb", "access"):
		w.declareFileDatabase()
	case kind.isFile():
		w.declareFile()
	case kind.isType("turso"):
		d.declareTurso()
	case kind.isType("elasticsearch"):
		w.declareElastic()
	case kind.isMongo():
		d.declareMongo()
	case kind.isType(meiliStore):
		d.declareMeili()
	case kind.isType(dynamoStore):
		d.declareDynamo()
	case kind.hasKeys():
		w.declareKeyServer()
	case kind.isRedis():
		d.declareRedis()
	case kind.isConsul():
		d.declareConsul()
	case kind.isType("influxdb", "influxdb3"):
		d.declareInflux()
	case kind.isType("salesforce"):
		w.declareSalesforce()
	case kind.isType("cloudflare-d1"):
		d.declareD1()
	case kind.isType("victoriametrics"):
		d.declareVictoriaMetrics()
	case kind.isNacos():
		d.declareNacos()
	case kind.isMq():
		d.declareMq()
		w.declareNeededDriver()
	case kind.isMqtt():
		d.declareMqtt()
	case kind.isPlugin():
		w.declarePluginFields()
	default:
		w.declareServer()
	}
	if !d.kind.hasKeys() && !d.kind.isConsul() && !d.kind.isPlugin() {
		d.declareInfo()
	}
	grid.tall("Notes", func() {
		ui.Row().FillWidth().Gap(12).Items(ui.Start).Children(func() {
			ui.TextArea(&config.Note, tr("Notes"), tr("Do not store passwords in plaintext in notes")).Basis(0).Grow(1).MinHeight(32).MaxHeight(160)
			ui.Row().Shrink(0).MarginTop(6).Gap(8).Items(ui.Center).Children(func() {
				const about = "Show the note in the connection list"
				ui.Row().Gap(4).Items(ui.Center).Children(func() {
					ui.Text(tr("Show")).FontSize(14).Color(mutedInk)
					help(about)
				})
				settingSwitch(about, &d.showNotes, 32, 18)
			})
		})
	})
}

func (d *connectionDialog) declareURL() {
	config, kind, grid := &d.config, d.kind, basicGrid
	example := kind.urlExample
	if config.isH2File() {
		example = "jdbc:h2:file:/path/to/database"
	}
	grid.row(tr("URL (optional)"), func() {
		ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
			field := ui.TextField(&d.url, tr("URL (optional)"), example).Basis(0).Grow(1)
			if enabled(squareButton(tr("Parse connection URL"), lucide.Link2).Size(36, 36), strings.TrimSpace(d.url) != "").Clicked() || field.Submitted() {
				d.applyURL()
			}
		})
	})
	if text := strings.TrimSpace(d.url); text == "" || text == d.applied {
		if generated := generatedURL(config, kind); generated != "" {
			grid.row(tr("Generated URL"), func() {
				ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
					ui.TextField(&generated, tr("Generated URL"), "").Basis(0).Grow(1).ReadOnly(true)
					if squareButton(tr("Copy Connection URL"), lucide.Copy).Size(36, 36).Clicked() {
						_ = app.SetClipboardText(generated)
					}
				})
			})
		}
	}
}

func (w *workspace) declareType() {
	var row ui.Box
	d := &w.dialog
	if d.editing {
		row = ui.Row()
	} else {
		row = ui.ButtonBase(tr("Type")).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4))).Focus(focusLook())
	}
	row.FillWidth().Height(38).PadX(12).Gap(8).Items(ui.Center).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).
		Children(func() {
			w.kindMark(d.kind, 16)
			ui.Text(d.kind.driverLabel()).FontSize(14).Color(ink)
			ui.Spacer()
			if !d.editing {
				ui.Icon(lucide.Pencil).Size(12, 12).Color(mutedInk)
			}
		})
	if !d.editing && row.Clicked() {
		d.pickAgain()
	}
}

func (w *workspace) declareServer() {
	d := &w.dialog
	config, grid := &d.config, basicGrid
	if d.kind.isType("ignite", "ignite3") {
		d.declareIgnite()
	}
	d.declareDriverMode()
	w.declareAddress()
	d.declareServerName()
	if !d.kind.isType("spanner") { // which takes who the program runs as
		grid.row(trIn("connection.user", "User"), func() { lineField(&config.Username, "User", "") })
		grid.row(tr("Password"), func() { d.secret(&config.Password, "Password", "") })
		d.declareSavePassword()
	}
	d.declareDatabase()
	w.declareOwn()
}

func (w *workspace) declareFile() {
	d := &w.dialog
	config, grid := &d.config, basicGrid
	if config.usesSSH() {
		w.declareRemoteFile()
		return
	}
	grid.row(tr("File Path"), func() {
		ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
			ui.TextField(&config.Host, tr("File Path"), tr("/path/to/database.db or :memory:")).Basis(0).Grow(1)
			d.browse(&config.Host, tr("Browse"), true)
			d.create(&config.Host, "Create SQLite file", "database.db")
		})
		hint(tr("Use :memory: to create an in-memory SQLite or DuckDB database."))
	})
	grid.row(tr("SQLite Encryption Key"), func() {
		d.secret(&config.Password, "SQLite Encryption Key", "Leave empty for unencrypted SQLite")
	})
	d.declareSavePassword()
	d.declareSQLiteEncoding()
	grid.tall("SQLite Extensions", func() {
		paths := config.sqliteExtensions()
		before := paths
		ui.TextArea(&paths, tr("SQLite Extensions"), "/path/to/regexp.dylib\n/path/to/text.dylib|sqlite3_text_init").FillWidth().Height(76)
		if paths != before {
			config.setSQLiteExtensions(paths)
		}
		hint(tr("One .dylib/.so/.dll per line. Use “path|entry point” when an entry point is required. Loaded on connect, then load_extension is disabled."))
	})
}

func (d *connectionDialog) declareTurso() {
	config, grid := &d.config, basicGrid
	grid.row(tr("Host"), func() {
		lineField(&config.Host, "Host", tr("your-database.turso.io or libsql://your-database.turso.io"))
		hint(tr("Supports the libsql:// and https:// protocols. You can also enter just the host name (HTTPS is used automatically)."))
	})
	grid.row(tr("Auth Token"), func() { d.secret(&config.Password, "Auth Token", "eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCJ9...") })
	d.declareSavePassword()
	grid.row("", func() { hint(tr("Create a token with: turso db tokens create <database-name>")) })
	grid.row(tr("URL Params"), func() {
		lineField(&config.URLParams, "URL Params", tr("authToken=xxx (optional, the Auth Token field above takes precedence)"))
	})
}

func (d *connectionDialog) declareSavePassword() {
	config := &d.config
	basicGrid.row("", func() {
		ui.Row().Gap(8).Items(ui.Center).Children(func() {
			save := ui.Checkbox(&config.SavePassword, tr("Save password")).Size(16, 16)
			ui.Text(tr("Save password")).FontSize(14).Color(ink).LabelFor(save.N().ID)
			about := "The password is saved, so you won't need to enter it again."
			if !config.SavePassword {
				about = "The password is kept only for this session and cleared when you quit the app."
			}
			help(about)
		})
	})
}

func (d *connectionDialog) declareParameters() {
	if !d.kind.hasParameters() {
		return
	}
	basicGrid.row(tr("Connection parameters"), func() {
		ui.Row().FillWidth().Height(32).PadLeft(11).PadRight(3).Items(ui.Center).Radius(6).Border(1, hairline).Children(func() {
			summary := "Default"
			if n := parseParameters(d.config.URLParams, parametersOf(&d.config)).configured(); n > 0 {
				summary = trf("%d configured", n)
			}
			ui.Text(tr(summary)).FontSize(14).Color(mutedInk)
			ui.Spacer()
			configure := ui.ButtonBase(tr("Configure…")).Height(26).PadX(8).Items(ui.Center).Radius(4).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
			configure.Children(func() { ui.Text(tr("Configure…")).FontSize(14).Weight(gfx.WeightMedium).Color(ink) })
			if configure.Clicked() {
				d.parameters.begin(d)
			}
		})
	})
}

// connectionColors are those a connection or a group can have, by the names and values
// the web client stores, and how it shows them.
var connectionColors = []struct {
	name, value string
	shown       gfx.Color
}{
	{"No color", "", gfx.Color{}},
	{"Green", "#22c55e", gfx.RGB(0, 201, 80)},
	{"Yellow", "#eab308", gfx.RGB(240, 177, 0)},
	{"Orange", "#f97316", gfx.RGB(255, 105, 0)},
	{"Red", "#ef4444", gfx.RGB(251, 44, 54)},
	{"Blue", "#3b82f6", gfx.RGB(43, 127, 255)},
	{"Purple", "#a855f7", gfx.RGB(173, 70, 255)},
}

func (d *connectionDialog) declareColors(groups []groupPath) {
	ui.Row().FillWidth().Items(ui.Center).Children(func() {
		declareColors(&d.config.Color, d.custom)
		if d.editing || len(groups) == 0 {
			return
		}
		choices := options{{"", tr("Default")}}
		for _, group := range groups {
			choices = append(choices, struct{ value, name string }{group.id, strings.Join(group.names, " / ")})
		}
		ui.Slot().Width(1).Height(32).Background(hairline).MarginLeft(12)
		ui.Text(tr("Group")).FontSize(12).Color(mutedInk).Shrink(0).MarginSides(0, 8, 0, 12)
		ui.Row().Basis(0).Grow(1).MinWidth(0).Children(func() {
			var box ui.Box
			d.group, box = choose("Group", d.group, choices)
			box.FillWidth()
		})
	})
}

// declareColors chooses one of the colors, or one of the user's own.
func declareColors(value *string, custom *ui.ColorPickerState) {
	ui.Row().Gap(6).Items(ui.Center).Children(func() {
		known := false
		for _, color := range connectionColors {
			ui.Key(color.name)
			button := ui.ButtonBase(tr(color.name)).Size(24, 24).Radius(12).Background(color.shown).Border(1, hairline).Tooltip(tr(color.name)).Focus(focusLook())
			if strings.EqualFold(*value, color.value) {
				known = true
				button.DrawOver(drawChosenColor)
			}
			if button.Clicked() {
				*value = color.value
			}
		}
		own, ok := parseColor(*value)
		chosen := ok && !known
		if !chosen {
			own = gfx.Color{}
		}
		before := own
		picker := ui.ColorPicker(custom, &own, "Custom color").Size(24, 24).Radius(12).Tooltip(tr("Custom color"))
		fill := own
		picker.DrawOver(func(d *ui.DrawContext) {
			r, tint := d.Rect, mutedInk
			d.Canvas.Fill(gfx.Rect{X: r.X - 1, Y: r.Y - 1, Width: r.Width + 2, Height: r.Height + 3}, raised)
			if chosen {
				tint = gfx.RGB(255, 255, 255)
				d.Canvas.Rounded(r, 12, fill)
				drawChosenColor(d)
			} else {
				d.DashedBorder(r, 12, 1, hairline)
			}
			d.Canvas.DrawIcon(lucide.Pipette, gfx.Rect{X: r.X + 5, Y: r.Y + 5, Width: 14, Height: 14}, tint)
		})
		if own != before {
			*value = fmt.Sprintf("#%02x%02x%02x", channel(own.Red), channel(own.Green), channel(own.Blue))
		}
	})
}

func channel(value float32) uint8 { return uint8(value*255 + 0.5) }

func drawChosenColor(d *ui.DrawContext) {
	r := d.Rect
	d.Canvas.RoundedBorder(gfx.Rect{X: r.X - 4, Y: r.Y - 4, Width: r.Width + 8, Height: r.Height + 8}, 16, 2, ring, gfx.Color{})
}

// kindMark is the logo of a kind of connection, also of one that a plugin adds.
func (w *workspace) kindMark(kind *connectionKind, size float32) {
	if provider := w.plugins.provider(kind); provider != nil {
		w.pluginMark(provider.plugin.Manifest.ID, provider.icon(), size)
	} else {
		kindLogo(kind, size)
	}
}

// kindLogo is the logo of a kind of database.
func kindLogo(kind *connectionKind, size float32) {
	icon := logo(kind.profile, true)
	if icon == nil {
		icon = logo(kind.databaseType, true)
	}
	if icon == nil {
		ui.Icon(lucide.Database).Size(size, size).Shrink(0).Color(mutedInk)
		return
	}
	ui.Slot().Size(size, size).Shrink(0).Draw(func(d *ui.DrawContext) {
		over := size * 0.175 // logos have a margin of their own
		d.Canvas.DrawIcon(*icon, gfx.Rect{X: d.Rect.X - over, Y: d.Rect.Y - over, Width: size + 2*over, Height: size + 2*over}, ink)
	})
}

// nebulaVersions are the versions of NebulaGraph there is a driver for.
var nebulaVersions = options{{"nebula-v3", "NebulaGraph 3.x"}}
