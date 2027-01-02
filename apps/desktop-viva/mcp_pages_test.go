package main

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/vivaui/viva/gfx"
)

const mcpTestConnections = `[{"id":"a","name":"A","db_type":"postgres","host":"127.0.0.1","port":1,"username":"u","password":"","database":"d"}]`

// openMCPSettings shows the section with a stored connection, a group and rules, so that
// every kind of row is there.
func openMCPSettings(w *workspace) {
	config := json.RawMessage(`{"id":"s","name":"Stored","db_type":"postgres","host":"127.0.0.1","port":1,"username":"u","password":"","database":"d"}`)
	w.report(w.core.call("connections.save", map[string]any{"config": config}, new(any)))
	w.report(w.core.saveMCPPolicy(mcpPolicy{ConnectionPolicies: []mcpConnectionRule{{
		ConnectionID: "s", DatabaseScope: selectedDatabases, AllowedDatabases: []string{"d"},
		DatabasePolicies: []mcpDatabaseRule{{DatabaseName: "d", ReadOnly: true}},
	}}}))
	w.openSettings()
	w.settings.section = mcpSection
	w.settings.mcp.perm.openIDs = []string{"s"}
	w.settings.mcp.perm.details, w.settings.mcp.perm.safety, w.settings.mcp.tools.advanced = true, true, true
	w.settings.mcp.tools.open = []string{"sql.query"}
}

// Every tab of the section and every dialog is declared without a panic. It takes the Rust
// library from DBX_VIVA_LIBRARY.
func TestMCPPagesAreDeclared(t *testing.T) {
	library := os.Getenv("DBX_VIVA_LIBRARY")
	if library == "" {
		t.Skip("DBX_VIVA_LIBRARY names no library")
	}
	defer func(p preferences) { prefs = p }(prefs)
	state := t.TempDir()
	core, err := openCore(library, sessionOptions{StateDir: state, OwnDir: state, Connections: []json.RawMessage{}})
	if err != nil {
		t.Fatal(err)
	}
	defer core.close()
	w := &workspace{core: core}
	defer w.background.pending.Wait()
	if err := w.restore(state, nil); err != nil {
		t.Fatal(err)
	}
	canvas := &gfx.Canvas{}
	driver := openWindow(t, w, canvas)
	paint := func() {
		for range 8 {
			time.Sleep(20 * time.Millisecond) // for the core to answer
			if err := driver.Pump(); err != nil {
				t.Fatal(err)
			}
			if err := driver.Advance(200 * time.Millisecond); err != nil {
				t.Fatal(err)
			}
			if err := driver.Paint(); err != nil {
				t.Fatal(err)
			}
		}
	}
	openMCPSettings(w)
	page := &w.settings.mcp
	for _, tab := range []mcpTab{mcpAccessTab, mcpCapabilitiesTab, mcpPermissionsTab} {
		page.tab = tab
		paint()
	}
	if !page.loaded || page.failure != "" {
		t.Fatalf("loaded %v, %q", page.loaded, page.failure)
	}
	if tree := page.perm.tree.reply; len(tree.Rows) != 2 || tree.Rows[1].Effective != mcpReadOnly {
		t.Fatalf("tree %+v", tree)
	}
	w.openMCPDatabases("s", "Stored")
	paint()
	many := &page.perm.databases // more than a pane shows at once
	for i := range 150 {
		many.found = append(many.found, fmt.Sprintf("db%03d", i))
	}
	paint()
	page.perm.databases.id = ""
	for _, client := range mcpClients {
		var config string
		page.client = client.value
		if err := core.mcpScript("clientConfig", map[string]string{"client": client.value, "dataDir": state, "localKeyPolicy": "managed", "command": ""}, &config); err != nil {
			t.Fatal(client.value, err)
		}
	}
	checkHTTPService(t, w, paint)
	// A statement, then a tool: each is a dialog of its own.
	w.askMCP(mcpQuestion{ID: "1", statement: true, ConnectionName: "A", Database: "d", SQL: "DROP TABLE t"})
	w.askMCP(mcpQuestion{ID: "2", Kind: "redis_command", Tool: "dbx_execute_redis_command", Detail: "FLUSHALL"})
	paint()
	w.decideMCP(w.mcp.questions[0], "deny")
	paint()
	w.mcp.questions = nil
	// What waited too long is dropped, as the bridge has answered it by then.
	w.mcp.questions = []mcpQuestion{{ID: "3", deadline: time.Now().Add(-time.Second)}}
	paint()
	if len(w.mcp.questions) != 0 {
		t.Fatal("an expired question is still asked")
	}
}

// The HTTP service starts where it is told to, asks for its token, changes it and stops.
func checkHTTPService(t *testing.T, w *workspace, paint func()) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := uint16(listener.Addr().(*net.TCPAddr).Port)
	_ = listener.Close()
	page := &w.settings.mcp
	page.tab, page.overTab = mcpAccessTab, true
	paint()
	save := func(settings mcpHTTPSettings) {
		settings.AllowedHosts, settings.AllowedOrigins = []string{}, []string{}
		w.askHTTP("mcp.saveHttp", map[string]any{"settings": settings}, true)
		paint()
	}
	service := mcpHTTPSettings{Enabled: true, Host: "0.0.0.0", Port: port, Path: "/mcp"}
	save(service)
	if page.http.status.Running || page.http.failure == "" {
		t.Fatalf("serves other computers: %+v", page.http)
	}
	service.Host = "127.0.0.1"
	save(service)
	status := page.http.status
	if !status.Running || len(status.Token) != 64 || status.Endpoint != fmt.Sprintf("http://127.0.0.1:%d/mcp", port) {
		t.Fatalf("status %+v, %q", status, page.http.failure)
	}
	answer, err := http.Post(status.Endpoint, "application/json", strings.NewReader("{}"))
	if err != nil {
		t.Fatal(err)
	}
	_ = answer.Body.Close()
	if answer.StatusCode != http.StatusUnauthorized {
		t.Fatalf("without the token: %s", answer.Status)
	}
	w.askHTTP("mcp.rotateToken", struct{}{}, false)
	paint()
	if next := page.http.status.Token; len(next) != 64 || next == status.Token {
		t.Fatalf("token %d kept %v", len(next), next == status.Token)
	}
	service.Enabled = false
	save(service)
	if page.http.status.Running {
		t.Fatal("still running")
	}
	page.overTab = false
}

// Presses at random on the section.
func TestRandomPressesOnMCPSettings(t *testing.T) {
	library := os.Getenv("DBX_VIVA_LIBRARY")
	if library == "" {
		t.Skip("DBX_VIVA_LIBRARY names no library")
	}
	before := []bool{onMac, ownTitlebar}
	defer func() { onMac, ownTitlebar = before[0], before[1] }()
	defer applyTheme(false)
	defer func(p preferences) { prefs = p }(prefs)
	for seed := range uint64(45) {
		if !pressAtRandom(t, library, seed, []json.RawMessage{json.RawMessage(mcpTestConnections[1 : len(mcpTestConnections)-1])}, func(w *workspace) {
			openMCPSettings(w)
			w.settings.mcp.tab, w.settings.mcp.overTab = mcpTab(seed%3), seed%6 == 0
		}) {
			return
		}
	}
}
