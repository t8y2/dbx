package main

import (
	"cmp"
	"math/rand/v2"
	"slices"
	"strconv"
	"strings"
)

// connectionKind is a type of database the connection dialog offers, with what the web
// client fills in for it.
type connectionKind struct {
	databaseType, label string
	port                int
	user                string
	defaultDatabase     string // what the server uses without one, when that is a name
}

var connectionKinds = []connectionKind{
	{databaseType: "mysql", label: "MySQL", port: 3306, user: "root"},
	{databaseType: "postgres", label: "PostgreSQL", port: 5432, user: "postgres", defaultDatabase: "postgres"},
	{databaseType: "sqlite", label: "SQLite"},
}

func kindOf(databaseType string) *connectionKind {
	for i := range connectionKinds {
		if connectionKinds[i].databaseType == databaseType {
			return &connectionKinds[i]
		}
	}
	return nil
}

func (k *connectionKind) isFile() bool { return k.databaseType == "sqlite" }

// connectionDraft is a connection as the dialog edits it. Rust puts it over the saved
// one, which keeps everything that is not here. It holds the password: do not log it.
type connectionDraft struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	DatabaseType string `json:"dbType"`
	DriverLabel  string `json:"driverLabel"`
	Host         string `json:"host"`
	Port         int    `json:"port"`
	Username     string `json:"username"`
	Password     string `json:"password"`
	SavePassword bool   `json:"savePassword"`
	Database     string `json:"database"`
	Color        string `json:"color"`
	Note         string `json:"note"`
}

func newDraft(kind *connectionKind) connectionDraft {
	draft := connectionDraft{
		ID: randomID(), DatabaseType: kind.databaseType, DriverLabel: kind.label,
		Port: kind.port, Username: kind.user, SavePassword: true,
	}
	if !kind.isFile() {
		draft.Host = "127.0.0.1"
	}
	return draft
}

// named is the draft with the name the web client makes up when none was given.
func (d connectionDraft) named() connectionDraft {
	if strings.TrimSpace(d.Name) == "" {
		d.Name = d.DriverLabel + "_" + strconv.FormatInt(36*36*36+rand.Int64N(35*36*36*36), 36)
	}
	return d
}

// randomID is a version 4 UUID, as the other clients name connections. It is a name and
// not a secret.
func randomID() string {
	const hex = "0123456789abcdef"
	id := []byte("xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx")
	for i, c := range id {
		switch c {
		case 'x':
			id[i] = hex[rand.IntN(16)]
		case 'y':
			id[i] = hex[8+rand.IntN(4)]
		}
	}
	return string(id)
}

type connectionRef struct {
	ID string `json:"id"`
}

func (core *coreSession) savedConnections() (connections []connection, err error) {
	return connections, core.call("connections.saved", struct{}{}, &connections)
}

func (core *coreSession) openConnections() (ids []string, err error) {
	return ids, core.call("connections.open", struct{}{}, &ids)
}

func (core *coreSession) connectionDraft(id string) (draft connectionDraft, err error) {
	return draft, core.call("connections.draft", connectionRef{id}, &draft)
}

func (core *coreSession) saveConnection(draft connectionDraft) (saved connection, err error) {
	return saved, core.call("connections.save", draft, &saved)
}

func (core *coreSession) deleteConnection(id string) error {
	return core.call("connections.delete", connectionRef{id}, new(any))
}

func (core *coreSession) connect(id string) error {
	return core.call("connections.connect", connectionRef{id}, new(any))
}

func (core *coreSession) testConnection(draft connectionDraft) (message string, err error) {
	var result struct {
		Message string `json:"message"`
	}
	err = core.call("connections.test", draft, &result)
	return result.Message, err
}

// mergeConnections puts the connections given for this run after the saved ones. A
// saved one of the same ID is the same connection, edited.
func mergeConnections(saved, given []connection) []connection {
	merged := slices.Clone(saved)
	for _, c := range given {
		if !slices.ContainsFunc(saved, func(other connection) bool { return other.ID == c.ID }) {
			merged = append(merged, c)
		}
	}
	return merged
}

// putConnection takes in a connection that was added or edited.
func (w *workspace) putConnection(c connection) {
	if known := w.connection(c.ID); known != nil {
		*known = c
	} else {
		w.connections = append(w.connections, c)
	}
	numberTabs(w.tabs) // a tab without a name of its own shows its connection's
}

// noteOpenConnections asks the core which connections are open, for the start page.
func (w *workspace) noteOpenConnections() {
	w.background.run(func() func() {
		ids, err := w.core.openConnections()
		return func() {
			if err == nil {
				w.open = ids
			}
		}
	})
}

// connect opens a connection and says so when it cannot.
func (w *workspace) connect(id string) {
	w.background.run(func() func() {
		err := w.core.connect(id)
		return func() {
			if err != nil {
				w.report(err)
			}
			w.noteOpenConnections()
		}
	})
}

// subtitle is the driver and the address of a connection, the address with its middle
// left out as connectionRedactedOptionSubtitle does.
func (c *connection) subtitle() string {
	label := c.DatabaseType
	if kind := kindOf(c.DatabaseType); kind != nil {
		label = kind.label
		if kind.isFile() {
			return label + " · " + cmp.Or(c.Host, c.Database, "local")
		}
	}
	host := redactHost(strings.TrimSpace(c.Host))
	if host == "" {
		return strings.TrimSuffix(label+" · "+c.Database, " · ")
	}
	if c.Port > 0 {
		host += ":****"
	}
	return label + " · " + host
}

// redactHost keeps the first part of a host, and the last of three or more.
func redactHost(host string) string {
	if host == "" {
		return ""
	}
	separator := "."
	if strings.Contains(host, ":") {
		separator = ":"
	}
	parts := strings.FieldsFunc(strings.Trim(host, "[]"), func(r rune) bool { return string(r) == separator })
	if len(parts) < 2 {
		return "***"
	}
	end := len(parts)
	if end > 2 {
		end--
	}
	for i := 1; i < end; i++ {
		parts[i] = "***"
	}
	return strings.Join(parts, separator)
}
