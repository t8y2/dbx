package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/ui"
)

// The data character set reads the bytes of latin1 columns as another character set.
// Nothing can be written then. It is a parameter, as mysqlDataCharset.ts has it.

const dataCharsetReadOnly = "This compatibility mode is read-only and cannot be unlocked. Editing, imports and session SET commands are disabled. Chinese WHERE/LIKE conditions are not converted. Use a SELECT-only database account for server-enforced protection."

var sqliteEncodings = []string{"UTF-8", "UTF-16LE", "UTF-16BE"}

// declareSQLiteEncoding chooses how a new file has its text. A file that is there has the
// encoding it was made with, which a test finds out.
func (d *connectionDialog) declareSQLiteEncoding() {
	const label, name = "Database encoding", "dbx_sqlite_encoding"
	config := &d.config
	basicGrid.tall(label, func() {
		if info := d.verified(); info != nil && info.Charset != "" {
			lineField(&info.Charset, label, "").ReadOnly(true)
			hint(tr("Last detected encoding. SQLite cannot change the encoding of an existing database."))
			return
		}
		value := strings.ToUpper(strings.TrimSpace(queryParameter(config.URLParams, name)))
		choices := options{{"", trf("Default (%s)", "UTF-8")}}
		for _, encoding := range sqliteEncodings {
			choices = append(choices, struct{ value, name string }{encoding, encoding})
		}
		ui.Row().FillWidth().Children(func() {
			chosen, box := choose(label, value, choices)
			if box.FillWidth().Disabled(config.ReadOnly); chosen != value {
				config.URLParams = setQueryParameter(config.URLParams, name, chosen)
			}
		})
		hint(tr("Applies only when creating the first table in a new database. Test the connection to see an existing database’s encoding."))
	})
}

var dataCharsets = []string{"GBK", "GB18030", "BIG5"}

func (d *connectionDialog) declareDataCharset() {
	if !d.kind.is("mysql") {
		return
	}
	config := &d.config
	basicGrid.tall("Data character set (read-only)", func() {
		value := strings.ToUpper(queryParameter(config.URLParams, "dataCharset"))
		choices := options{{"", tr("Default")}}
		if value != "" && !slices.Contains(dataCharsets, value) {
			choices = append(choices, struct{ value, name string }{value, value})
		}
		for _, name := range dataCharsets {
			choices = append(choices, struct{ value, name string }{name, name})
		}
		ui.Row().Children(func() {
			if chosen, _ := choose("Data character set (read-only)", value, choices); chosen != value {
				config.URLParams = setQueryParameter(config.URLParams, "dataCharset", chosen)
			}
		})
		hint(tr("For legacy GBK/GB18030/BIG5 bytes stored in latin1 text columns. Requires the default or explicit charset=utf8mb4 session. This is not automatic detection: genuine Western text may be reinterpreted; failed decoding keeps the original text."))
		if value != "" {
			hint(tr(dataCharsetReadOnly))
			hint(tr("Only decoded CSV, JSON and XLSX presentation exports are supported, not reversible byte backups. SQL exports/backups and data transfer are disabled."))
		}
	})
}

// dataCharsetProblem is what keeps the character set mode from working, or nothing.
func (c *connectionConfig) dataCharsetProblem() string {
	if c.DatabaseType != "mysql" {
		return ""
	}
	values := func(names ...string) []string {
		var found []string
		for _, p := range parseParameters(c.URLParams, queryParameters).entries {
			if slices.ContainsFunc(names, func(name string) bool { return strings.EqualFold(strings.TrimSpace(p.key), name) }) {
				found = append(found, p.value)
			}
		}
		return found
	}
	other := func(expected string) func(string) bool {
		return func(value string) bool { return !strings.EqualFold(value, expected) }
	}
	codecs, charsets := values("dataCharset"), values("charset")
	switch {
	case len(codecs) == 0:
		return ""
	case c.DriverProfile != "" && c.DriverProfile != "mysql":
		return "dataCharset is supported only by the native MySQL profile, not MariaDB, TiDB or other database profiles."
	case len(codecs) > 1 || !slices.Contains(dataCharsets, strings.ToUpper(codecs[0])):
		return "Use one dataCharset option: GBK, GB18030 or BIG5; remove it for the default behavior."
	case len(charsets) > 1 || slices.ContainsFunc(charsets, other("utf8mb4")),
		slices.ContainsFunc(values("sessionVariables"), other("")),
		slices.ContainsFunc(values("setupMode", "setup_mode"), other("standard")),
		slices.ContainsFunc(values("proxySql"), func(value string) bool {
			return slices.Contains([]string{"", "true", "1", "yes", "on"}, strings.ToLower(strings.TrimSpace(value)))
		}):
		return "dataCharset requires the default or one explicit charset=utf8mb4 option. Remove conflicting charset settings; session SET commands are unavailable in this mode. Standard session setup is required: no sessionVariables or proxySql mode."
	}
	return ""
}
