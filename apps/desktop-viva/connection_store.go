package main

import (
	"cmp"
	"encoding/json"
	"slices"
	"strings"

	"github.com/vivaui/viva/ui"
)

// connectionDraft is what the core gets of a connection that is edited.
type connectionDraft struct {
	Config  connectionConfig `json:"config"`
	Follows []string         `json:"follows"` // the time limits that follow the global ones
	Globals map[string]int   `json:"globals"` // those that changed
}

// savedDraft is what it has of a connection to edit.
type savedDraft struct {
	Config  json.RawMessage `json:"config"`
	Follows []string        `json:"follows"`
	Globals map[string]int  `json:"globals"`
	Paged   []string        `json:"paged"` // the database types whose tables can all be read at once
	// Documented are those that have documentation notes, which a file keeps.
	Documented []string `json:"documented"`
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

// connectionDraft is a connection to edit, or without an ID the start of a new one.
func (core *coreSession) connectionDraft(id string) (draft savedDraft, err error) {
	var request struct {
		ID *string `json:"id"`
	}
	if id != "" {
		request.ID = &id
	}
	return draft, core.call("connections.draft", request, &draft)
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

func (core *coreSession) testConnection(draft connectionDraft) (message string, info *databaseInfo, err error) {
	var result struct {
		Message string        `json:"message"`
		Info    *databaseInfo `json:"databaseInfo"`
	}
	err = core.call("connections.test", draft, &result)
	return result.Message, result.Info, err
}

func (core *coreSession) testTunnel(draft connectionDraft) (message string, err error) {
	return message, core.call("connections.testTunnel", draft, &message)
}

func (core *coreSession) draftDatabases(draft connectionDraft) (names []databaseChoice, err error) {
	return names, core.call("connections.databases", draft, &names)
}

func (core *coreSession) tunnelProfiles() (profiles []transportLayer, err error) {
	return profiles, core.call("tunnels.load", struct{}{}, &profiles)
}

func (core *coreSession) saveTunnelProfiles(profiles []transportLayer) error {
	return core.call("tunnels.save", map[string]any{"profiles": profiles}, new(any))
}

func (core *coreSession) testTunnelProfile(profile transportLayer) (message string, err error) {
	return message, core.call("tunnels.test", map[string]any{"profile": profile}, &message)
}

func (core *coreSession) sshHosts() (hosts []sshHost, err error) {
	return hosts, core.call("tunnels.hosts", struct{}{}, &hosts)
}

func (core *coreSession) sshAgentKeys(socket string) (keys []agentKey, err error) {
	return keys, core.call("tunnels.agentKeys", map[string]string{"socket": socket}, &keys)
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

// closedConnection is one that ended by itself.
type closedConnection struct {
	ID   string `json:"id"`   // empty when it can be any
	Idle *int   `json:"idle"` // the seconds without a query after which it was closed
}

// noteClosed shows that a connection is not open any more. Its tabs stay, and the next query
// connects again.
func (w *workspace) noteClosed(closed closedConnection) {
	c := w.connection(closed.ID)
	if closed.Idle != nil && c != nil && slices.Contains(w.open, c.ID) {
		if root := w.sidebar.connectionRoot(c.ID); root != nil {
			root.reset()
			w.sidebar.stale = true
		}
		w.toaster.Show(trf("Connection %s was disconnected automatically after being idle for more than %d seconds; open query tabs and results were kept.", c.Name, *closed.Idle), "", ui.ToastDefault)
	}
	w.noteLost()
}

// noteLost finds out which connections are not open any more.
func (w *workspace) noteLost() {
	w.background.run(func() func() {
		ids, err := w.core.openConnections()
		return func() {
			if err != nil {
				return
			}
			w.open = ids
			for _, c := range w.connections {
				if root := w.sidebar.connectionRoot(c.ID); root != nil && !slices.Contains(ids, c.ID) {
					root.ended = root.loaded
				}
			}
			w.sidebar.stale = true
		}
	})
}

// noteQueryFailed finds out whether a query failed because its connection was lost.
func (w *workspace) noteQueryFailed(id string) {
	if slices.Contains(w.open, id) {
		w.noteLost()
	}
}

// noteQueried shows that a query opened its connection.
func (w *workspace) noteQueried(id string) {
	if !slices.Contains(w.open, id) {
		w.sidebar.noteFailure(id, nil)
		w.noteOpenConnections()
	}
}

// connect opens a connection and says so when it cannot.
func (w *workspace) connect(id string) {
	w.background.run(func() func() {
		err := w.core.explained(id, w.core.connect(id))
		return func() {
			w.sidebar.noteFailure(id, err)
			w.reportConnection(id, err)
			w.noteOpenConnections()
			c := w.connection(id)
			if err == nil && c != nil && c.DatabaseType == pluginDatabase {
				w.openPluginConnection(c)
			}
			if err != nil && c != nil {
				config := connectionConfig{DatabaseType: c.DatabaseType, DriverProfile: c.DriverProfile}
				if tab, driver, ok := driverForFailure(err.Error(), &config); ok {
					w.openDrivers(tab, driver)
				}
			}
		}
	})
}

// brand is the name of the logo of a connection, of its own kind of server when that has one.
func (c *connection) brand() string {
	if logo(c.DriverProfile, true) != nil {
		return c.DriverProfile
	}
	return c.DatabaseType
}

// typeLabel names the database, also one that this client cannot open.
func (c *connection) typeLabel() string {
	if kind := kindOf(c.DatabaseType, c.DriverProfile); kind != nil {
		return kind.label
	}
	return cmp.Or(c.DriverLabel, c.DatabaseType)
}

// subtitle is the driver and the address of a connection, the address with its middle
// left out as connectionRedactedOptionSubtitle does.
func (c *connection) subtitle() string {
	label := c.typeLabel()
	if kind := kindOf(c.DatabaseType, c.DriverProfile); kind != nil && (kind.isFile() || kind.isType("h2") && c.Port == 0) {
		return label + " · " + cmp.Or(c.Host, c.Database, "local")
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
