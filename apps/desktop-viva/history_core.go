package main

import (
	"cmp"
	"encoding/json"
	"regexp"
	"strings"
	"time"
)

// historyEntry is something that ran, as dbx-core stores it for every DBX client.
type historyEntry struct {
	ID             string `json:"id"`
	ConnectionID   string `json:"connection_id"`
	ConnectionName string `json:"connection_name"`
	Database       string `json:"database"`
	SQL            string `json:"sql"`
	ExecutedAt     string `json:"executed_at"`
	Milliseconds   int64  `json:"execution_time_ms"`
	Success        bool   `json:"success"`
	Error          string `json:"error"`
	Kind           string `json:"activity_kind"`
	Operation      string `json:"operation"`
	Target         string `json:"target"`
	AffectedRows   *int64 `json:"affected_rows"`
	RollbackSQL    string `json:"rollback_sql"`
	Details        string `json:"details_json"`
	Source         string `json:"source"`
	Tool           string `json:"mcp_tool_name"`
	Request        string `json:"mcp_request_json"`
	Response       string `json:"mcp_response_json"`
}

// historyScope is a connection, or one of its databases. An entry of an old DBX has only
// the name of its connection.
type historyScope struct {
	ConnectionID   string `json:"connection_id"`
	ConnectionName string `json:"connection_name"`
	Database       string `json:"database,omitempty"`
}

type historyConnection struct {
	historyScope
	Databases []string `json:"databases"`
}

type historyCursor struct {
	ExecutedAt string `json:"executed_at"`
	ID         string `json:"id"`
}

type historySearch struct {
	Text        string         `json:"search_text"`
	Connections []historyScope `json:"connections,omitempty"`
	Databases   []historyScope `json:"databases,omitempty"`
	Kind        string         `json:"activity_kind,omitempty"`
	Success     *bool          `json:"success,omitempty"`
	StartedAt   string         `json:"started_at,omitempty"`
	EndedAt     string         `json:"ended_at,omitempty"`
	Source      string         `json:"source"`
	Tool        string         `json:"mcp_tool_name,omitempty"`
	Cursor      *historyCursor `json:"cursor,omitempty"`
	Limit       int            `json:"limit"`
}

// recording asks the core to keep a query in the history.
type recording struct {
	Target string `json:"target,omitempty"` // the object a statement of the interface is about
}

type historyPage struct {
	Entries []historyEntry `json:"entries"`
	Next    *historyCursor `json:"next_cursor"`
	Total   int            `json:"total"`
}

func (core *coreSession) searchHistory(search historySearch) (page historyPage, err error) {
	return page, core.call("history.search", search, &page)
}

func (core *coreSession) historyConnections() (connections []historyConnection, err error) {
	return connections, core.call("history.connections", struct{}{}, &connections)
}

func (core *coreSession) deleteHistory(id string) error {
	return core.call("history.delete", map[string]string{"id": id}, new(any))
}

func (core *coreSession) clearHistory(source string) error {
	return core.call("history.clear", map[string]string{"source": source}, new(any))
}

// time is when the entry ran, in the user's time zone.
func (e *historyEntry) time() time.Time {
	at, _ := time.Parse(time.RFC3339, e.ExecutedAt)
	return at.Local()
}

// fromMCP reports a call of the MCP server, also as an old DBX recorded it.
func (e *historyEntry) fromMCP() bool { return e.Source == "mcp" || e.detail("source") == "mcp" }

func (e *historyEntry) detail(name string) string {
	var details map[string]any
	_ = json.Unmarshal([]byte(e.Details), &details)
	text, _ := details[name].(string)
	return text
}

// client is the program that called the MCP server.
func (e *historyEntry) client() string {
	var details struct {
		Client struct{ Name, Version string }
	}
	_ = json.Unmarshal([]byte(e.Details), &details)
	return strings.TrimSpace(details.Client.Name + " " + details.Client.Version)
}

func (e *historyEntry) title() string {
	if e.fromMCP() {
		return cmp.Or(e.Tool, e.Operation, tr("MCP call"))
	}
	return cmp.Or(e.Target, e.Operation, oneLine(e.SQL))
}

func (e *historyEntry) subtitle() string {
	if e.fromMCP() {
		return oneLine(cmp.Or(e.Request, e.Target, e.Operation, "-"))
	}
	return oneLine(cmp.Or(e.SQL, e.Target, e.Operation))
}

func (e *historyEntry) place() string {
	place := cmp.Or(e.ConnectionName, e.Target, tr("Unknown connection"))
	if e.Database != "" {
		place += " / " + e.Database
	}
	return place
}

// oneLine is SQL with its line breaks taken out, and cut to what a row can show.
func oneLine(sql string) string {
	line := []rune(strings.Join(strings.Fields(sql), " "))
	if len(line) > 120 {
		return string(line[:120]) + "..."
	}
	return string(line)
}

var (
	schemaOperation = regexp.MustCompile(`(?i)^\s*(CREATE|ALTER|DROP|RENAME)\b`)
	writeOperation  = regexp.MustCompile(`(?i)^\s*(INSERT|UPDATE|DELETE|MERGE|REPLACE|TRUNCATE)\b`)
)

// kind is the activity_kind, which an old DBX did not tell for a write
// (historyActivityKind.ts).
func (e *historyEntry) kind() string {
	switch {
	case e.Kind != "" && e.Kind != "query":
		return e.Kind
	case schemaOperation.MatchString(e.Operation):
		return "schema_change"
	case writeOperation.MatchString(e.Operation):
		return "data_change"
	}
	return "query"
}

// kindNames are the names of a kind of activity.
var kindNames = map[string]string{
	"query": "Query", "data_change": "Data change", "schema_change": "Schema change", "import": "Import", "transfer": "Transfer",
	"redis_command": "Redis Command", "mcp": "MCP call",
}

// kindBadge is such a kind in a word.
func kindBadge(kind string) string {
	switch kind {
	case "query":
		return trIn("history.kindShort.query", "SQL")
	case "data_change":
		return trIn("history.kindShort.data_change", "Data")
	case "schema_change":
		return trIn("history.kindShort.schema_change", "DDL")
	case "import":
		return trIn("history.kindShort.import", "Import")
	case "transfer":
		return trIn("history.kindShort.transfer", "Move")
	case "redis_command":
		return "Redis"
	}
	return "MCP"
}

// formatDuration is formatQueryDuration of the web client.
func formatDuration(milliseconds int64) string {
	seconds := milliseconds / 1000
	switch {
	case milliseconds < 1000:
		return trf("%d ms", max(milliseconds, 0))
	case seconds < 60:
		return trf("%d.%d s", seconds, milliseconds%1000/100)
	case seconds < 3600:
		return trf("%dm %ds", seconds/60, seconds%60)
	}
	return trf("%dh %dm %ds", seconds/3600, seconds/60%60, seconds%60)
}

// restoreTarget is where the SQL of an entry is opened again, as historyRestoreTarget.ts
// finds it: on its connection, or the one of that name, or else on the one in use.
func (w *workspace) restoreTarget(e *historyEntry) (target, bool) {
	at := target{Database: e.Database, Schema: e.detail("schema")}
	if w.connection(e.ConnectionID) != nil {
		at.ConnectionID = e.ConnectionID
	} else {
		for _, c := range w.connections {
			if c.Name != e.ConnectionName {
				continue
			}
			if at.ConnectionID != "" {
				return at, false // which of them it was is not known
			}
			at.ConnectionID = c.ID
		}
	}
	tab := w.tab()
	if at.ConnectionID == "" {
		switch {
		case tab != nil:
			at.ConnectionID = tab.at.ConnectionID
		case len(w.connections) > 0:
			at.ConnectionID = w.connections[0].ID
		default:
			return at, false
		}
	}
	here := tab != nil && tab.at.ConnectionID == at.ConnectionID
	if at.Database == "" {
		if here {
			at.Database = tab.at.Database
		} else if c := w.connection(at.ConnectionID); c != nil {
			at.Database = c.Database
		}
	}
	if at.Schema == "" && here && tab.at.Database == at.Database {
		at.Schema = tab.at.Schema
	}
	return at, true
}

// restoreHistory puts the SQL of an entry in the tab on screen when that is an unused one
// at the same place, and else in a new one.
func (w *workspace) restoreHistory(e *historyEntry) {
	at, ok := w.restoreTarget(e)
	if !ok {
		return
	}
	tab := w.tab()
	unused := tab != nil && tab.table == nil && !tab.output && tab.at == at && tab.editor.path == "" && strings.TrimSpace(tab.editor.text()) == ""
	if !unused {
		tab = w.openQuery("", at, "")
	}
	tab.editor.setText(e.SQL)
	tab.editor.focus = true
	w.dock.maximized = false
}
