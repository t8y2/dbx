package main

import (
	"bytes"
	"encoding/json"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// databaseInfo is what a server says about itself, as the core stores it.
type databaseInfo struct {
	CompatibilityMode string `json:"compatibilityMode,omitempty"`
	Product           string `json:"productName,omitempty"`
	Version           string `json:"productVersion,omitempty"`
	Database          string `json:"currentDatabase,omitempty"`
	Comment           string `json:"serverComment,omitempty"`
	Charset           string `json:"serverCharset,omitempty"`
	Collation         string `json:"serverCollation,omitempty"`
	UnquotedCase      string `json:"unquotedIdentifierCase,omitempty"`
	QuotedCase        string `json:"quotedIdentifierCase,omitempty"`
	Driver            string `json:"driverName,omitempty"`
	DriverVersion     string `json:"driverVersion,omitempty"`
	JDBCVersion       string `json:"jdbcVersion,omitempty"`
}

type infoRow struct{ label, value string }

func (i *databaseInfo) rows() []infoRow {
	letters := map[string]string{"lower": "Lowercase", "upper": "Uppercase", "mixed": "Mixed case"}
	var rows []infoRow
	for _, row := range []infoRow{
		{"DBMS", i.Product}, {"Server version", i.Version}, {"Current database", i.Database}, {"Server comment", i.Comment},
		{"Server charset", i.Charset}, {"Server collation", i.Collation}, {"Unquoted identifiers", tr(letters[i.UnquotedCase])},
		{"Quoted identifiers", tr(letters[i.QuotedCase])}, {"Driver", i.Driver}, {"Driver version", i.DriverVersion}, {"JDBC version", i.JDBCVersion},
	} {
		if row.value = strings.TrimSpace(row.value); row.value != "" {
			rows = append(rows, row)
		}
	}
	return rows
}

func (i *databaseInfo) text() string {
	var lines []string
	for _, row := range i.rows() {
		lines = append(lines, row.label+": "+row.value)
	}
	return strings.Join(lines, "\n")
}

// tested is the connection without what does not change where it goes.
func (c connectionConfig) tested() []byte {
	c.Note, c.Info = "", nil
	text, _ := json.Marshal(c)
	return text
}

// verified is what a test found about the connection as it is entered, or nil.
func (d *connectionDialog) verified() *databaseInfo {
	if d.config.Info == nil || !bytes.Equal(d.tested, d.config.tested()) {
		return nil
	}
	return d.config.Info
}

// declareInfo shows what is known of the server: what a test found, or what is entered.
func (d *connectionDialog) declareInfo() {
	info := databaseInfo{}
	source, about := "Current configuration", "Shows information known from the form first. A successful test adds server version and driver metadata."
	if verified := d.verified(); verified != nil {
		info = *verified
		source, about = "Tested", "This information comes from the connection used by the latest successful test."
	}
	info.Product = firstText(info.Product, strings.TrimSpace(d.config.DriverLabel), d.kind.driverLabel())
	info.Database = firstText(info.Database, strings.TrimSpace(d.config.Database))
	var known []string
	for _, text := range []string{info.Product, info.Version, info.Database} {
		if text != "" {
			known = append(known, text)
		}
	}
	summary := strings.Join(known, " · ")
	basicGrid.row(tr("Database information"), func() {
		row := ui.ButtonBase(trf("Open database information for %s", summary)).FillWidth().Height(36).PadX(10).Gap(8).Items(ui.Center).Radius(6).Border(1, hairline).
			Background(muted.WithAlpha(muted.Alpha * 0.2)).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4))).Focus(focusLook())
		row.Children(func() {
			ui.Icon(lucide.Database).Size(14, 14).Shrink(0).Color(mutedInk)
			ui.Row().PadX(6).PadY(2).Radius(9).Shrink(0).Background(paper).Children(func() { ui.Text(tr(source)).FontSize(12).Color(mutedInk) })
			ui.Text(summary).FontSize(14).Color(mutedInk).Basis(0).Grow(1).MinWidth(0).Ellipsis()
		})
		if row.Clicked() {
			d.showsInfo = !d.showsInfo
		}
		ui.Popover(row, &d.showsInfo, ui.PopoverSpec{Side: ui.PopoverTop, Align: ui.Start, Width: 360, Padding: 12}, func() {
			ui.Row().FillWidth().Gap(12).Items(ui.Start).Children(func() {
				ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
					ui.Row().Gap(8).Items(ui.Center).Children(func() {
						ui.Icon(lucide.Database).Size(16, 16).Color(mutedInk)
						ui.Text(tr("Database information")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
					})
					ui.Wrap(tr(about)).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
				})
				if glyphButton("Copy database information", 28, lucide.Copy, 14).Clicked() {
					_ = app.SetClipboardText(info.text())
				}
			})
			ui.Column().FillWidth().MarginTop(12).Gap(8).Children(func() {
				for _, row := range info.rows() {
					ui.Key(row.label)
					ui.Row().FillWidth().Gap(16).Items(ui.Start).Children(func() {
						ui.Text(tr(row.label)).FontSize(12).Color(mutedInk).Width(120).Shrink(0)
						ui.Row().Basis(0).Grow(1).MinWidth(0).Justify(ui.End).Children(func() {
							ui.Wrap(row.value).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink)
						})
					})
				}
			})
		})
	})
}
