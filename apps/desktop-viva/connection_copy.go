package main

import (
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// connectionText is a way to write a connection for other programs, as
// connectionUrlBuilder.ts has them.
type connectionText struct {
	label, text string
	secret      bool // the password is in it
}

// texts are the ways a connection can be written that differ from one another.
func (c *connectionConfig) texts() []connectionText {
	kind := kindOf(c.DatabaseType, c.DriverProfile)
	if kind == nil || kind.isFile() || kind.isType("turso") || strings.TrimSpace(c.Host) == "" {
		return nil
	}
	var texts []connectionText
	add := func(label, text string, secret bool) {
		if text != "" && !slices.ContainsFunc(texts, func(t connectionText) bool { return t.text == text }) {
			texts = append(texts, connectionText{label, text, secret})
		}
	}
	// Without a password there can still be a secret among the parameters.
	secret := c.Password != "" || slices.ContainsFunc(parseParameters(c.URLParams, parametersOf(c.DatabaseType)).entries, func(p parameter) bool {
		return p.value != "" && secretParameter.MatchString(p.key)
	})
	if !kind.isType("opengauss") {
		add("Connection URL", generatedURL(c, kind), false)
		if secret {
			add("Connection URL (with password)", connectionURLText(c, kind, true), true)
		}
	}
	add("JDBC URL", c.jdbcURL(kind, false), false)
	if secret {
		add("JDBC URL (with credentials)", c.jdbcURL(kind, true), true)
	}
	add("Host:Port", c.address(), false)
	if kind.isType("postgres", "redshift", "questdb", "kwdb") {
		add("DSN (key=value)", c.libpq(false), false)
		if secret {
			add("DSN (with password)", c.libpq(true), true)
		}
		add("psql Command", c.psql(), false)
	}
	add("Password (plain)", c.Password, true)
	return texts
}

func (c *connectionConfig) jdbcURL(kind *connectionKind, secret bool) string {
	prefix, tls, given := "", "", []string{"ssl", "sslmode"}
	switch {
	case kind.isType("sqlserver"):
		return c.sqlServerJDBC(secret)
	case kind.is("mariadb", "oceanbase"):
		prefix, tls, given = "jdbc:"+kind.profile, "sslMode=REQUIRED", []string{"usessl", "sslmode", "requiressl"}
	case kind.isType("mysql", "manticoresearch"):
		prefix, tls, given = "jdbc:mysql", "sslMode=REQUIRED", []string{"usessl", "sslmode", "requiressl"}
	case kind.isType("postgres", "questdb"):
		prefix, tls = "jdbc:postgresql", "ssl=true"
	case kind.isType("redshift", "opengauss"):
		prefix, tls = "jdbc:"+kind.databaseType, "ssl=true"
	case kind.isType("clickhouse"):
		prefix, tls, given = "jdbc:clickhouse", "ssl=true", []string{"ssl", "sslmode", "secure"}
	default:
		return ""
	}
	user := strings.TrimSpace(c.Username)
	escape := escapeCredential
	switch {
	case prefix == "jdbc:oceanbase":
		// Its driver takes the text as it is, so that some of it cannot be written.
		if secret && literalBreaks.MatchString(user+c.Password) {
			return ""
		}
		escape = func(text string) string { return text }
	case prefix != "jdbc:postgresql" && !strings.HasPrefix(tls, "sslMode"):
		escape = escapeURL
	}
	params := strings.TrimLeft(strings.TrimSpace(c.URLParams), "?&")
	var query []string
	if secret && user != "" {
		query = append(query, "user="+escape(user))
	}
	if secret && c.Password != "" {
		query = append(query, "password="+escape(c.Password))
	}
	if !secret {
		params = redactParameters(params)
	}
	if params != "" {
		query = append(query, params)
	}
	if c.SSL && !hasParameter(params, given...) {
		query = append(query, tls)
	}
	text := prefix + "://" + c.address()
	if database := strings.TrimSpace(c.Database); database != "" {
		text += "/" + escapeURL(database)
	}
	if len(query) > 0 {
		text += "?" + strings.Join(query, "&")
	}
	return text
}

var literalBreaks = regexp.MustCompile(`[&;'"#%\s]`)

func hasParameter(params string, names ...string) bool {
	return slices.ContainsFunc(parseParameters(params, queryParameters).entries, func(p parameter) bool {
		return slices.Contains(names, strings.ToLower(strings.TrimSpace(p.key)))
	})
}

func (c *connectionConfig) sqlServerJDBC(secret bool) string {
	parts := []string{"jdbc:sqlserver://" + c.address()}
	add := func(name, value string) { parts = append(parts, name+"="+braced(value)) }
	if database := strings.TrimSpace(c.Database); database != "" {
		add("databaseName", database)
	}
	if user := strings.TrimSpace(c.Username); secret && user != "" {
		add("user", user)
	}
	if secret && c.Password != "" {
		add("password", c.Password)
	}
	encrypts := false
	for _, p := range parseParameters(c.URLParams, sqlServerParameters).entries {
		switch {
		case p.blank:
			continue
		case p.opaque || p.flag:
			return "" // it does not say where a value ends
		}
		if !secret && secretParameter.MatchString(p.key) {
			p.value = "***"
		}
		encrypts = encrypts || strings.EqualFold(p.key, "encrypt")
		add(p.key, p.value)
	}
	if c.SSL && !encrypts {
		add("encrypt", "true")
	}
	return strings.Join(parts, ";")
}

var plainProperty = regexp.MustCompile(`^[\w.~*-]+$`)

func braced(value string) string {
	if plainProperty.MatchString(value) {
		return value
	}
	return "{" + strings.ReplaceAll(value, "}", "}}") + "}"
}

// libpq is the connection string of the PostgreSQL library.
func (c *connectionConfig) libpq(secret bool) string {
	var parts []string
	add := func(name, value string) {
		if value = strings.TrimSpace(value); value == "" {
			return
		}
		if strings.ContainsAny(value, " \t\n'\\") {
			value = "'" + strings.NewReplacer("'", `\'`, `\`, `\\`).Replace(value) + "'"
		}
		parts = append(parts, name+"="+value)
	}
	add("host", c.Host)
	if c.Port > 0 && !strings.Contains(c.Host, ",") {
		add("port", strconv.Itoa(c.Port))
	}
	add("user", c.Username)
	if secret {
		add("password", c.Password)
	}
	add("dbname", c.Database)
	for _, p := range parseParameters(strings.TrimLeft(c.URLParams, "?&"), queryParameters).entries {
		if !secret && secretParameter.MatchString(p.key) {
			p.value = "***"
		}
		if !p.blank {
			add(strings.TrimSpace(p.key), p.value)
		}
	}
	if c.SSL && !hasParameter(c.URLParams, "sslmode") {
		add("sslmode", "require")
	}
	return strings.Join(parts, " ")
}

func (c *connectionConfig) psql() string {
	args := []string{"psql", "-h", strings.TrimSpace(c.Host)}
	if c.Port > 0 && !strings.Contains(c.Host, ",") {
		args = append(args, "-p", strconv.Itoa(c.Port))
	}
	if user := strings.TrimSpace(c.Username); user != "" {
		args = append(args, "-U", user)
	}
	if database := strings.TrimSpace(c.Database); database != "" {
		args = append(args, "-d", database)
	}
	return strings.Join(args, " ")
}

// connectionCopy is what the menu of a connection offers to copy, once it is known, and
// what waits until the user agrees to copy a password.
type connectionCopy struct {
	of      connection
	labels  []connectionText // without their texts
	reading bool
	asked   *connectionText
}

// copyLabels are the ways to copy a connection. They are read when the menu is first
// open, and without what they say, which can have the password.
func (w *workspace) copyLabels(id string) []connectionText {
	k := &w.copying
	c := w.connection(id)
	if c == nil {
		return nil
	}
	if k.of != *c && !k.reading {
		k.of, k.labels, k.reading = *c, nil, true
		w.background.run(func() func() {
			texts, _ := w.core.connectionTexts(id)
			for i := range texts {
				texts[i].text = ""
			}
			return func() { k.labels, k.reading = texts, false }
		})
	}
	if k.of != *c {
		return nil
	}
	return k.labels
}

func (core *coreSession) connectionTexts(id string) ([]connectionText, error) {
	saved, err := core.connectionDraft(id)
	if err != nil {
		return nil, err
	}
	config, err := decodeConfig(saved.Config)
	if err != nil {
		return nil, err
	}
	return config.texts(), nil
}

// copyConnection puts one of the texts on the clipboard.
func (w *workspace) copyConnection(id, label string) {
	w.background.run(func() func() {
		texts, err := w.core.connectionTexts(id)
		return func() {
			if err != nil {
				w.report(err)
				return
			}
			for _, text := range texts {
				if text.label == label {
					_ = ui.SetClipboardText(text.text)
					w.toaster.Show("Copied", "", ui.ToastSuccess)
				}
			}
		}
	})
}

func (w *workspace) declareCopies(menu *ui.MenuItems, id string) {
	for _, text := range w.copyLabels(id) {
		if menu.Item("Copy Connection Info · " + text.label).Icon(lucide.Link).Clicked() {
			ui.After(func() {
				if text.secret {
					w.copying.asked = &text
					return
				}
				w.copyConnection(id, text.label)
			})
		}
	}
}

func (w *workspace) declareCopyQuestion() {
	k := &w.copying
	if k.asked == nil {
		return
	}
	ui.Key("copy with password")
	ui.Part("cancel")
	cancelID := ui.ID()
	cancel, confirmed := false, false
	dismissed, closed := dialog{title: "Copy with Password", icon: &lucide.TriangleAlert, danger: true, width: 480, focus: cancelID}.declare(func() {
		paragraph("The copied text will contain the stored password in plain text. Continue?")
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Hit(cancelID, "Cancel").Clicked()
		confirmed = textButton("Copy", dangerButton, nil).Clicked()
	})
	if confirmed {
		id, label := k.of.ID, k.asked.label
		ui.After(func() { w.copyConnection(id, label) })
	}
	if confirmed || cancel || dismissed || closed {
		k.asked = nil
	}
}
