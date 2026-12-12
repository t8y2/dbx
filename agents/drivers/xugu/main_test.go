package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestHandshakeResponse(t *testing.T) {
	s := newServer()
	resp, shutdown := s.handleLine(`{"jsonrpc":"2.0","id":7,"method":"handshake","params":{"appVersion":"dev"}}`)
	if shutdown {
		t.Fatal("handshake should not shut down the server")
	}
	if resp.Error != nil {
		t.Fatalf("unexpected error: %v", resp.Error)
	}
	data, err := json.Marshal(resp.Result)
	if err != nil {
		t.Fatal(err)
	}
	var result struct {
		ProtocolVersion      int      `json:"protocolVersion"`
		AgentProtocolVersion int      `json:"agentProtocolVersion"`
		Capabilities         []string `json:"capabilities"`
	}
	if err := json.Unmarshal(data, &result); err != nil {
		t.Fatal(err)
	}
	if result.ProtocolVersion != 1 || result.AgentProtocolVersion != 1 {
		t.Fatalf("unexpected protocol versions: %+v", result)
	}
	contract := protocolContract(t)
	if result.ProtocolVersion != contract.ProtocolVersion || result.AgentProtocolVersion != contract.ProtocolVersion {
		t.Fatalf("handshake protocol versions do not match contract: result=%+v contract=%+v", result, contract)
	}
	for _, capability := range result.Capabilities {
		if !contains(contract.AllCapabilities, capability) {
			t.Fatalf("handshake returned capability %q outside protocol contract %v", capability, contract.AllCapabilities)
		}
	}
	if !contains(result.Capabilities, "query") || !contains(result.Capabilities, "metadata") {
		t.Fatalf("expected query and metadata capabilities, got %v", result.Capabilities)
	}
}

func TestRuntimeHandshakeAdvertisesMultiSessionProtocol(t *testing.T) {
	runtime := newRuntimeServer()
	resp, shutdown := runtime.handleLine(`{"jsonrpc":"2.0","id":7,"method":"handshake","params":{}}`)
	if shutdown || resp.Error != nil {
		t.Fatalf("unexpected handshake response: shutdown=%v error=%v", shutdown, resp.Error)
	}
	data, err := json.Marshal(resp.Result)
	if err != nil {
		t.Fatal(err)
	}
	var result struct {
		ProtocolVersion int      `json:"protocolVersion"`
		Capabilities    []string `json:"capabilities"`
	}
	if err := json.Unmarshal(data, &result); err != nil {
		t.Fatal(err)
	}
	if result.ProtocolVersion != multiSessionProtocolVersion || !contains(result.Capabilities, "multi_session") ||
		!contains(result.Capabilities, "structured_error_v1") {
		t.Fatalf("unexpected runtime handshake: %+v", result)
	}
}

func TestRuntimeMissingAgentSessionDoesNotUseQueryCursorSessionID(t *testing.T) {
	runtime := newRuntimeServer()
	resp, shutdown := runtime.handleLine(`{"jsonrpc":"2.0","id":8,"method":"fetch_query_page","params":{"sessionId":"cursor-1"}}`)
	if shutdown {
		t.Fatal("fetch_query_page should not shut down the runtime")
	}
	if resp.Error == nil || !strings.Contains(resp.Error.Message, legacyAgentSessionID) {
		t.Fatalf("expected missing legacy agent session error, got %#v", resp.Error)
	}
}

func TestRuntimeCloseOneSessionKeepsOtherSessionRegistered(t *testing.T) {
	runtime := newRuntimeServer()
	runtime.sessions["a"] = &agentSession{server: newServer()}
	runtime.sessions["b"] = &agentSession{server: newServer()}

	if err := runtime.closeSession("a"); err != nil {
		t.Fatal(err)
	}
	if _, err := runtime.session("a"); err == nil {
		t.Fatal("closed session should be removed")
	}
	if _, err := runtime.session("b"); err != nil {
		t.Fatalf("other session should remain registered: %v", err)
	}
}

func TestRuntimeCancelSessionOnlyCancelsTargetSession(t *testing.T) {
	runtime := newRuntimeServer()
	serverA := newServer()
	serverB := newServer()
	ctxA, cancelA := context.WithCancel(context.Background())
	ctxB, cancelB := context.WithCancel(context.Background())
	serverA.activeCancel = cancelA
	serverB.activeCancel = cancelB
	runtime.sessions["a"] = &agentSession{server: serverA}
	runtime.sessions["b"] = &agentSession{server: serverB}

	resp, shutdown := runtime.handleLine(`{"jsonrpc":"2.0","id":9,"method":"cancel_session","params":{"agentSessionId":"a"}}`)
	if shutdown || resp.Error != nil {
		t.Fatalf("unexpected cancel response: shutdown=%v error=%v", shutdown, resp.Error)
	}
	select {
	case <-ctxA.Done():
	default:
		t.Fatal("target session was not canceled")
	}
	select {
	case <-ctxB.Done():
		t.Fatal("canceling session a should not cancel session b")
	default:
	}
	cancelB()
}

func TestRuntimeRejectsSessionsBeyondLimit(t *testing.T) {
	runtime := newRuntimeServer()
	for index := 0; index < maxAgentSessions; index++ {
		runtime.sessions[fmt.Sprintf("session-%d", index)] = &agentSession{server: newServer()}
	}
	err := runtime.openSession("overflow", connectParams{})
	if err == nil || !strings.Contains(err.Error(), "session limit") {
		t.Fatalf("expected session limit error, got %v", err)
	}
}

func TestRuntimeReconnectReleasesDetachedControlAndAllowsReplacement(t *testing.T) {
	runtime := newRuntimeServer()
	params := connectParams{
		Host:     "127.0.0.1",
		Port:     5138,
		Database: "SHOP_DEMO",
		Username: "DBX_LOCAL_TEST",
		Password: "secret",
	}
	controlKey := buildDSN(xuguControlParams(params))
	oldControl, err := sql.Open("xugu-test-fast", "old-control")
	if err != nil {
		t.Fatal(err)
	}
	businessDB, err := sql.Open("xugu-test-fast", "business")
	if err != nil {
		t.Fatal(err)
	}
	defer businessDB.Close()

	session := &agentSession{
		server:     newServer(),
		controlKey: controlKey,
	}
	session.server.params = params
	session.server.cancelDB = oldControl
	runtime.controls[controlKey] = &sharedControl{db: oldControl, refs: 1}

	err = runtime.reconnectSessionWith(
		session,
		func(server *server, _ connectParams, cancelDB *sql.DB, _ bool) (bool, error) {
			if cancelDB != oldControl {
				t.Fatalf("reconnect control = %p, want %p", cancelDB, oldControl)
			}
			server.db = businessDB
			server.cancelDB = nil
			return false, nil
		},
	)
	if err != nil {
		t.Fatal(err)
	}
	if session.controlKey != "" {
		t.Fatalf("detached control key = %q, want empty", session.controlKey)
	}
	if _, exists := runtime.controls[controlKey]; exists {
		t.Fatal("detached shared control should be removed")
	}
	if err := businessDB.Ping(); err != nil {
		t.Fatalf("business reconnect should remain usable: %v", err)
	}
	if err := oldControl.Ping(); err == nil {
		t.Fatal("detached shared control should be closed")
	}

	replacementControl, err := sql.Open("xugu-test-fast", "replacement-control")
	if err != nil {
		t.Fatal(err)
	}
	opened := 0
	replacementKey, replacementDB, err := runtime.acquireControlWith(
		params,
		func(connectParams) (*sql.DB, error) {
			opened++
			return replacementControl, nil
		},
	)
	if err != nil {
		t.Fatal(err)
	}
	if opened != 1 || replacementKey != controlKey || replacementDB != replacementControl {
		t.Fatalf("unexpected replacement control: opened=%d key=%q db=%p", opened, replacementKey, replacementDB)
	}
	if control := runtime.controls[controlKey]; control == nil || control.refs != 1 || control.db != replacementControl {
		t.Fatalf("replacement control not registered: %#v", control)
	}
	runtime.releaseControl(replacementKey)
}

func TestNewXuguDatabaseSessionFindsOnlyNewSession(t *testing.T) {
	existing := xuguDatabaseSession{nodeID: 1, sessionID: 10}
	created := xuguDatabaseSession{nodeID: 1, sessionID: 11}
	result, err := newXuguDatabaseSession(
		map[xuguDatabaseSession]struct{}{existing: {}},
		map[xuguDatabaseSession]struct{}{existing: {}, created: {}},
	)
	if err != nil {
		t.Fatal(err)
	}
	if result != created {
		t.Fatalf("unexpected session: %+v", result)
	}
}

func TestControlSessionFromSnapshotDegradesWhenAmbiguous(t *testing.T) {
	existing := xuguDatabaseSession{nodeID: 1, sessionID: 10}
	createdA := xuguDatabaseSession{nodeID: 1, sessionID: 11}
	createdB := xuguDatabaseSession{nodeID: 1, sessionID: 12}

	if _, n, ok := controlSessionFromSnapshot(
		map[xuguDatabaseSession]struct{}{existing: {}},
		map[xuguDatabaseSession]struct{}{existing: {}, createdA: {}, createdB: {}},
	); ok || n != 2 {
		t.Fatalf("expected ambiguous session set to degrade with n=2, got ok=%v n=%d", ok, n)
	}
	if _, n, ok := controlSessionFromSnapshot(
		map[xuguDatabaseSession]struct{}{existing: {}},
		map[xuguDatabaseSession]struct{}{existing: {}},
	); ok || n != 0 {
		t.Fatalf("expected empty delta to degrade with n=0, got ok=%v n=%d", ok, n)
	}
	if _, err := newXuguDatabaseSession(
		map[xuguDatabaseSession]struct{}{existing: {}},
		map[xuguDatabaseSession]struct{}{existing: {}, createdA: {}, createdB: {}},
	); err == nil {
		t.Fatal("expected error when session identity is ambiguous")
	}

	// Unique new session still attaches.
	if got, n, ok := controlSessionFromSnapshot(
		map[xuguDatabaseSession]struct{}{existing: {}},
		map[xuguDatabaseSession]struct{}{existing: {}, createdA: {}},
	); !ok || n != 1 || got != createdA {
		t.Fatalf("expected unique session %v, got %v ok=%v n=%d", createdA, got, ok, n)
	}
}

func TestCancelActiveQueryWithoutKillSessionIsSafe(t *testing.T) {
	s := newServer()
	// Degraded sessions leave killSession nil; cancel must not panic.
	s.killSession = nil
	s.cancelActiveQuery()

	ctx, cancel := s.beginActiveOperationWithTimeout(1)
	defer s.endActiveOperation(cancel)
	if ctx == nil {
		t.Fatal("expected active context")
	}
	s.cancelActiveQuery()
}

func TestServerDisconnectClearsDegradedControlState(t *testing.T) {
	s := newServer()
	s.params = connectParams{Database: "SHOP_DEMO", Username: "DBX_LOCAL_TEST"}
	s.nodeID = 0
	s.databaseSessionID = 0
	s.killSession = nil
	s.cancelDB = nil
	s.ownsCancelDB = false
	if err := s.disconnect(); err != nil {
		t.Fatal(err)
	}
	if s.db != nil || s.cancelDB != nil || s.killSession != nil {
		t.Fatalf("expected cleared session state, got db=%v cancelDB=%v killSessionSet=%v", s.db, s.cancelDB, s.killSession != nil)
	}
}

func TestXuguControlSessionRequiresSystemLogin(t *testing.T) {
	for _, tc := range []struct {
		name   string
		params connectParams
		want   bool
	}{
		{"system administrator", connectParams{Database: " system ", Username: "sysdba"}, true},
		{"ordinary user in system", connectParams{Database: "SYSTEM", Username: "DBX_USER"}, false},
		{"database-scoped administrator", connectParams{Database: "SHOP_DEMO", Username: "SYSDBA"}, false},
		{"database-scoped native DSN", connectParams{ConnectionString: "IP=db.example.com;DB=SHOP_DEMO;USER=SYSDBA", Username: "SYSDBA"}, false},
		{"system JDBC URL", connectParams{ConnectionString: "jdbc:xugu://db.example.com:5138/SYSTEM", Username: "SYSDBA"}, true},
		{"selected database overrides URL", connectParams{Database: "SHOP_DEMO", ConnectionString: "jdbc:xugu://db.example.com:5138/SYSTEM", Username: "SYSDBA"}, false},
		{"missing database", connectParams{Username: "SYSDBA"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := xuguControlSessionEligible(tc.params); got != tc.want {
				t.Fatalf("SYSTEM control eligibility = %t, want %t", got, tc.want)
			}
		})
	}
}

func TestXuguControlParamsForcesSystemDatabase(t *testing.T) {
	params := connectParams{
		Host:     "127.0.0.1",
		Port:     5138,
		Database: "SHOP_DEMO",
		Username: "DBX_LOCAL_TEST",
		Password: "secret",
	}
	control := xuguControlParams(params)
	if control.Database != "SYSTEM" {
		t.Fatalf("control database = %q, want SYSTEM", control.Database)
	}
	if control.ConnectionString != "" {
		t.Fatalf("control connection string should be cleared, got %q", control.ConnectionString)
	}
	if params.Database != "SHOP_DEMO" {
		t.Fatal("xuguControlParams must not mutate caller's database")
	}
}

func TestXuguSessionAppNameIsStableAndDoesNotExposeSessionID(t *testing.T) {
	name := xuguSessionAppName("tab-session-secret")
	if name != xuguSessionAppName("tab-session-secret") {
		t.Fatal("app name should be stable")
	}
	if strings.Contains(name, "tab-session-secret") || !strings.HasPrefix(name, "DBX_") {
		t.Fatalf("unexpected app name: %s", name)
	}
}

func TestCloseMissingQuerySessionReturnsFalse(t *testing.T) {
	s := newServer()
	resp, shutdown := s.handleLine(`{"jsonrpc":"2.0","id":8,"method":"close_query_session","params":{"sessionId":"missing"}}`)
	if shutdown {
		t.Fatal("close_query_session should not shut down the server")
	}
	if resp.Error != nil {
		t.Fatalf("unexpected error: %v", resp.Error)
	}
	if resp.Result != false {
		t.Fatalf("expected false result, got %#v", resp.Result)
	}
}

func TestListDataTypesReturnsXuguTypes(t *testing.T) {
	s := newServer()
	resp, shutdown := s.handleLine(`{"jsonrpc":"2.0","id":9,"method":"list_data_types","params":{"database":"demo"}}`)
	if shutdown {
		t.Fatal("list_data_types should not shut down the server")
	}
	if resp.Error != nil {
		t.Fatalf("unexpected error: %v", resp.Error)
	}
	data, err := json.Marshal(resp.Result)
	if err != nil {
		t.Fatal(err)
	}
	var result []string
	if err := json.Unmarshal(data, &result); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"INTEGER", "VARCHAR", "NUMERIC", "INT",
		"TINYINT", "DOUBLE", "DATETIME", "DATETIME WITH TIME ZONE", "TIME WITH TIME ZONE", "TIMESTAMP WITH TIME ZONE",
		"INTERVAL YEAR", "INTERVAL DAY TO SECOND", "GUID", "ROWID", "JSON", "BIT", "VARBIT",
		"INTEGER[]", "DOUBLE[]", "CHAR[]", "CLOB[]",
	} {
		if !contains(result, want) {
			t.Fatalf("expected data type %q in %v", want, result)
		}
	}
	for _, pseudoType := range []string{"NULL", `"NULL"`, "ARRAY", "ROWVERSION", "POINT", "LSEG", "LINE", "BOX", "PATH", "POLYGON", "CIRCLE"} {
		if contains(result, pseudoType) {
			t.Fatalf("pseudo/internal type %q must not be offered as a regular column type: %v", pseudoType, result)
		}
	}
}

func TestEmptyResultSlicesMarshalAsArrays(t *testing.T) {
	data, err := json.Marshal(queryResult{})
	if err != nil {
		t.Fatal(err)
	}
	text := string(data)
	if strings.Contains(text, `"columns":null`) || strings.Contains(text, `"column_types":null`) || strings.Contains(text, `"rows":null`) {
		t.Fatalf("query result should marshal nil slices as arrays: %s", text)
	}

	data, err = json.Marshal(indexInfo{})
	if err != nil {
		t.Fatal(err)
	}
	text = string(data)
	if strings.Contains(text, `"columns":null`) || strings.Contains(text, `"included_columns":null`) {
		t.Fatalf("index info should marshal nil slices as arrays: %s", text)
	}
}

func TestGetTableDDLResultMarshalsAsString(t *testing.T) {
	data, err := json.Marshal("CREATE TABLE SYSDBA.ORDERS (ID INT)")
	if err != nil {
		t.Fatal(err)
	}
	var ddl string
	if err := json.Unmarshal(data, &ddl); err != nil {
		t.Fatalf("get_table_ddl result must deserialize as a string: %v", err)
	}
}

func TestBuildDSNUsesConnectionStringWhenProvided(t *testing.T) {
	dsn := buildDSN(connectParams{ConnectionString: "IP=db.example.com;DB=SYSTEM;User=SYSDBA;PWD=secret;Port=5138"})

	if dsn != "IP=db.example.com;DB=SYSTEM;User=SYSDBA;PWD=secret;Port=5138" {
		t.Fatalf("unexpected dsn: %s", dsn)
	}
}

func protocolContract(t *testing.T) struct {
	ProtocolVersion int      `json:"protocolVersion"`
	AllCapabilities []string `json:"allCapabilities"`
} {
	t.Helper()
	data, err := os.ReadFile("../../common/src/main/resources/agent-protocol-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var contract struct {
		ProtocolVersion int      `json:"protocolVersion"`
		AllCapabilities []string `json:"allCapabilities"`
	}
	if err := json.Unmarshal(data, &contract); err != nil {
		t.Fatal(err)
	}
	return contract
}

func TestBuildDSNUsesConnectionFields(t *testing.T) {
	dsn := buildDSN(connectParams{
		Host:     "db.example.com",
		Port:     15138,
		Database: "demo",
		Username: "sysdba",
		Password: "secret",
	})

	for _, part := range []string{"IP=db.example.com", "DB=demo", "User=sysdba", "PWD=secret", "Port=15138"} {
		if !strings.Contains(dsn, part) {
			t.Fatalf("dsn should contain %s, got: %s", part, dsn)
		}
	}
}

func TestOpenDBRejectsMissingDatabaseBeforeOpeningDriver(t *testing.T) {
	tests := []struct {
		name   string
		params connectParams
	}{
		{name: "empty structured database", params: connectParams{Host: "db.example.com", Username: "app"}},
		{name: "whitespace structured database", params: connectParams{Host: "db.example.com", Database: " \t ", Username: "app"}},
		{name: "empty native DSN database", params: connectParams{ConnectionString: "IP=db.example.com;DB=;User=app"}},
		{name: "quoted whitespace native DSN database", params: connectParams{ConnectionString: "IP=db.example.com;DB='  ';User=app"}},
		{name: "URL without database", params: connectParams{ConnectionString: "xugu://app:secret@db.example.com:5138/"}},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			db, err := openDB(test.params)
			if err == nil {
				if db != nil {
					_ = db.Close()
				}
				t.Fatal("expected missing database to be rejected before opening the driver")
			}
			if !strings.Contains(err.Error(), "XuguDB requires an existing database name") {
				t.Fatalf("unexpected missing-database error: %v", err)
			}
		})
	}
}

func TestBuildDSNUsesDefaultPort(t *testing.T) {
	dsn := buildDSN(connectParams{
		Host:     "db.example.com",
		Database: "demo",
		Username: "sysdba",
		Password: "secret",
	})

	if !strings.Contains(dsn, "Port=5138") {
		t.Fatalf("dsn should default to Xugu port, got: %s", dsn)
	}
}

func TestBuildDSNParsesJdbcURL(t *testing.T) {
	dsn := buildDSN(connectParams{
		Username:         "sysdba",
		Password:         "secret",
		ConnectionString: "jdbc:xugu://db.example.com:15138/demo",
	})

	for _, part := range []string{"IP=db.example.com", "DB=demo", "User=sysdba", "PWD=secret", "Port=15138"} {
		if !strings.Contains(dsn, part) {
			t.Fatalf("dsn should contain %s, got: %s", part, dsn)
		}
	}
}

func TestBuildDSNParsesDBXURL(t *testing.T) {
	dsn := buildDSN(connectParams{
		ConnectionString: "xugu://sysdba:secret@db.example.com:15138/demo",
	})

	for _, part := range []string{"IP=db.example.com", "DB=demo", "User=sysdba", "PWD=secret", "Port=15138"} {
		if !strings.Contains(dsn, part) {
			t.Fatalf("dsn should contain %s, got: %s", part, dsn)
		}
	}
}

func TestBuildDSNOverridesSelectedDatabase(t *testing.T) {
	tests := []struct {
		name   string
		params connectParams
		want   string
	}{
		{
			name: "native DSN",
			params: connectParams{
				Database:         "SHOP_DEMO",
				ConnectionString: "IP=db.example.com;DB=SYSTEM;User=SYSDBA;PWD=secret;Port=5138",
			},
			want: "IP=db.example.com;DB=SHOP_DEMO;User=SYSDBA;PWD=secret;Port=5138",
		},
		{
			name: "JDBC URL",
			params: connectParams{
				Database:         "SHOP_DEMO",
				Username:         "sysdba",
				Password:         "secret",
				ConnectionString: "jdbc:xugu://db.example.com:15138/SYSTEM?note=DB=shadow",
				URLParams:        "TRACE_LABEL=DB=SYSTEM",
			},
			want: "IP=db.example.com;DB=SHOP_DEMO;User=sysdba;PWD=secret;Port=15138;CHAR_SET=UTF8;TRACE_LABEL=DB=SYSTEM",
		},
		{
			name: "DBX URL",
			params: connectParams{
				Database:         "SHOP_DEMO",
				ConnectionString: "xugu://sysdba:secret@db.example.com:15138/SYSTEM?note=DB=shadow",
				URLParams:        "TRACE_LABEL=DB=SYSTEM",
			},
			want: "IP=db.example.com;DB=SHOP_DEMO;User=sysdba;PWD=secret;Port=15138;CHAR_SET=UTF8;TRACE_LABEL=DB=SYSTEM",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := buildDSN(test.params); got != test.want {
				t.Fatalf("unexpected dsn:\n got: %s\nwant: %s", got, test.want)
			}
		})
	}
}

func TestBuildDSNPreservesConnectionDatabaseWithoutSelection(t *testing.T) {
	tests := []struct {
		name   string
		params connectParams
		want   string
	}{
		{
			name: "native DSN",
			params: connectParams{
				Database:         "   ",
				ConnectionString: "IP=db.example.com;DB=SYSTEM;User=SYSDBA;PWD=secret;Port=5138",
			},
			want: "IP=db.example.com;DB=SYSTEM;User=SYSDBA;PWD=secret;Port=5138",
		},
		{
			name: "JDBC URL",
			params: connectParams{
				Username:         "sysdba",
				Password:         "secret",
				ConnectionString: "jdbc:xugu://db.example.com:15138/SYSTEM",
			},
			want: "IP=db.example.com;DB=SYSTEM;User=sysdba;PWD=secret;Port=15138;CHAR_SET=UTF8",
		},
		{
			name: "DBX URL",
			params: connectParams{
				ConnectionString: "xugu://sysdba:secret@db.example.com:15138/SYSTEM",
			},
			want: "IP=db.example.com;DB=SYSTEM;User=sysdba;PWD=secret;Port=15138;CHAR_SET=UTF8",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := buildDSN(test.params); got != test.want {
				t.Fatalf("unexpected dsn:\n got: %s\nwant: %s", got, test.want)
			}
		})
	}
}

func TestBuildDSNOverridesOnlyNativeDatabaseParameters(t *testing.T) {
	dsn := buildDSN(connectParams{
		Database:         "  sales;east's  ",
		ConnectionString: "IP=db.example.com;DB=SYSTEM;User=SYSDBA;PWD='secret;DB=shadow';Port=5138;NOTE='DB=archive;keep';db=LEGACY",
	})
	want := "IP=db.example.com;DB='sales;east''s';User=SYSDBA;PWD='secret;DB=shadow';Port=5138;NOTE='DB=archive;keep';db='sales;east''s'"

	if dsn != want {
		t.Fatalf("unexpected dsn:\n got: %s\nwant: %s", dsn, want)
	}
}

func TestBuildDSNAppendsURLParams(t *testing.T) {
	dsn := buildDSN(connectParams{
		Host:      "db.example.com",
		Database:  "demo",
		Username:  "sysdba",
		Password:  "secret",
		URLParams: "AUTO_COMMIT=on;CHAR_SET=UTF8",
	})

	for _, part := range []string{"AUTO_COMMIT=on", "CHAR_SET=UTF8"} {
		if !strings.Contains(dsn, part) {
			t.Fatalf("dsn should contain %s, got: %s", part, dsn)
		}
	}
}

func TestBuildDSNDefaultsToUTF8(t *testing.T) {
	dsn := buildDSN(connectParams{
		Host:     "db.example.com",
		Database: "demo",
		Username: "sysdba",
		Password: "secret",
	})

	if !strings.Contains(dsn, "CHAR_SET=UTF8") {
		t.Fatalf("dsn should default to UTF8, got: %s", dsn)
	}
}

func TestBuildDSNRespectsExplicitCharset(t *testing.T) {
	dsn := buildDSN(connectParams{
		Host:      "db.example.com",
		Database:  "demo",
		Username:  "sysdba",
		Password:  "secret",
		URLParams: "CHAR_SET=GBK",
	})

	if strings.Contains(dsn, "CHAR_SET=UTF8") || !strings.Contains(dsn, "CHAR_SET=GBK") {
		t.Fatalf("dsn should respect explicit charset, got: %s", dsn)
	}
}

func TestListDatabasesSQLUsesXuguDictionary(t *testing.T) {
	sqlText := strings.ToUpper(xuguListDatabasesSQL)

	if !strings.Contains(sqlText, "ALL_DATABASES") || strings.Contains(sqlText, "SYS_DATABASES") {
		t.Fatalf("database listing should query low-privilege ALL_DATABASES, got: %s", xuguListDatabasesSQL)
	}
	if strings.Contains(sqlText, "CURRENT_DB_ID") {
		t.Fatalf("database listing must remain global instead of being scoped to CURRENT_DB_ID: %s", xuguListDatabasesSQL)
	}
}

func TestFallbackDatabasesFromParams(t *testing.T) {
	cases := []struct {
		name   string
		params connectParams
		want   string
	}{
		{
			name: "database field",
			params: connectParams{
				Database: "LOWPRIV",
			},
			want: "LOWPRIV",
		},
		{
			name: "dbx url",
			params: connectParams{
				ConnectionString: "xugu://user:secret@db.example.com:5138/demo",
			},
			want: "demo",
		},
		{
			name: "jdbc url",
			params: connectParams{
				ConnectionString: "jdbc:xugu://db.example.com:5138/reporting",
			},
			want: "reporting",
		},
		{
			name: "native dsn",
			params: connectParams{
				ConnectionString: "IP=db.example.com;DB=SYSTEM;User=SYSDBA;PWD=secret;Port=5138",
			},
			want: "SYSTEM",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := fallbackDatabasesFromParams(tc.params)
			if len(got) != 1 || got[0].Name != tc.want {
				t.Fatalf("unexpected fallback databases: got=%v want=%s", got, tc.want)
			}
		})
	}
}

func TestUseDatabaseSkipsConfiguredDatabase(t *testing.T) {
	s := newServer()
	s.params = connectParams{Database: "SYSTEM"}

	if err := s.useDatabase("system"); err != nil {
		t.Fatalf("expected configured database USE to be skipped, got: %v", err)
	}
}

func TestConfiguredDatabaseName(t *testing.T) {
	cases := []struct {
		params connectParams
		want   string
	}{
		{params: connectParams{Database: "SYSTEM"}, want: "SYSTEM"},
		{params: connectParams{ConnectionString: "xugu://user:secret@db.example.com:5138/demo"}, want: "demo"},
		{params: connectParams{ConnectionString: "jdbc:xugu://db.example.com:5138/reporting"}, want: "reporting"},
		{params: connectParams{ConnectionString: "IP=db.example.com;DB=SYSTEM;User=SYSDBA;PWD=secret"}, want: "SYSTEM"},
		{params: connectParams{ConnectionString: "IP=db.example.com;DB='shop;east';User=APP"}, want: "shop;east"},
		{params: connectParams{ConnectionString: "IP=db.example.com;DB='sales''east';User=APP"}, want: "sales'east"},
		{params: connectParams{ConnectionString: "IP=db.example.com;DB='  ';User=APP"}, want: ""},
	}

	for _, tc := range cases {
		if got := configuredDatabaseName(tc.params); got != tc.want {
			t.Fatalf("configuredDatabaseName(%+v) = %q, want %q", tc.params, got, tc.want)
		}
	}
}

func TestSchemaListingSQLUsesLowPrivilegeDictionary(t *testing.T) {
	sqlText := strings.ToUpper(xuguListSchemasSQL)

	if !strings.Contains(sqlText, "ALL_SCHEMAS") || strings.Contains(sqlText, "SYS_SCHEMAS") {
		t.Fatalf("schema listing should query low-privilege ALL_SCHEMAS, got: %s", xuguListSchemasSQL)
	}
	if !strings.Contains(sqlText, "ALL_SYNONYMS") || !strings.Contains(sqlText, "IS_PUBLIC_SCOPE") {
		t.Fatalf("schema listing should expose public synonyms in the same query: %s", xuguListSchemasSQL)
	}
	if !strings.Contains(sqlText, "DB_ID = CURRENT_DB_ID") {
		t.Fatalf("schema listing must be scoped to the selected database: %s", xuguListSchemasSQL)
	}
}

func TestXuguListSchemasExposesPublicScopeWithoutGUESTCollision(t *testing.T) {
	db, err := sql.Open("xugu-test-schema-listing", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	cases := []struct {
		name         string
		realGuest    bool
		realReserved bool
		public       bool
		want         []string
	}{
		{name: "private only", want: []string{"APP_TEST", "SYSDBA", xuguSchedulerJobScope}},
		{name: "public synonyms", public: true, want: []string{"APP_TEST", "SYSDBA", xuguPublicSynonymScope, xuguSchedulerJobScope}},
		{name: "public with real guest", realGuest: true, public: true, want: []string{"APP_TEST", "GUEST", "SYSDBA", xuguPublicSynonymScope, xuguSchedulerJobScope}},
		{name: "public with former reserved schema", realReserved: true, public: true, want: []string{"APP_TEST", "__DBX_XUGU_PUBLIC_SYNONYMS__", "SYSDBA", xuguPublicSynonymScope, xuguSchedulerJobScope}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			xuguSchemaListingState.Lock()
			xuguSchemaListingState.realGuest = tc.realGuest
			xuguSchemaListingState.realReserved = tc.realReserved
			xuguSchemaListingState.public = tc.public
			xuguSchemaListingState.combinedUnavailable = false
			xuguSchemaListingState.queryCount = 0
			xuguSchemaListingState.Unlock()

			s := newServer()
			s.db = db
			got, err := s.listSchemas()
			if err != nil {
				t.Fatalf("listSchemas() error: %v", err)
			}
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("listSchemas() = %v, want %v", got, tc.want)
			}
			xuguSchemaListingState.Lock()
			queryCount := xuguSchemaListingState.queryCount
			xuguSchemaListingState.Unlock()
			if queryCount != 1 {
				t.Fatalf("listSchemas() made %d metadata requests, want 1", queryCount)
			}
		})
	}
}

func TestXuguListSchemasFallsBackWhenCombinedQueryIsUnavailable(t *testing.T) {
	db, err := sql.Open("xugu-test-schema-listing", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	xuguSchemaListingState.Lock()
	xuguSchemaListingState.realGuest = true
	xuguSchemaListingState.realReserved = false
	xuguSchemaListingState.public = true
	xuguSchemaListingState.combinedUnavailable = true
	xuguSchemaListingState.queryCount = 0
	xuguSchemaListingState.Unlock()

	s := newServer()
	s.db = db
	got, err := s.listSchemas()
	if err != nil {
		t.Fatalf("listSchemas() error: %v", err)
	}
	if want := []string{"APP_TEST", "GUEST", "SYSDBA", xuguSchedulerJobScope}; !reflect.DeepEqual(got, want) {
		t.Fatalf("listSchemas() = %v, want %v", got, want)
	}
	xuguSchemaListingState.Lock()
	queryCount := xuguSchemaListingState.queryCount
	xuguSchemaListingState.Unlock()
	if queryCount != 2 {
		t.Fatalf("fallback listSchemas() made %d metadata requests, want 2", queryCount)
	}
}

func TestXuguMetadataQueriesAreCurrentDatabaseScoped(t *testing.T) {
	queries := map[string]string{
		"schemas":        xuguListSchemasSQL,
		"primary keys":   xuguPrimaryKeyColumnsSQL,
		"columns":        xuguListColumnsSQL,
		"legacy columns": xuguLegacyListColumnsSQL,
		"indexes":        xuguListIndexesSQL,
		"table metadata": xuguTableMetadataSQL,
		"identity":       xuguTableIdentitySQL,
		"constraints":    xuguTableConstraintsSQL,
		"foreign keys":   xuguTableForeignKeysSQL,
		"partitions":     xuguTablePartitionsSQL,
		"subpartitions":  xuguTableSubpartitionsSQL,
		"sequences":      xuguCatalogSequenceNameSelectSQL,
		"synonyms":       xuguCatalogSynonymSelectSQL,
	}
	for name, query := range queries {
		if !strings.Contains(strings.ToUpper(query), "CURRENT_DB_ID") {
			t.Errorf("%s metadata query is not scoped to the selected database: %s", name, query)
		}
	}

	for name, query := range map[string]string{
		"tables":  xuguListTablesQuery("APP_TEST", metadataListConstraints{}).SQL,
		"objects": xuguListObjectsQuery("APP_TEST", metadataListConstraints{}).SQL,
	} {
		if !strings.Contains(strings.ToUpper(query), "CURRENT_DB_ID") {
			t.Errorf("%s listing query is not scoped to the selected database: %s", name, query)
		}
	}

	for _, objectType := range []string{"VIEW", "TRIGGER", "PROCEDURE", "FUNCTION", "PACKAGE", "PACKAGE_BODY", "TYPE", "TYPE_BODY"} {
		query, _, err := objectSourceQuery("APP_TEST", "OBJECT", objectType)
		if err != nil {
			t.Fatalf("object source query for %s: %v", objectType, err)
		}
		if !strings.Contains(strings.ToUpper(query), "CURRENT_DB_ID") {
			t.Errorf("%s source query is not scoped to the selected database: %s", objectType, query)
		}
	}

	for name, query := range map[string]string{
		"catalog table lookup":     xuguCatalogTableNameQuery("APP_TEST", "T", false),
		"catalog table fallback":   xuguCatalogTableNameQuery("APP_TEST", "T", true),
		"sequence metadata":        xuguSequenceMetadataQuery("APP_TEST", "S"),
		"sequence exact lookup":    xuguCatalogSequenceNameQuery("APP_TEST", "S", false),
		"sequence fallback lookup": xuguCatalogSequenceNameQuery("APP_TEST", "S", true),
		"synonym exact lookup":     xuguCatalogSynonymQuery("APP_TEST", "S", false),
		"synonym fallback lookup":  xuguCatalogSynonymQuery("APP_TEST", "S", true),
	} {
		if !strings.Contains(strings.ToUpper(query), "CURRENT_DB_ID") {
			t.Errorf("%s is not scoped to the selected database: %s", name, query)
		}
	}
}

func TestPrimaryKeySQLUsesLowPrivilegeDictionary(t *testing.T) {
	sqlText := strings.ToUpper(xuguPrimaryKeyColumnsSQL)

	for _, want := range []string{"ALL_CONSTRAINTS", "ALL_TABLES", "ALL_SCHEMAS"} {
		if !strings.Contains(sqlText, want) {
			t.Fatalf("primary key listing should query %s, got: %s", want, xuguPrimaryKeyColumnsSQL)
		}
	}
	for _, forbidden := range []string{"SYS_CONSTRAINTS", "SYS_TABLES", "SYS_SCHEMAS"} {
		if strings.Contains(sqlText, forbidden) {
			t.Fatalf("primary key listing should not query %s, got: %s", forbidden, xuguPrimaryKeyColumnsSQL)
		}
	}
}

func TestColumnSQLUsesLowPrivilegeDictionary(t *testing.T) {
	sqlText := strings.ToUpper(xuguListColumnsSQL)

	for _, want := range []string{"ALL_COLUMNS", "ALL_TABLES", "ALL_SCHEMAS", "COMMENTS", `"VARYING"`} {
		if !strings.Contains(sqlText, want) {
			t.Fatalf("column listing should query %s, got: %s", want, xuguListColumnsSQL)
		}
	}
	for _, forbidden := range []string{"SYS_COLUMNS", "SYS_TABLES", "SYS_SCHEMAS"} {
		if strings.Contains(sqlText, forbidden) {
			t.Fatalf("column listing should not query %s, got: %s", forbidden, xuguListColumnsSQL)
		}
	}
}

func TestLegacyColumnSQLSupportsServersWithoutOnNullMetadata(t *testing.T) {
	sqlText := strings.ToUpper(xuguLegacyListColumnsSQL)

	for _, want := range []string{"ALL_COLUMNS", "ALL_TABLES", "ALL_SCHEMAS", "COMMENTS", `"VARYING"`} {
		if !strings.Contains(sqlText, want) {
			t.Fatalf("legacy column listing should query %s, got: %s", want, xuguLegacyListColumnsSQL)
		}
	}
	if strings.Contains(sqlText, "ON_NULL") {
		t.Fatalf("legacy column listing should not require ON_NULL, got: %s", xuguLegacyListColumnsSQL)
	}
}

func TestXuguMissingOnNullColumnErrorDetection(t *testing.T) {
	if !isXuguMissingOnNullColumnError(errors.New("[E10049 L2 C57] 字段变量或函数\"C\".\"ON_NULL\"不存在\x00")) {
		t.Fatal("expected the Xugu 12.0 missing ON_NULL error to use the legacy column query")
	}
	if !isXuguMissingOnNullColumnError(errors.New(`column C.ON_NULL does not exist`)) {
		t.Fatal("expected an English missing ON_NULL error to use the legacy column query")
	}
	for _, err := range []error{
		errors.New("network timeout"),
		errors.New("column C.OTHER_COLUMN does not exist"),
		errors.New("permission denied for C.ON_NULL"),
	} {
		if isXuguMissingOnNullColumnError(err) {
			t.Fatalf("unexpected legacy column fallback for %q", err)
		}
	}
}

func TestGetColumnsFallsBackWhenOnNullMetadataIsUnavailable(t *testing.T) {
	db, err := sql.Open("xugu-test-legacy-columns", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	s := newServer()
	s.db = db
	columns, err := s.getColumns("SYSDBA", "PRODUCTS")
	if err != nil {
		t.Fatal(err)
	}
	if len(columns) != 1 {
		t.Fatalf("expected one legacy column, got %#v", columns)
	}
	column := columns[0]
	if column.Name != "PRODUCT_ID" || column.DataType != "INTEGER" || !column.IsPrimaryKey || column.IsNullable {
		t.Fatalf("unexpected legacy column metadata: %#v", column)
	}
}

func TestXuguPrimaryKeyMatchesColumnCaseWhenCatalogsDisagree(t *testing.T) {
	primaryKeys := map[string]bool{"ID": true}
	if !xuguPrimaryKeyMatches("id", primaryKeys) {
		t.Fatal("expected an unquoted primary key to match the column despite case differences")
	}
	if !xuguPrimaryKeyMatches("ID", primaryKeys) {
		t.Fatal("expected an exact primary-key match")
	}
}

func TestXuguPrimaryKeyMatchingDoesNotGuessAmbiguousCase(t *testing.T) {
	primaryKeys := map[string]bool{"ID": true, "id": true}
	if xuguPrimaryKeyMatches("Id", primaryKeys) {
		t.Fatal("must not choose between primary-key names that differ only by case")
	}
}

func TestGetColumnsMarksXuguIdentityColumnsAsAutoIncrement(t *testing.T) {
	db, err := sql.Open("xugu-test-table-ddl", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	s := newServer()
	s.db = db
	columns, err := s.getColumns("APP", "CHILD")
	if err != nil {
		t.Fatalf("get columns: %v", err)
	}
	if len(columns) != 2 {
		t.Fatalf("expected two columns, got %#v", columns)
	}
	if columns[0].Name != "ID" || columns[0].Extra == nil || *columns[0].Extra != "auto_increment" {
		t.Fatalf("identity column should be marked auto_increment: %#v", columns[0])
	}
	if columns[1].Name != "PARENT_ID" || columns[1].Extra != nil {
		t.Fatalf("ordinary column must not be marked auto_increment: %#v", columns[1])
	}
}

func TestXuguIdentityColumnMatchingIsCaseInsensitiveOnlyWhenUnambiguous(t *testing.T) {
	if !xuguIdentityMatchesColumn("id", map[string]xuguIdentityInfo{"ID": {Column: "ID"}}) {
		t.Fatal("expected an unambiguous case-insensitive identity match")
	}
	if xuguIdentityMatchesColumn("id", map[string]xuguIdentityInfo{
		"ID": {Column: "ID"},
		"Id": {Column: "Id"},
	}) {
		t.Fatal("ambiguous case-insensitive identity names must not match")
	}
}

func TestIndexSQLUsesLowPrivilegeDictionary(t *testing.T) {
	sqlText := strings.ToUpper(xuguListIndexesSQL)

	for _, want := range []string{"ALL_INDEXES", "ALL_TABLES", "ALL_SCHEMAS", "KEYS"} {
		if !strings.Contains(sqlText, want) {
			t.Fatalf("index listing should query %s, got: %s", want, xuguListIndexesSQL)
		}
	}
	for _, forbidden := range []string{"SYS_INDEXES", "SYS_TABLES", "SYS_SCHEMAS"} {
		if strings.Contains(sqlText, forbidden) {
			t.Fatalf("index listing should not query %s, got: %s", forbidden, xuguListIndexesSQL)
		}
	}
}

func TestIndexPartitionMetadataUsesLowPrivilegeDictionary(t *testing.T) {
	for name, query := range map[string]string{
		"index attributes":    xuguIndexPartitionAttributesSQL,
		"index partitions":    xuguIndexPartitionsSQL,
		"index subpartitions": xuguIndexSubpartitionsSQL,
	} {
		t.Run(name, func(t *testing.T) {
			upper := strings.ToUpper(query)
			for _, want := range []string{"ALL_INDEXES", "ALL_TABLES", "ALL_SCHEMAS", "CURRENT_DB_ID"} {
				if !strings.Contains(upper, want) {
					t.Fatalf("%s query should contain %s: %s", name, want, query)
				}
			}
			if name != "index attributes" && !strings.Contains(upper, "ALL_IDX_") {
				t.Fatalf("%s query should use the low-privilege index partition view: %s", name, query)
			}
			for _, forbidden := range []string{"SYS_INDEXES", "SYS_IDX_PARTIS", "SYS_IDX_SUBPARTIS"} {
				if strings.Contains(upper, forbidden) {
					t.Fatalf("%s query should not use %s: %s", name, forbidden, query)
				}
			}
		})
	}
	if !strings.Contains(strings.ToUpper(xuguIndexPartitionAttributesSQL), "IS_LOCAL") {
		t.Fatal("index attributes query must preserve LOCAL scope")
	}
	for _, query := range []string{xuguIndexPartitionAttributesSQL, xuguIndexPartitionsSQL, xuguIndexSubpartitionsSQL} {
		upper := strings.ToUpper(query)
		if !strings.Contains(upper, "SCHEMA_NAME = ?") || !strings.Contains(upper, "TABLE_NAME = ?") {
			t.Fatalf("index metadata query must be scoped to the resolved schema/table: %s", query)
		}
	}
}

func TestXuguIndexScopeDDL(t *testing.T) {
	indexType := "BTREE"
	cases := []struct {
		name  string
		index indexInfo
		want  string
	}{
		{
			name:  "ordinary index does not invent GLOBAL",
			index: indexInfo{IndexType: &indexType},
			want:  " INDEXTYPE IS BTREE",
		},
		{
			name:  "spatial index preserves Xugu RTREE type",
			index: indexInfo{IndexType: indexTypePtr("RTREE")},
			want:  " INDEXTYPE IS RTREE",
		},
		{
			name:  "local partition index",
			index: indexInfo{IndexType: &indexType, IsLocal: true},
			want:  " INDEXTYPE IS BTREE LOCAL",
		},
		{
			name: "global range partition index",
			index: indexInfo{
				IndexType: indexTypePtr("BTREE"), PartitionType: 1, PartitionKey: `"CREATED_AT"`,
				PartitionRowsLoaded: true,
				IndexPartitions: []xuguPartitionInfo{
					{Name: "P1", Value: "'2025-01-01'"},
					{Name: "P2", Value: "'2026-01-01'"},
				},
			},
			want: " GLOBAL PARTITION BY RANGE (\"CREATED_AT\") PARTITIONS (",
		},
		{
			name: "global hash partition index",
			index: indexInfo{
				IndexType: indexTypePtr("BTREE"), PartitionType: 3, PartitionCount: 4,
				PartitionKey: `"CUSTOMER_ID"`, PartitionRowsLoaded: true,
			},
			want: " GLOBAL PARTITION BY HASH (\"CUSTOMER_ID\") PARTITIONS 4",
		},
		{
			name:  "incomplete global metadata is not emitted",
			index: indexInfo{IndexType: indexTypePtr("BTREE"), PartitionType: 1, PartitionKey: `"ID"`},
			want:  " INDEXTYPE IS BTREE",
		},
		{
			name:  "global hash without a count is not emitted",
			index: indexInfo{IndexType: indexTypePtr("BTREE"), PartitionType: 3, PartitionKey: `"ID"`, PartitionRowsLoaded: true},
			want:  " INDEXTYPE IS BTREE",
		},
		{
			name: "malformed global partition row is not emitted",
			index: indexInfo{
				IndexType: indexTypePtr("BTREE"), PartitionType: 2, PartitionKey: `"REGION"`,
				PartitionRowsLoaded: true, IndexPartitions: []xuguPartitionInfo{{Name: "P1"}},
			},
			want: " INDEXTYPE IS BTREE",
		},
		{
			name: "incomplete subpartition keeps valid first level",
			index: indexInfo{
				IndexType: indexTypePtr("BTREE"), PartitionType: 2, PartitionKey: `"REGION"`,
				PartitionRowsLoaded: true, IndexPartitions: []xuguPartitionInfo{{Name: "P1", Value: "'CN'"}},
				SubpartitionType: 3, SubpartitionKey: `"ID"`,
			},
			want: " GLOBAL PARTITION BY LIST (\"REGION\") PARTITIONS (",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var builder strings.Builder
			appendXuguIndexOptions(&builder, tc.index)
			got := builder.String()
			if got != tc.want && !strings.Contains(got, tc.want) {
				t.Fatalf("index option DDL = %q, want %q", got, tc.want)
			}
			if tc.name == "ordinary index does not invent GLOBAL" && strings.Contains(got, "GLOBAL") {
				t.Fatalf("ordinary index must not be labeled GLOBAL: %q", got)
			}
			if tc.name == "incomplete subpartition keeps valid first level" && strings.Contains(got, "SUBPARTITION") {
				t.Fatalf("incomplete subpartition metadata must not produce a partial clause: %q", got)
			}
		})
	}
}

func TestXuguIndexTypeName(t *testing.T) {
	for _, tc := range []struct {
		value any
		want  string
	}{
		{value: int64(0), want: "BTREE"},
		{value: int64(1), want: "RTREE"},
		{value: int64(2), want: "FULLTEXT"},
		{value: int64(3), want: "BITMAP"},
		{value: "RTREE", want: "RTREE"},
		{value: "vendor-specific", want: "vendor-specific"},
	} {
		t.Run(fmt.Sprint(tc.value), func(t *testing.T) {
			if got := indexTypeName(tc.value); got != tc.want {
				t.Fatalf("indexTypeName(%v) = %q, want %q", tc.value, got, tc.want)
			}
		})
	}
}

func indexTypePtr(value string) *string { return &value }

func TestXuguIndexPartitionDetailsStayInternalToTheGenericPayload(t *testing.T) {
	data, err := json.Marshal(indexInfo{
		Name: "IDX_LOCAL", Columns: []string{"ID"}, IsLocal: true,
		PartitionType: 1, PartitionKey: `"ID"`, PartitionRowsLoaded: true,
		IndexPartitions: []xuguPartitionInfo{{Name: "P1", Value: "MAXVALUES"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	text := string(data)
	for _, forbidden := range []string{"is_local", "partition_type", "partition_key", "index_partitions"} {
		if strings.Contains(text, forbidden) {
			t.Fatalf("Xugu-specific index partition field %q leaked into generic metadata: %s", forbidden, text)
		}
	}
	for _, required := range []string{`"name":"IDX_LOCAL"`, `"columns":["ID"]`} {
		if !strings.Contains(text, required) {
			t.Fatalf("generic index metadata lost %q: %s", required, text)
		}
	}
}

func TestTableChildMetadataUsesLowPrivilegeDictionary(t *testing.T) {
	for name, query := range map[string]string{
		"constraints":   xuguTableConstraintsSQL,
		"foreign keys":  xuguTableForeignKeysSQL,
		"partitions":    xuguTablePartitionsSQL,
		"subpartitions": xuguTableSubpartitionsSQL,
	} {
		upper := strings.ToUpper(query)
		if !strings.Contains(upper, "ALL_") {
			t.Fatalf("%s metadata should query ALL_* views: %s", name, query)
		}
		if strings.Contains(upper, "SYS_") {
			t.Fatalf("%s metadata must not require SYS_* privileges: %s", name, query)
		}
	}
	if !strings.Contains(strings.ToUpper(xuguTableConstraintsSQL), "C.CONS_TYPE <> 'F'") {
		t.Fatalf("generic constraints must exclude foreign keys: %s", xuguTableConstraintsSQL)
	}
	if !strings.Contains(strings.ToUpper(xuguTableForeignKeysSQL), "C.CONS_TYPE = 'F'") {
		t.Fatalf("foreign-key metadata must query only foreign keys: %s", xuguTableForeignKeysSQL)
	}
}

func TestTableChildMetadataPresentationHelpers(t *testing.T) {
	if got := xuguConstraintTypeName("F"); got != "FOREIGN KEY" {
		t.Fatalf("foreign key type = %q", got)
	}
	if got := xuguMatchTypeName("U"); got != "SIMPLE" {
		t.Fatalf("simple match type = %q", got)
	}
	if got := xuguAutoPartitionUnit(2); got != "MONTH" {
		t.Fatalf("auto partition unit = %q", got)
	}
	if got := triggerLevelName(int64(1)); got != "FOR EACH ROW" {
		t.Fatalf("row trigger level = %q", got)
	}
	if got := triggerLevelName(int64(2)); got != "FOR STATEMENT" {
		t.Fatalf("statement trigger level = %q", got)
	}
}

func TestListTriggersReturnsXuguTriggerDetails(t *testing.T) {
	db, err := sql.Open("xugu-test-trigger-details", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	s := newServer()
	s.db = db
	s.params.Database = "TEST_DB"

	triggers, err := s.listTriggers("APP", "EVENTS")
	if err != nil {
		t.Fatalf("listTriggers: %v", err)
	}
	if len(triggers) != 2 {
		t.Fatalf("trigger count = %d, want 2", len(triggers))
	}
	row := triggers[0]
	if row.Name != "TR_EVENTS_ROW" || row.Timing != "BEFORE" || row.Event != "INSERT OR UPDATE" || row.Level != "FOR EACH ROW" {
		t.Fatalf("unexpected row trigger identity: %#v", row)
	}
	if row.Condition == nil || *row.Condition != "NEW_VALUE >= 0" || row.Language == nil || *row.Language != "PL/SQL" {
		t.Fatalf("unexpected row trigger metadata: %#v", row)
	}
	if row.Enabled == nil || !*row.Enabled || row.Valid == nil || !*row.Valid {
		t.Fatalf("expected enabled valid row trigger: %#v", row)
	}
	if row.Comment == nil || *row.Comment != "row audit trigger" || row.CreatedAt == nil || *row.CreatedAt != "2026-08-10 09:30:00" {
		t.Fatalf("unexpected row trigger annotation metadata: %#v", row)
	}

	statement := triggers[1]
	if statement.Level != "FOR STATEMENT" || statement.Enabled == nil || *statement.Enabled || statement.Valid == nil || *statement.Valid {
		t.Fatalf("expected disabled invalid statement trigger: %#v", statement)
	}

	objects, err := s.listObjects("APP", metadataListConstraints{ObjectTypes: []string{"TRIGGER"}})
	if err != nil {
		t.Fatalf("listObjects triggers: %v", err)
	}
	if len(objects) != 2 || objects[0].Trigger == nil || objects[0].Trigger.Level != "FOR EACH ROW" || objects[0].Valid == nil || !*objects[0].Valid {
		t.Fatalf("unexpected schema trigger objects: %#v", objects)
	}
}

func TestTableChildMetadataRPCsReturnCatalogObjects(t *testing.T) {
	db, err := sql.Open("xugu-test-table-objects", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	s := newServer()
	s.db = db
	s.params.Database = "SHOP_DEMO"

	for _, test := range []struct {
		method string
		want   string
	}{
		{method: "list_constraints", want: "PRIMARY KEY"},
		{method: "list_partitions", want: "RANGE"},
		{method: "list_subpartitions", want: "LIST"},
	} {
		response, shutdown := s.handleLine(fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"%s","params":{"database":"SHOP_DEMO","schema":"SYSDBA","table":"SHOP_ORDERS"}}`, test.method))
		if shutdown || response.Error != nil {
			t.Fatalf("%s failed: shutdown=%v error=%v", test.method, shutdown, response.Error)
		}
		encoded, err := json.Marshal(response.Result)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(encoded), test.want) {
			t.Fatalf("%s result did not contain %q: %s", test.method, test.want, encoded)
		}
	}
}

func TestXuguMetadataAccessErrorDetection(t *testing.T) {
	tests := []struct {
		name    string
		message string
		want    bool
	}{
		{name: "permission code", message: "[E18012] 权限不够", want: true},
		{name: "permission text", message: "permission denied reading ALL_TABLES", want: true},
		{name: "missing catalog view", message: `表或视图 "ALL_TABLES" 不存在`, want: true},
		{name: "catalog name in syntax error", message: "syntax error near ALL_TABLES", want: false},
		{name: "catalog name in network error", message: "network timeout while querying SYS_TABLES", want: false},
		{name: "catalog name after missing endpoint", message: "network endpoint not found while querying SYS_TABLES", want: false},
		{name: "unrelated network error", message: "network timeout", want: false},
	}
	if !isXuguConnectionClosedError(io.EOF) {
		t.Fatal("expected EOF to be treated as a closed Xugu connection")
	}
	if !isXuguMetadataUnavailableError(errors.New("接收数据库连接失败: EOF")) {
		t.Fatal("expected Xugu connection EOF to be treated as unavailable metadata")
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := isXuguMetadataAccessError(errors.New(test.message)); got != test.want {
				t.Fatalf("isXuguMetadataAccessError(%q) = %t, want %t", test.message, got, test.want)
			}
		})
	}
}

func TestXuguListTablesQueryAppliesMetadataConstraints(t *testing.T) {
	query := xuguListTablesQuery("APP", metadataListConstraints{
		Filter:      "ord_",
		ObjectTypes: []string{"view", "table", "VIEW"},
		Limit:       25,
		Offset:      50,
	})

	for _, want := range []string{
		"UPPER(TABLE_NAME) LIKE ? ESCAPE '\\'",
		"TABLE_TYPE IN (?,?)",
		"ORDER BY TABLE_TYPE, TABLE_NAME",
		"ROWNUM <= ?",
		"DBX_RN > ?",
	} {
		if !strings.Contains(query.SQL, want) {
			t.Fatalf("expected SQL to contain %q:\n%s", want, query.SQL)
		}
	}

	wantArgs := []any{"APP", "APP", `%O%R%D%\_%`, "TABLE", "VIEW", 75, 50}
	assertArgs(t, query.Args, wantArgs)
}

func TestXuguListObjectsQueryRejectsUnsupportedObjectTypes(t *testing.T) {
	query := xuguListObjectsQuery("APP", metadataListConstraints{
		ObjectTypes: []string{"INDEX"},
		Limit:       10,
	})

	if !strings.Contains(query.SQL, "1 = 0") {
		t.Fatalf("unsupported object type should produce empty-result predicate:\n%s", query.SQL)
	}

	wantArgs := []any{"APP", "APP", "APP", "APP", "APP", "APP", "APP", "APP", "APP", "APP", 10, 0}
	assertArgs(t, query.Args, wantArgs)
}

func TestXuguListObjectsQueryIncludesProgrammableObjects(t *testing.T) {
	query := xuguListObjectsQuery("APP", metadataListConstraints{
		ObjectTypes: []string{"procedure", "function", "package", "package-body", "trigger", "sequence", "synonym", "type", "type-body"},
	})

	for _, want := range []string{"ALL_PROCEDURES", "p.VALID", "ALL_PACKAGES", "p.BODY IS NOT NULL", "ALL_TRIGGERS", "ALL_SEQUENCES", "ALL_SYNONYMS", "y.IS_PUBLIC = FALSE", "ALL_TYPES", "u.UDT_TYPE = 1001", "XUGU_TYPE_MEMBERS_EXPANDABLE", "u.BODY IS NOT NULL", "OBJECT_NAME, OBJECT_TYPE, COMMENTS, VALID", "OBJECT_TYPE IN (?,?,?,?,?,?,?,?,?)"} {
		if !strings.Contains(query.SQL, want) {
			t.Fatalf("expected SQL to contain %q:\n%s", want, query.SQL)
		}
	}

	wantArgs := []any{"APP", "APP", "APP", "APP", "APP", "APP", "APP", "APP", "FUNCTION", "PACKAGE", "PACKAGE_BODY", "PROCEDURE", "SEQUENCE", "SYNONYM", "TRIGGER", "TYPE", "TYPE_BODY"}
	assertArgs(t, query.Args, wantArgs)
}

func TestXuguListObjectsQueryPreservesViewValidity(t *testing.T) {
	query := xuguListObjectsQuery("APP", metadataListConstraints{ObjectTypes: []string{"VIEW"}})
	upper := strings.ToUpper(query.SQL)
	if !strings.Contains(upper, "FROM ALL_VIEWS V") {
		t.Fatalf("view lookup should query ALL_VIEWS: %s", query.SQL)
	}
	if !strings.Contains(upper, "V.VALID") {
		t.Fatalf("view lookup must preserve the catalog validity flag: %s", query.SQL)
	}
	if strings.Contains(upper, "NULL AS VALID") {
		t.Fatalf("view lookup must not discard the catalog validity flag: %s", query.SQL)
	}
}

func TestXuguListObjectsQueryKeepsPublicSynonymsOutOfSchemaGroups(t *testing.T) {
	query := xuguListObjectsQuery("SYSDBA", metadataListConstraints{ObjectTypes: []string{"SYNONYM"}})
	for _, want := range []string{"FROM ALL_SYNONYMS y", "y.IS_PUBLIC = FALSE", "OBJECT_TYPE IN (?)"} {
		if !strings.Contains(query.SQL, want) {
			t.Fatalf("expected SQL to contain %q:\n%s", want, query.SQL)
		}
	}
	assertArgs(t, query.Args, []any{"SYSDBA", "SYNONYM"})
}

func TestAvailableXuguObjectTypesRespectsConstraints(t *testing.T) {
	tests := []struct {
		name      string
		requested []string
		want      []string
	}{
		{
			name: "unconstrained includes synonyms",
			want: []string{"TABLE", "VIEW", "PROCEDURE", "FUNCTION", "PACKAGE", "PACKAGE_BODY", "TRIGGER", "SEQUENCE", "SYNONYM", "TYPE", "TYPE_BODY"},
		},
		{
			name:      "requested families only",
			requested: []string{"synonym", "function"},
			want:      []string{"FUNCTION", "SYNONYM"},
		},
		{
			name:      "aliases are normalized",
			requested: []string{"base table"},
			want:      []string{"TABLE"},
		},
		{
			name:      "unsupported types stay empty",
			requested: []string{"MATERIALIZED_VIEW"},
			want:      []string{},
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := availableXuguObjectTypes(test.requested); !reflect.DeepEqual(got, test.want) {
				t.Fatalf("availableXuguObjectTypes(%v) = %v, want %v", test.requested, got, test.want)
			}
		})
	}
}

func TestXuguListObjectsQueryExposesPublicSynonymsOnlyInReservedScope(t *testing.T) {
	query := xuguListObjectsQuery(xuguPublicSynonymScope, metadataListConstraints{ObjectTypes: []string{"SYNONYM"}})
	upper := strings.ToUpper(query.SQL)
	for _, want := range []string{"FROM ALL_SYNONYMS Y", "Y.IS_PUBLIC = TRUE", "OBJECT_TYPE IN (?)"} {
		if !strings.Contains(upper, want) {
			t.Fatalf("public synonym query is missing %q:\n%s", want, query.SQL)
		}
	}
	synonymStart := strings.Index(upper, "SELECT Y.SYNO_NAME")
	synonymEnd := strings.Index(upper[synonymStart:], "UNION ALL")
	if synonymStart < 0 {
		t.Fatalf("public synonym branch could not be isolated:\n%s", query.SQL)
	}
	if synonymEnd < 0 {
		synonymEnd = len(upper) - synonymStart
	}
	synonymBranch := upper[synonymStart : synonymStart+synonymEnd]
	if strings.Contains(synonymBranch, "JOIN ALL_SCHEMAS") || strings.Contains(synonymBranch, "UPPER(S.SCHEMA_NAME)") {
		t.Fatalf("public synonym query must not require an owning schema:\n%s", query.SQL)
	}
	assertArgs(t, query.Args, []any{"SYNONYM"})

	private := xuguListObjectsQuery("SYSDBA", metadataListConstraints{ObjectTypes: []string{"SYNONYM"}})
	privateUpper := strings.ToUpper(private.SQL)
	if !strings.Contains(privateUpper, "Y.IS_PUBLIC = FALSE") || !strings.Contains(privateUpper, "JOIN ALL_SCHEMAS") {
		t.Fatalf("private synonym query must remain schema-scoped:\n%s", private.SQL)
	}
}

func TestXuguListObjectsQueryKeepsRealGuestSchemaPrivate(t *testing.T) {
	query := xuguListObjectsQuery("GUEST", metadataListConstraints{ObjectTypes: []string{"SYNONYM"}})
	upper := strings.ToUpper(query.SQL)
	if !strings.Contains(upper, "Y.IS_PUBLIC = FALSE") || !strings.Contains(upper, "JOIN ALL_SCHEMAS") {
		t.Fatalf("real GUEST schema must use the private synonym query: %s", query.SQL)
	}
	if strings.Contains(upper, "Y.IS_PUBLIC = TRUE") {
		t.Fatalf("real GUEST schema must not use the public synonym scope: %s", query.SQL)
	}
}

func TestXuguListObjectsQueryExcludesSystemSequences(t *testing.T) {
	query := xuguListObjectsQuery("APP", metadataListConstraints{
		ObjectTypes: []string{"sequence"},
	})

	if !strings.Contains(query.SQL, "q.IS_SYS = FALSE") {
		t.Fatalf("sequence lookup must exclude system-managed identity sequences:\n%s", query.SQL)
	}
}

func TestGetSequenceSourceReconstructsExecutableDDL(t *testing.T) {
	db, err := sql.Open("xugu-test-sequence-source", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	s := newServer()
	s.db = db
	source, err := s.getObjectSource("AppSchema", "seqOrderNo", "SEQUENCE")
	if err != nil {
		t.Fatalf("get sequence source: %v", err)
	}
	if source["editable"] != false {
		t.Fatalf("sequence source must remain read-only: %#v", source)
	}
	if source["schema"] != "AppSchema" || source["name"] != "seqOrderNo" {
		t.Fatalf("sequence source must preserve catalog spelling: %#v", source)
	}

	ddl, _ := source["source"].(string)
	for _, want := range []string{
		`CREATE SEQUENCE "AppSchema"."seqOrderNo"`,
		"INCREMENT BY 10",
		"START WITH 500",
		"MINVALUE -100",
		"MAXVALUE 10000",
		"CACHE 20",
		"CYCLE",
		"COMMENT 'order''s next number'",
	} {
		if !strings.Contains(ddl, want) {
			t.Fatalf("sequence DDL is missing %q:\n%s", want, ddl)
		}
	}
	if !strings.HasSuffix(strings.TrimSpace(ddl), ";") {
		t.Fatalf("sequence DDL must end with a statement terminator:\n%s", ddl)
	}
}

func TestRenderXuguSchedulerJobDDLReconstructsEscapedReplayableCall(t *testing.T) {
	ddl := renderXuguSchedulerJobDDL(xuguSchedulerJobMetadata{
		Name:           `DBX_JOB_'A`,
		JobType:        "plsql_block",
		ParameterCount: 2,
		Action:         `BEGIN do_work('x'); END;`,
		BeginTime:      "2026-08-29 10:15:00",
		RepeatInterval: "FREQ=DAILY;INTERVAL=2",
		EndTime:        nil,
		Enabled:        true,
		AutoDrop:       false,
		Comments:       `owner's scheduled task`,
	})

	for _, want := range []string{
		"EXEC DBMS_SCHEDULER.CREATE_JOB(",
		"'DBX_JOB_''A'",
		"'plsql_block'",
		"'BEGIN do_work(''x''); END;'",
		"2",
		"'2026-08-29 10:15:00'",
		"'FREQ=DAILY;INTERVAL=2'",
		"NULL",
		"'default_class'",
		"true",
		"false",
		"'owner''s scheduled task'",
		");",
	} {
		if !strings.Contains(ddl, want) {
			t.Fatalf("scheduler DDL is missing %q:\n%s", want, ddl)
		}
	}
}

func TestXuguSchedulerJobQueriesRemainInCurrentDatabase(t *testing.T) {
	listQuery := xuguSchedulerJobsQuery(metadataListConstraints{ObjectTypes: []string{"JOB"}})
	if !strings.Contains(listQuery.SQL, "DB_ID = CURRENT_DB_ID") || !strings.Contains(listQuery.SQL, "'JOB'") {
		t.Fatalf("job list must remain current-database scoped: %s", listQuery.SQL)
	}

	metadataQuery := xuguSchedulerJobMetadataQuery("DbxJob")
	if !strings.Contains(metadataQuery, "DB_ID = CURRENT_DB_ID") || !strings.Contains(metadataQuery, "JOB_NAME = 'DbxJob'") {
		t.Fatalf("job metadata must remain exact-name and current-database scoped: %s", metadataQuery)
	}
	if !strings.Contains(metadataQuery, "TO_CHAR(BEGIN_T)") || !strings.Contains(metadataQuery, "TO_CHAR(END_T)") {
		t.Fatalf("scheduler timestamps must be read as text to preserve SQL NULL values: %s", metadataQuery)
	}

	exact := xuguCatalogSchedulerJobNameQuery("DbxJob", false)
	folded := xuguCatalogSchedulerJobNameQuery("DbxJob", true)
	if strings.Contains(exact, "UPPER(JOB_NAME)") || !strings.Contains(folded, "UPPER(JOB_NAME)") {
		t.Fatalf("job source lookup must prefer exact case before folded fallback: exact=%s folded=%s", exact, folded)
	}
}

func TestXuguNullableSchedulerLiteralTreatsEmptyCatalogValueAsNull(t *testing.T) {
	if got := xuguNullableSchedulerLiteral(""); got != "NULL" {
		t.Fatalf("empty optional scheduler metadata should render as NULL, got %q", got)
	}
	if got := xuguNullableSchedulerLiteral(" "); got != "NULL" {
		t.Fatalf("whitespace-only optional scheduler metadata should render as NULL, got %q", got)
	}
	if got := xuguNullableSchedulerLiteral("FREQ=DAILY"); got != "'FREQ=DAILY'" {
		t.Fatalf("non-empty scheduler metadata should remain quoted, got %q", got)
	}
}

func TestXuguNullableSchedulerEndTimeTreatsCatalogSentinelsAsNull(t *testing.T) {
	for _, value := range []any{
		"1816-03-30T05:56:08.065277376Z",
		"9999-12-31 23:59:59",
		"9999-12-31T23:59:59Z",
	} {
		if got := xuguNullableSchedulerEndTimeLiteral(value); got != "NULL" {
			t.Fatalf("Xugu no-end sentinel %v should render as NULL, got %q", value, got)
		}
	}
	if got := xuguNullableSchedulerEndTimeLiteral("2029-01-01 01:00:00"); got != "'2029-01-01 01:00:00'" {
		t.Fatalf("real scheduler end time should remain quoted, got %q", got)
	}
}

func TestXuguSchedulerJobCatalogErrorsDegradeWithoutBreakingSchemaDiscovery(t *testing.T) {
	for _, message := range []string{
		"[E5021] 表或视图 ALL_JOBS 不存在",
		"permission denied for ALL_JOBS",
	} {
		if !isXuguMetadataUnavailableError(errors.New(message)) {
			t.Fatalf("scheduler catalog error should be treated as optional metadata: %q", message)
		}
	}
}

func TestGetSynonymSourceReconstructsPrivateQuotedDDL(t *testing.T) {
	db, err := sql.Open("xugu-test-synonym-source", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	s := newServer()
	s.db = db
	source, err := s.getObjectSource("SYSDBA", "dbxSynonymReplayCase", "SYNONYM")
	if err != nil {
		t.Fatalf("get synonym source: %v", err)
	}
	if source["schema"] != "SYSDBA" || source["name"] != "dbxSynonymReplayCase" {
		t.Fatalf("synonym source must preserve catalog spelling: %#v", source)
	}
	if source["editable"] != false {
		t.Fatalf("synonym source must be read-only: %#v", source)
	}

	ddl, _ := source["source"].(string)
	want := "CREATE SYNONYM \"SYSDBA\".\"dbxSynonymReplayCase\"\nFOR \"AppSchema\".\"tbUserProfile\";"
	if ddl != want {
		t.Fatalf("synonym DDL = %q, want %q", ddl, want)
	}
}

func TestGetSynonymSourceReconstructsPublicDDLWithoutSyntheticSchema(t *testing.T) {
	db, err := sql.Open("xugu-test-public-synonym-source", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	s := newServer()
	s.db = db
	source, err := s.getObjectSource(xuguPublicSynonymScope, "DbxPublicMixed", "SYNONYM")
	if err != nil {
		t.Fatalf("get public synonym source: %v", err)
	}
	if source["schema"] != xuguPublicSynonymScope || source["name"] != "DbxPublicMixed" {
		t.Fatalf("public synonym source must preserve synthetic scope and catalog spelling: %#v", source)
	}
	ddl, _ := source["source"].(string)
	want := "CREATE PUBLIC SYNONYM \"DbxPublicMixed\"\nFOR \"SYSDBA\".\"SHOP_USERS\";"
	if ddl != want {
		t.Fatalf("public synonym DDL = %q, want %q", ddl, want)
	}
}

func TestXuguCatalogSynonymQueryUsesReservedPublicScope(t *testing.T) {
	exact := strings.ToUpper(xuguCatalogSynonymQuery(xuguPublicSynonymScope, "DbxPublicMixed", false))
	if !strings.Contains(exact, "Y.IS_PUBLIC = TRUE") || !strings.Contains(exact, "Y.SYNO_NAME = 'DBXPUBLICMIXED'") {
		t.Fatalf("exact public synonym lookup must be global and exact:\n%s", exact)
	}
	if strings.Contains(exact, "S.SCHEMA_NAME =") {
		t.Fatalf("exact public synonym lookup must not require an owning schema:\n%s", exact)
	}

	folded := strings.ToUpper(xuguCatalogSynonymQuery(xuguPublicSynonymScope, "dbxpublicmixed", true))
	if !strings.Contains(folded, "Y.IS_PUBLIC = TRUE") || !strings.Contains(folded, "UPPER(Y.SYNO_NAME) = 'DBXPUBLICMIXED'") {
		t.Fatalf("case-insensitive public synonym lookup must remain global:\n%s", folded)
	}
	if strings.Contains(folded, "S.SCHEMA_NAME =") {
		t.Fatalf("case-insensitive public synonym lookup must not require an owning schema:\n%s", folded)
	}
}

func TestXuguCatalogSynonymQueryTreatsRealGuestAsPrivate(t *testing.T) {
	query := strings.ToUpper(xuguCatalogSynonymQuery("GUEST", "DbxPrivateMixed", false))
	if !strings.Contains(query, "Y.IS_PUBLIC = FALSE") || !strings.Contains(query, "S.SCHEMA_NAME = 'GUEST'") {
		t.Fatalf("real GUEST schema must use private exact lookup: %s", query)
	}
	if strings.Contains(query, "AND Y.IS_PUBLIC = TRUE") {
		t.Fatalf("real GUEST schema must not use public lookup: %s", query)
	}
}

func TestSelectXuguCatalogSynonymDisambiguatesPrivateAndPublicSameName(t *testing.T) {
	candidates := []xuguCatalogSynonym{
		{Schema: "GUEST", Name: "SharedAlias", TargetSchema: sql.NullString{String: "GUEST", Valid: true}, TargetName: "PRIVATE_TARGET", Public: false},
		{Schema: xuguPublicSynonymScope, Name: "SharedAlias", TargetSchema: sql.NullString{String: "SYSDBA", Valid: true}, TargetName: "PUBLIC_TARGET", Public: true},
	}
	private, err := selectXuguCatalogSynonym("GUEST", "SharedAlias", candidates)
	if err != nil || private.Public || private.TargetName != "PRIVATE_TARGET" {
		t.Fatalf("private same-name synonym resolved incorrectly: %#v, err=%v", private, err)
	}
	public, err := selectXuguCatalogSynonym(xuguPublicSynonymScope, "SharedAlias", candidates)
	if err != nil || !public.Public || public.TargetName != "PUBLIC_TARGET" {
		t.Fatalf("public same-name synonym resolved incorrectly: %#v, err=%v", public, err)
	}
}

func TestRenderXuguSequenceDDLUsesNoCacheAndNoCycle(t *testing.T) {
	ddl := renderXuguSequenceDDL(xuguSequenceMetadata{
		Schema: "APP", Name: "SEQ_DEFAULTS", Current: int64(1), Minimum: int64(1),
		Maximum: int64(9223372036854775807), Step: int64(1), Cache: int64(1), Cycle: false,
	})
	for _, want := range []string{"NOCACHE", "NOCYCLE"} {
		if !strings.Contains(ddl, want) {
			t.Fatalf("sequence DDL is missing %q:\n%s", want, ddl)
		}
	}
	if strings.Contains(ddl, "NO CYCLE") {
		t.Fatalf("sequence DDL must use Xugu's NOCYCLE spelling:\n%s", ddl)
	}
}

func TestXuguObjectSourceQuerySupportsSharedObjectKinds(t *testing.T) {
	for _, objectType := range []string{"TRIGGER", "PACKAGE_BODY", "TYPE", "TYPE_BODY"} {
		query, _, err := objectSourceQuery("APP", "demo", objectType)
		if err != nil {
			t.Fatalf("%s should support object source lookup: %v", objectType, err)
		}
		if strings.TrimSpace(query) == "" {
			t.Fatalf("%s should produce source SQL", objectType)
		}
	}

	packageBodyQuery, _, err := objectSourceQuery("APP", "demo", "PACKAGE_BODY")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(packageBodyQuery, "TO_CHAR(k.BODY)") || strings.Contains(packageBodyQuery, "k.SPEC") {
		t.Fatalf("package body query must request only the body: %s", packageBodyQuery)
	}

	typeSpecQuery, _, err := objectSourceQuery("APP", "demo", "TYPE")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(typeSpecQuery, "ALL_TYPES") || !strings.Contains(typeSpecQuery, "TO_CHAR(u.SPEC)") {
		t.Fatalf("type query must return catalog SPEC content: %s", typeSpecQuery)
	}

	typeBodyQuery, _, err := objectSourceQuery("APP", "demo", "TYPE_BODY")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(typeBodyQuery, "ALL_TYPES") || !strings.Contains(typeBodyQuery, "TO_CHAR(u.BODY)") || !strings.Contains(typeBodyQuery, "u.BODY IS NOT NULL") {
		t.Fatalf("type body query must return catalog BODY content: %s", typeBodyQuery)
	}

	for _, objectType := range []string{"VIEW", "TRIGGER", "PROCEDURE", "FUNCTION", "PACKAGE", "PACKAGE_BODY"} {
		query, _, err := objectSourceQuery("APP", "demo", objectType)
		if err != nil {
			t.Fatalf("%s source query: %v", objectType, err)
		}
		if !strings.Contains(query, "FROM ALL_") || !strings.Contains(query, "JOIN ALL_SCHEMAS") {
			t.Fatalf("%s must use access-scoped ALL_* metadata: %s", objectType, query)
		}
		if strings.Contains(query, "SYS_") {
			t.Fatalf("%s must not require SYS_* metadata access: %s", objectType, query)
		}
	}
}

func TestMetadataListConstraintsFromParams(t *testing.T) {
	params := map[string]json.RawMessage{
		"filter":       json.RawMessage(`"tab"`),
		"limit":        json.RawMessage(`30`),
		"offset":       json.RawMessage(`5`),
		"object_types": json.RawMessage(`["TABLE","VIEW"]`),
	}

	constraints := metadataListConstraintsFromParams(params)
	if constraints.Filter != "tab" || constraints.Limit != 30 || constraints.Offset != 5 {
		t.Fatalf("unexpected constraints: %+v", constraints)
	}
	if len(constraints.ObjectTypes) != 2 || constraints.ObjectTypes[0] != "TABLE" || constraints.ObjectTypes[1] != "VIEW" {
		t.Fatalf("unexpected object types: %+v", constraints.ObjectTypes)
	}
}

func assertArgs(t *testing.T, got []any, want []any) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("args length = %d, want %d: got=%#v want=%#v", len(got), len(want), got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("arg %d = %#v, want %#v; args=%#v", i, got[i], want[i], got)
		}
	}
}

func TestParseForeignKeyColumns(t *testing.T) {
	local, ref := parseForeignKeyColumns(`("C1","C2")("ID1","ID2")`)

	if strings.Join(local, ",") != "C1,C2" || strings.Join(ref, ",") != "ID1,ID2" {
		t.Fatalf("unexpected foreign key columns: local=%v ref=%v", local, ref)
	}
}

func TestParseQuotedIdentifiersHandlesEscapedQuotesAndDelimiters(t *testing.T) {
	definition := `("a""b","comma,name","paren(name)")("id""q","ref,code","ref(paren)")`
	local, ref := parseForeignKeyColumns(definition)
	if got, want := strings.Join(local, "|"), `a"b|comma,name|paren(name)`; got != want {
		t.Fatalf("local columns = %q, want %q", got, want)
	}
	if got, want := strings.Join(ref, "|"), `id"q|ref,code|ref(paren)`; got != want {
		t.Fatalf("referenced columns = %q, want %q", got, want)
	}
	if got, want := strings.Join(parseIndexKeys(`"a""b","comma,name","paren(name)"`), "|"), `a"b|comma,name|paren(name)`; got != want {
		t.Fatalf("index keys = %q, want %q", got, want)
	}
}

func TestRenderXuguTableDDLPreservesProgrammableTableMetadata(t *testing.T) {
	amountDefault := "0"
	description := "child table"
	ddl := renderXuguTableDDL(
		"APP", "CHILD",
		[]columnInfo{
			{Name: "ID", DataType: "INTEGER", IsNullable: false},
			{Name: "PARENT_ID", DataType: "INTEGER", IsNullable: false},
			{Name: "AMOUNT", DataType: "NUMERIC", IsNullable: true, ColumnDefault: &amountDefault},
		},
		xuguTableMetadata{
			PctFree:        15,
			CopyNum:        3,
			PartitionType:  1,
			PartitionKey:   `"ID"`,
			PartitionCount: 2,
			Comment:        description,
		},
		map[string]xuguIdentityInfo{"ID": {Column: "ID", Start: 10, Step: 5}},
		[]xuguConstraintInfo{
			{Name: "PK_CHILD", Type: "P", Definition: `"ID"`, Enabled: true},
			{Name: "CK_CHILD_AMOUNT", Type: "C", Definition: `("AMOUNT") >= (0)`, Enabled: true},
			{
				Name: "FK_CHILD_PARENT", Type: "F", Definition: `("PARENT_ID")("ID")`,
				ReferenceSchema: "APP", ReferenceTable: "PARENT", UpdateAction: "n", DeleteAction: "c", Enabled: true,
			},
		},
		[]xuguPartitionInfo{{Name: "P_10", Value: "10"}, {Name: "P_MAX", Value: "MAXVALUES"}}, nil,
	)

	for _, want := range []string{
		`"ID" INTEGER IDENTITY(10,5) NOT NULL`,
		`CONSTRAINT "PK_CHILD" PRIMARY KEY ("ID")`,
		`CONSTRAINT "CK_CHILD_AMOUNT" CHECK (("AMOUNT") >= (0))`,
		// Foreign keys are emitted after CREATE TABLE (ALTER), not inline.
		`ALTER TABLE "APP"."CHILD" ADD CONSTRAINT "FK_CHILD_PARENT" FOREIGN KEY ("PARENT_ID") REFERENCES "APP"."PARENT" ("ID") ON UPDATE NO ACTION ON DELETE CASCADE NOT DEFERRABLE`,
		"PCTFREE 15 COPY NUMBER 3",
		`PARTITION BY RANGE ("ID") PARTITIONS (`,
		`"P_10" VALUES LESS THAN (10)`,
		`"P_MAX" VALUES LESS THAN (MAXVALUES)`,
		"COMMENT 'child table'",
	} {
		if !strings.Contains(ddl, want) {
			t.Fatalf("generated DDL is missing %q:\n%s", want, ddl)
		}
	}
	// Ensure FK is not declared inside the CREATE TABLE body.
	createBody := ddl
	if idx := strings.Index(ddl, "ALTER TABLE"); idx >= 0 {
		createBody = ddl[:idx]
	}
	if strings.Contains(createBody, "FOREIGN KEY") {
		t.Fatalf("foreign keys must not be inlined in CREATE TABLE:\n%s", ddl)
	}
	if !strings.HasSuffix(strings.TrimSpace(ddl), ";") {
		t.Fatalf("standalone table DDL must end with a statement terminator:\n%s", ddl)
	}
}

func TestRenderXuguTableDDLDefersPrimaryKeyForCopyNumberLobTable(t *testing.T) {
	ddl := renderXuguTableDDL(
		"APP", "LOB_TABLE",
		[]columnInfo{
			{Name: "ID", DataType: "INTEGER", IsNullable: false},
			{Name: "BLOB_C", DataType: "BLOB", IsNullable: true},
			{Name: "CLOB_C", DataType: "CLOB", IsNullable: true},
			{Name: "JSON_C", DataType: "JSON", IsNullable: true},
			{Name: "XML_C", DataType: "XML", IsNullable: true},
		},
		xuguTableMetadata{CopyNum: 3},
		nil,
		[]xuguConstraintInfo{{Name: "PK_LOB_TABLE", Type: "P", Definition: `"ID"`, Enabled: true}},
		nil, nil,
	)

	if strings.Contains(strings.Split(ddl, "ALTER TABLE")[0], `CONSTRAINT "PK_LOB_TABLE" PRIMARY KEY`) {
		t.Fatalf("primary key must not be inline for a LOB table with explicit COPY NUMBER:\n%s", ddl)
	}
	if !strings.Contains(ddl, "COPY NUMBER 3;\n\nALTER TABLE \"APP\".\"LOB_TABLE\" ADD CONSTRAINT \"PK_LOB_TABLE\" PRIMARY KEY (\"ID\")") {
		t.Fatalf("the original named primary key must follow CREATE TABLE:\n%s", ddl)
	}
	if !strings.HasSuffix(strings.TrimSpace(ddl), ";") {
		t.Fatalf("standalone table DDL must end with a statement terminator:\n%s", ddl)
	}
}

func TestRenderXuguTableDDLLeavesOtherPrimaryKeysInline(t *testing.T) {
	for _, test := range []struct {
		name     string
		metadata xuguTableMetadata
		columns  []columnInfo
	}{
		{
			name:     "copy number without a large-object column",
			metadata: xuguTableMetadata{CopyNum: 3},
			columns:  []columnInfo{{Name: "ID", DataType: "INTEGER"}},
		},
		{
			name:     "large-object column without explicit copy number",
			metadata: xuguTableMetadata{},
			columns:  []columnInfo{{Name: "ID", DataType: "INTEGER"}, {Name: "BODY", DataType: "CLOB"}},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			ddl := renderXuguTableDDL(
				"APP", "T", test.columns, test.metadata, nil,
				[]xuguConstraintInfo{{Name: "PK_T", Type: "P", Definition: `"ID"`, Enabled: true}}, nil, nil,
			)
			if !strings.Contains(ddl, `CONSTRAINT "PK_T" PRIMARY KEY ("ID")`) {
				t.Fatalf("primary key must remain inline outside the verified Xugu case:\n%s", ddl)
			}
			if strings.Contains(ddl, `ALTER TABLE "APP"."T" ADD CONSTRAINT "PK_T" PRIMARY KEY`) {
				t.Fatalf("primary key must not be deferred outside the verified Xugu case:\n%s", ddl)
			}
		})
	}
}

func TestRenderXuguTableDDLSkipsImplicitIdentityUniqueConstraint(t *testing.T) {
	ddl := renderXuguTableDDL(
		"AppSchema", "tbIdentityAndDefaults",
		[]columnInfo{
			{Name: "identityStandard", DataType: "INTEGER", IsNullable: false},
			{Name: "identityCustom", DataType: "INTEGER", IsNullable: false},
			{Name: "other", DataType: "VARCHAR", IsNullable: false},
		},
		xuguTableMetadata{},
		map[string]xuguIdentityInfo{
			"identityStandard": {Column: "identityStandard", Start: 1, Step: 1, SystemGenerated: true},
			"identityCustom":   {Column: "identityCustom", Start: 100, Step: 10, SystemGenerated: true},
		},
		[]xuguConstraintInfo{
			{Name: "PK_S1", Type: "P", Definition: `"identityStandard"`},
			{Name: "UK_S1", Type: "U", Definition: `"identityCustom"`, SystemGenerated: true},
			{Name: "UK_OTHER", Type: "U", Definition: `"other"`},
		},
		nil, nil,
	)
	if strings.Contains(ddl, `CONSTRAINT "UK_S1" UNIQUE ("identityCustom")`) {
		t.Fatalf("implicit IDENTITY unique constraint must not be exported:\n%s", ddl)
	}
	if !strings.Contains(ddl, `CONSTRAINT "UK_OTHER" UNIQUE ("other")`) {
		t.Fatalf("ordinary unique constraint must be preserved:\n%s", ddl)
	}
}

func TestIdentityUniqueConstraintRequiresSystemGeneratedIdentityMetadata(t *testing.T) {
	constraint := xuguConstraintInfo{Name: "UK_ID", Type: "U", Definition: `"id"`}
	if shouldSkipXuguIdentityUniqueConstraint(constraint, map[string]xuguIdentityInfo{
		"id": {Column: "id", SystemGenerated: true},
	}) {
		t.Fatal("a user UNIQUE constraint on an IDENTITY column must be preserved")
	}
	constraint.SystemGenerated = true
	if shouldSkipXuguIdentityUniqueConstraint(constraint, map[string]xuguIdentityInfo{
		"id": {Column: "id", SystemGenerated: false},
	}) {
		t.Fatal("a generated UNIQUE constraint on a user sequence must be preserved")
	}
	if !shouldSkipXuguIdentityUniqueConstraint(constraint, map[string]xuguIdentityInfo{
		"id": {Column: "id", SystemGenerated: true},
	}) {
		t.Fatal("the system-generated IDENTITY unique constraint must be suppressed")
	}
}

func TestBuildTableDDLPreservesUserUniqueConstraintOnIdentityColumn(t *testing.T) {
	db, err := sql.Open("xugu-test-table-ddl", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	s := newServer()
	s.db = db
	ddl, err := s.buildTableDDL("APP", "CHILD")
	if err != nil {
		t.Fatalf("build table DDL: %v", err)
	}
	if !strings.Contains(ddl, `CONSTRAINT "UK_CHILD_ID" UNIQUE ("ID")`) {
		t.Fatalf("user UNIQUE constraint on IDENTITY column must be preserved:\n%s", ddl)
	}
	if strings.Contains(ddl, `CONSTRAINT "UK_SYS_ID" UNIQUE ("ID")`) {
		t.Fatalf("system-generated IDENTITY unique constraint must be suppressed:\n%s", ddl)
	}
}

func TestBuildTableDDLReadsForeignKeysFromCatalog(t *testing.T) {
	db, err := sql.Open("xugu-test-table-ddl", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	s := newServer()
	s.db = db
	ddl, err := s.buildTableDDL("APP", "CHILD")
	if err != nil {
		t.Fatalf("build table DDL: %v", err)
	}

	want := `ALTER TABLE "APP"."CHILD" ADD CONSTRAINT "FK_CHILD_PARENT" FOREIGN KEY ("PARENT_ID") REFERENCES "APP"."PARENT" ("ID") ON UPDATE NO ACTION ON DELETE CASCADE NOT DEFERRABLE`
	if !strings.Contains(ddl, want) {
		t.Fatalf("catalog foreign key missing from reconstructed DDL:\n%s", ddl)
	}
	createBody := ddl[:strings.Index(ddl, "ALTER TABLE")]
	if strings.Contains(createBody, "FOREIGN KEY") {
		t.Fatalf("catalog foreign key must be emitted after CREATE TABLE:\n%s", ddl)
	}
	foreignKeys, err := s.listForeignKeys("APP", "CHILD")
	if err != nil || len(foreignKeys) != 1 || foreignKeys[0].Name != "FK_CHILD_PARENT" {
		t.Fatalf("dedicated foreign-key catalog query = %#v, err=%v", foreignKeys, err)
	}
}

func TestDDLMetadataLexerPreservesQuotedConstraintAndIndexColumns(t *testing.T) {
	constraints := []xuguConstraintInfo{
		{Name: `PK"quoted`, Type: "P", Definition: `"id""value"`},
		{Name: `UK,quoted`, Type: "U", Definition: `"comma,name","paren(name)"`},
		{
			Name: `FK"quoted`, Type: "F", Definition: `("child""id","child,name")("parent""id","parent,name")`,
			ReferenceSchema: `App"Schema`, ReferenceTable: `Parent,Table`, UpdateAction: "n", DeleteAction: "c",
		},
	}
	ddl := renderXuguTableDDL("APP", "CHILD", []columnInfo{{Name: `id"value`, DataType: "INTEGER", IsNullable: false}}, xuguTableMetadata{}, nil, constraints, nil, nil)
	for _, want := range []string{
		`CONSTRAINT "PK""quoted" PRIMARY KEY ("id""value")`,
		`CONSTRAINT "UK,quoted" UNIQUE ("comma,name","paren(name)")`,
		`ALTER TABLE "APP"."CHILD" ADD CONSTRAINT "FK""quoted" FOREIGN KEY ("child""id", "child,name") REFERENCES "App""Schema"."Parent,Table" ("parent""id", "parent,name")`,
	} {
		if !strings.Contains(ddl, want) {
			t.Fatalf("DDL missing escaped identifier fragment %q:\n%s", want, ddl)
		}
	}
	if !shouldSkipIndexForTableDDL(indexInfo{Name: "UK_BACKING", Columns: []string{"comma,name", "paren(name)"}, IsUnique: true}, uniqueKeyColumnSets(constraints)) {
		t.Fatal("unique index with quoted comma/parenthesis columns should match its UNIQUE constraint")
	}
}

func TestXuguIndexKeysPreserveOrderingAndExpressions(t *testing.T) {
	keys := parseXuguIndexKeys(`"CODE" DESC, LOWER("CODE"), "ID" ASC, "plain"`)
	if got, want := len(keys), 4; got != want {
		t.Fatalf("index key count = %d, want %d", got, want)
	}
	got := make([]string, 0, len(keys))
	for _, key := range keys {
		got = append(got, renderXuguIndexKey(key))
	}
	if want := `"CODE" DESC, LOWER("CODE"), "ID" ASC, "plain"`; strings.Join(got, ", ") != want {
		t.Fatalf("rendered index keys = %q, want %q", strings.Join(got, ", "), want)
	}

	constraintColumns := uniqueKeyColumnSets([]xuguConstraintInfo{{Name: "UK_CODE", Type: "U", Definition: `"CODE"`}})
	if shouldSkipIndexForTableDDL(indexInfo{IsUnique: true, Columns: []string{"CODE"}, keys: parseXuguIndexKeys(`"CODE" DESC`)}, constraintColumns) {
		t.Fatal("ordered unique index must not be treated as a UNIQUE constraint backing index")
	}
	if shouldSkipIndexForTableDDL(indexInfo{IsUnique: true, Columns: []string{"CODE"}, keys: parseXuguIndexKeys(`LOWER("CODE")`)}, constraintColumns) {
		t.Fatal("expression unique index must not be treated as a UNIQUE constraint backing index")
	}
	if !shouldSkipIndexForTableDDL(indexInfo{IsUnique: true, Columns: []string{"CODE"}, keys: parseXuguIndexKeys(`"CODE"`)}, constraintColumns) {
		t.Fatal("plain unique index matching a UNIQUE constraint must still be skipped")
	}
}

func TestRenderXuguTableDDLTemporaryTableCommitMode(t *testing.T) {
	ddl := renderXuguTableDDL("APP", "TMP", []columnInfo{{Name: "ID", DataType: "INTEGER", IsNullable: true}},
		xuguTableMetadata{TempType: 1, OnCommitDelete: true}, nil, nil, nil, nil)
	if !strings.HasPrefix(ddl, `CREATE TEMP TABLE "APP"."TMP"`) || !strings.Contains(ddl, "ON COMMIT DELETE ROWS") {
		t.Fatalf("unexpected temporary table DDL: %s", ddl)
	}
	globalDDL := renderXuguTableDDL("APP", "GTMP", []columnInfo{{Name: "ID", DataType: "INTEGER", IsNullable: true}},
		xuguTableMetadata{TempType: 2, OnCommitDelete: false}, nil, nil, nil, nil)
	if !strings.HasPrefix(globalDDL, `CREATE GLOBAL TEMP TABLE "APP"."GTMP"`) || !strings.Contains(globalDDL, "ON COMMIT PRESERVE ROWS") {
		t.Fatalf("unexpected global temporary table DDL: %s", globalDDL)
	}
}

func TestRenderXuguTableDDLSubpartitionDefinitions(t *testing.T) {
	ddl := renderXuguTableDDL("APP", "SUBPART", []columnInfo{{Name: "ID", DataType: "INTEGER", IsNullable: true}},
		xuguTableMetadata{PartitionType: 2, PartitionKey: `"REGION"`, SubpartitionType: 1, SubpartitionKey: `"ID"`}, nil, nil,
		[]xuguPartitionInfo{{Name: "P_EAST", Value: "'east'"}},
		[]xuguPartitionInfo{{Name: "SP_10", Value: "10"}, {Name: "SP_MAX", Value: "MAXVALUES"}})
	for _, want := range []string{
		`PARTITION BY LIST ("REGION")`,
		`"P_EAST" VALUES ('east')`,
		`SUBPARTITION BY RANGE ("ID") SUBPARTITIONS (`,
		`"SP_10" VALUES LESS THAN (10)`,
		`"SP_MAX" VALUES LESS THAN (MAXVALUES)`,
	} {
		if !strings.Contains(ddl, want) {
			t.Fatalf("generated DDL is missing %q:\n%s", want, ddl)
		}
	}
}

func TestRenderXuguTableDDLPreservesHashPartitionCount(t *testing.T) {
	ddl := renderXuguTableDDL("APP", "HASH_PART", []columnInfo{{Name: "ID", DataType: "INTEGER", IsNullable: true}},
		xuguTableMetadata{PartitionType: 3, PartitionKey: `"ID"`, PartitionCount: 4}, nil, nil,
		[]xuguPartitionInfo{{Name: "SYS_P1", Value: "1"}, {Name: "SYS_P2", Value: "2"}}, nil)
	if !strings.Contains(ddl, `PARTITION BY HASH ("ID") PARTITIONS 4`) {
		t.Fatalf("hash partition count was not preserved: %s", ddl)
	}
	if strings.Contains(ddl, "VALUES") {
		t.Fatalf("hash partition DDL must not render RANGE/LIST values: %s", ddl)
	}
}

func TestRenderXuguTableDDLPreservesMatchAndDefaultOnNull(t *testing.T) {
	insertOnlyDefault := "'insert'"
	insertUpdateDefault := "'update'"
	ddl := renderXuguTableDDL("APP", "CHILD",
		[]columnInfo{
			{Name: "A", DataType: "INTEGER", IsNullable: false},
			{Name: "B", DataType: "INTEGER", IsNullable: false},
			{Name: "INSERT_ONLY", DataType: "VARCHAR", IsNullable: false, ColumnDefault: &insertOnlyDefault, DefaultOnNull: 1},
			{Name: "INSERT_UPDATE", DataType: "VARCHAR", IsNullable: false, ColumnDefault: &insertUpdateDefault, DefaultOnNull: 2},
		},
		xuguTableMetadata{}, nil,
		[]xuguConstraintInfo{{
			Name: "FK_CHILD_PARENT", Type: "F", Definition: `("A","B")("A","B")`,
			ReferenceSchema: "APP", ReferenceTable: "PARENT", MatchType: "A", Enabled: true,
		}}, nil, nil)
	for _, want := range []string{
		`DEFAULT ON NULL FOR INSERT ONLY 'insert'`,
		`DEFAULT ON NULL FOR INSERT AND UPDATE 'update'`,
		`ALTER TABLE "APP"."CHILD" ADD CONSTRAINT "FK_CHILD_PARENT" FOREIGN KEY ("A", "B") REFERENCES "APP"."PARENT" ("A", "B") MATCH FULL`,
	} {
		if !strings.Contains(ddl, want) {
			t.Fatalf("generated DDL is missing %q:\n%s", want, ddl)
		}
	}
	if got := xuguMatchClause("U"); got != "" {
		t.Fatalf("MATCH_TYPE U = %q, want omitted default MATCH SIMPLE", got)
	}
}

func TestDecodeXuguScale(t *testing.T) {
	numericScale := 32*65536 + 6
	precision, scale, length := decodeXuguScale("NUMERIC", &numericScale)
	if precision == nil || *precision != 32 || scale == nil || *scale != 6 || length != nil {
		t.Fatalf("unexpected numeric scale decode: precision=%v scale=%v length=%v", precision, scale, length)
	}

	charScale := 128
	precision, scale, length = decodeXuguScale("VARCHAR", &charScale)
	if precision != nil || scale != nil || length == nil || *length != 128 {
		t.Fatalf("unexpected char scale decode: precision=%v scale=%v length=%v", precision, scale, length)
	}

	for _, test := range []struct {
		dataType string
		value    int
	}{
		{dataType: "BIT", value: 8},
		{dataType: "VARBIT", value: 64},
		{dataType: "TIME", value: 3},
		{dataType: "TIME WITH TIME ZONE", value: 3},
		{dataType: "TIMESTAMP", value: 6},
		{dataType: "TIMESTAMP WITH TIME ZONE", value: 6},
	} {
		precision, scale, length = decodeXuguScale(test.dataType, &test.value)
		if precision == nil || *precision != test.value || scale != nil || length != nil {
			t.Fatalf("unexpected %s scale decode: precision=%v scale=%v length=%v", test.dataType, precision, scale, length)
		}
	}

}

func TestColumnTypeDDLPreservesXuguSingleParameters(t *testing.T) {
	for _, test := range []struct {
		dataType  string
		precision int
		want      string
	}{
		{dataType: "BIT", precision: 8, want: "BIT(8)"},
		{dataType: "VARBIT", precision: 64, want: "VARBIT(64)"},
		{dataType: "TIME", precision: 3, want: "TIME(3)"},
		{dataType: "TIME WITH TIME ZONE", precision: 3, want: "TIME(3) WITH TIME ZONE"},
		{dataType: "TIMESTAMP", precision: 6, want: "TIMESTAMP(6)"},
		{dataType: "TIMESTAMP WITH TIME ZONE", precision: 6, want: "TIMESTAMP(6) WITH TIME ZONE"},
	} {
		column := columnInfo{DataType: test.dataType, NumericPrecision: &test.precision}
		if got := columnTypeDDL(column); got != test.want {
			t.Fatalf("columnTypeDDL(%s, %d) = %q, want %q", test.dataType, test.precision, got, test.want)
		}
	}
}

func TestNormalizeXuguColumnTypeUsesVaryingFlag(t *testing.T) {
	tests := []struct {
		name     string
		dataType string
		varying  any
		want     string
	}{
		{name: "varying char", dataType: "CHAR", varying: true, want: "VARCHAR"},
		{name: "fixed char", dataType: "CHAR", varying: false, want: "CHAR"},
		{name: "varying binary", dataType: "BINARY", varying: true, want: "VARBINARY"},
		{name: "fixed binary", dataType: "BINARY", varying: false, want: "BINARY"},
		{name: "other varying type", dataType: "NUMERIC", varying: true, want: "NUMERIC"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := normalizeXuguColumnType(tt.dataType, tt.varying); got != tt.want {
				t.Fatalf("normalizeXuguColumnType(%q, %v) = %q, want %q", tt.dataType, tt.varying, got, tt.want)
			}
		})
	}
}

func TestAppendDDLStatement(t *testing.T) {
	got := appendDDLStatement("CREATE TABLE \"T\" (\"ID\" INT)\n", "CREATE INDEX \"IDX\" ON \"T\"(\"ID\");")
	want := "CREATE TABLE \"T\" (\"ID\" INT);\n\nCREATE INDEX \"IDX\" ON \"T\"(\"ID\");"

	if got != want {
		t.Fatalf("unexpected DDL append:\ngot:  %q\nwant: %q", got, want)
	}
}

func TestRenderXuguTableDDLTerminatesStandaloneScript(t *testing.T) {
	ddl := renderXuguTableDDL("AppSchema", "tbNoIndex", []columnInfo{{Name: "id", DataType: "INTEGER", IsNullable: false}}, xuguTableMetadata{}, nil, nil, nil, nil)
	if got, want := ddl, "CREATE TABLE \"AppSchema\".\"tbNoIndex\" (\n  \"id\" INTEGER NOT NULL\n);"; got != want {
		t.Fatalf("standalone DDL = %q, want %q", got, want)
	}
}

func TestShouldSkipIndexForTableDDL(t *testing.T) {
	uniqueCols := uniqueKeyColumnSets([]xuguConstraintInfo{
		{Name: "PK_T", Type: "P", Definition: `"ID"`},
		{Name: "UK_T_CODE", Type: "U", Definition: `"CODE"`},
	})
	tests := []struct {
		name  string
		index indexInfo
		skip  bool
	}{
		{name: "primary index", index: indexInfo{Name: "PK_IDX", Columns: []string{"ID"}, IsPrimary: true, IsUnique: true}, skip: true},
		{name: "unique constraint backing index", index: indexInfo{Name: "UK_IDX", Columns: []string{"CODE"}, IsUnique: true}, skip: true},
		{name: "quoted case-distinct unique index", index: indexInfo{Name: "UK_IDX_CASE", Columns: []string{"Code"}, IsUnique: true}, skip: false},
		{name: "non-unique secondary index", index: indexInfo{Name: "IX_NAME", Columns: []string{"NAME"}, IsUnique: false}, skip: false},
		{name: "unique index on other columns", index: indexInfo{Name: "UX_OTHER", Columns: []string{"OTHER"}, IsUnique: true}, skip: false},
		{name: "empty columns", index: indexInfo{Name: "BAD", Columns: nil, IsUnique: true}, skip: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := shouldSkipIndexForTableDDL(tt.index, uniqueCols); got != tt.skip {
				t.Fatalf("shouldSkipIndexForTableDDL(%+v) = %v, want %v", tt.index, got, tt.skip)
			}
		})
	}
}

func TestNormalizeXuguDefaultExpr(t *testing.T) {
	tests := []struct {
		in, dataType, want string
	}{
		{in: `"SYSDATE"`, dataType: "DATETIME", want: "SYSDATE"},
		{in: `"sysdate"`, dataType: "DATETIME", want: "SYSDATE"},
		{in: "SYSDATE", dataType: "DATETIME", want: "SYSDATE"},
		{in: "(GETDATE())", dataType: "DATETIME", want: "SYSDATE"},
		{in: "uuid()", dataType: "CHAR", want: "SYS_GUID()"},
		{in: "'UUID()'", dataType: "VARCHAR", want: "'UUID()'"},
		{in: "CASE WHEN flag = 1 THEN 'UUID()' ELSE 'x' END", dataType: "VARCHAR", want: "CASE WHEN flag = 1 THEN 'UUID()' ELSE 'x' END"},
		{in: "0000-00-00 00:00:00", dataType: "DATETIME", want: "0000-00-00 00:00:00"},
		{in: "0000-00-00", dataType: "DATE", want: "0000-00-00"},
		{in: "'plain'", dataType: "VARCHAR", want: "'plain'"},
		{in: "0", dataType: "INTEGER", want: "0"},
		{in: "''", dataType: "INTEGER", want: "''"},
		{in: "''", dataType: "VARCHAR", want: "''"},
		{in: "- (1)", dataType: "INTEGER", want: "-1"},
	}
	for _, tt := range tests {
		if got := normalizeXuguDefaultExpr(tt.in, tt.dataType); got != tt.want {
			t.Fatalf("normalizeXuguDefaultExpr(%q, %q) = %q, want %q", tt.in, tt.dataType, got, tt.want)
		}
	}
}

func TestRenderXuguTableDDLNormalizesQuotedSysdateDefault(t *testing.T) {
	def := `"SYSDATE"`
	ddl := renderXuguTableDDL("APP", "T",
		[]columnInfo{{Name: "TS", DataType: "DATETIME", IsNullable: false, ColumnDefault: &def}},
		xuguTableMetadata{}, nil, nil, nil, nil)
	if !strings.Contains(ddl, `DEFAULT SYSDATE`) {
		t.Fatalf("expected unquoted SYSDATE default, got:\n%s", ddl)
	}
	if strings.Contains(ddl, `DEFAULT "SYSDATE"`) {
		t.Fatalf("quoted SYSDATE default should be normalized:\n%s", ddl)
	}
}

func TestQuoteStringLiteralEscapesSingleQuotes(t *testing.T) {
	if got := quoteStringLiteral("owner's note"); got != "'owner''s note'" {
		t.Fatalf("unexpected quoted string: %s", got)
	}
}

func TestQuoteIdentifierPreservesCase(t *testing.T) {
	tests := []struct {
		in, want string
	}{
		{in: "tibms_sx_agent", want: `"tibms_sx_agent"`},
		{in: "tb_FileTrans", want: `"tb_FileTrans"`},
		{in: "hgListId", want: `"hgListId"`},
		{in: `weird"name`, want: `"weird""name"`},
	}
	for _, tt := range tests {
		if got := quoteIdentifier(tt.in); got != tt.want {
			t.Fatalf("quoteIdentifier(%q) = %s, want %s", tt.in, got, tt.want)
		}
	}
}

func TestSelectXuguCatalogTableNamePrefersExactCaseAndRejectsAmbiguity(t *testing.T) {
	candidates := []xuguCatalogTableName{
		{Schema: "SYSDBA", Table: "DBX_CASE_TABLE"},
		{Schema: "SYSDBA", Table: "dbx_case_table"},
	}

	schema, table, err := selectXuguCatalogTableName("SYSDBA", "dbx_case_table", candidates)
	if err != nil || schema != "SYSDBA" || table != "dbx_case_table" {
		t.Fatalf("exact-case selection = (%q, %q, %v), want lower-case catalog table", schema, table, err)
	}

	if _, _, err := selectXuguCatalogTableName("SYSDBA", "Dbx_Case_Table", candidates); err == nil || !strings.Contains(err.Error(), "ambiguous") {
		t.Fatalf("mixed-case ambiguous selection error = %v, want ambiguity error", err)
	}

	schema, table, err = selectXuguCatalogTableName("sysdba", "dbx_plain_table", []xuguCatalogTableName{{Schema: "SYSDBA", Table: "DBX_PLAIN_TABLE"}})
	if err != nil || schema != "SYSDBA" || table != "DBX_PLAIN_TABLE" {
		t.Fatalf("single-candidate fallback = (%q, %q, %v), want catalog spelling", schema, table, err)
	}
}

func TestSelectXuguCatalogSequenceNamePrefersExactCaseAndRejectsAmbiguity(t *testing.T) {
	candidates := []xuguCatalogSequenceName{
		{Schema: "AppSchema", Name: "seqOrderNo"},
		{Schema: "AppSchema", Name: "SEQORDERNO"},
	}

	schema, name, err := selectXuguCatalogSequenceName("AppSchema", "seqOrderNo", candidates)
	if err != nil || schema != "AppSchema" || name != "seqOrderNo" {
		t.Fatalf("exact-case selection = (%q, %q, %v), want quoted catalog sequence", schema, name, err)
	}

	if _, _, err := selectXuguCatalogSequenceName("AppSchema", "SeqOrderNo", candidates); err == nil || !strings.Contains(err.Error(), "ambiguous") {
		t.Fatalf("mixed-case ambiguous selection error = %v, want ambiguity error", err)
	}

	schema, name, err = selectXuguCatalogSequenceName("appschema", "seq_plain", []xuguCatalogSequenceName{{Schema: "APPSCHEMA", Name: "SEQ_PLAIN"}})
	if err != nil || schema != "APPSCHEMA" || name != "SEQ_PLAIN" {
		t.Fatalf("single-candidate fallback = (%q, %q, %v), want catalog spelling", schema, name, err)
	}
}

func TestSelectXuguCatalogSynonymPrefersExactCaseAndRejectsAmbiguity(t *testing.T) {
	candidates := []xuguCatalogSynonym{
		{Schema: "SYSDBA", Name: "dbxSynonym", TargetName: "TB_A"},
		{Schema: "SYSDBA", Name: "DBXSYNONYM", TargetName: "TB_B"},
	}

	synonym, err := selectXuguCatalogSynonym("SYSDBA", "dbxSynonym", candidates)
	if err != nil || synonym.Name != "dbxSynonym" || synonym.TargetName != "TB_A" {
		t.Fatalf("exact-case selection = (%#v, %v), want quoted catalog synonym", synonym, err)
	}

	if _, err := selectXuguCatalogSynonym("SYSDBA", "DbxSynonym", candidates); err == nil || !strings.Contains(err.Error(), "ambiguous") {
		t.Fatalf("mixed-case ambiguous selection error = %v, want ambiguity error", err)
	}
}

func TestCatalogTableLookupQueriesAvoidCaseFoldingBoundParameters(t *testing.T) {
	exact := xuguCatalogTableNameQuery("S'CHEMA", "MiX'ed", false)
	if strings.Contains(strings.ToUpper(exact), "UPPER(") {
		t.Fatalf("exact catalog lookup must not case-fold identifiers:\n%s", exact)
	}
	if !strings.Contains(exact, "s.SCHEMA_NAME = 'S''CHEMA'") || !strings.Contains(exact, "t.TABLE_NAME = 'MiX''ed'") {
		t.Fatalf("exact catalog lookup must escape and preserve identifier spelling:\n%s", exact)
	}

	folded := xuguCatalogTableNameQuery("S'CHEMA", "MiX'ed", true)
	if strings.Contains(folded, "UPPER(?)") {
		t.Fatalf("case-insensitive lookup must not call UPPER(?) on bound parameters:\n%s", folded)
	}
	for _, fragment := range []string{"UPPER(s.SCHEMA_NAME) = 'S''CHEMA'", "UPPER(t.TABLE_NAME) = 'MIX''ED'"} {
		if !strings.Contains(folded, fragment) {
			t.Fatalf("case-insensitive lookup missing %q:\n%s", fragment, folded)
		}
	}
}

func TestCatalogSequenceLookupQueriesPreferExactIdentifiers(t *testing.T) {
	exact := xuguCatalogSequenceNameQuery("App'Schema", "seq'MixedCase", false)
	if strings.Contains(strings.ToUpper(exact), "UPPER(") {
		t.Fatalf("exact sequence lookup must not case-fold identifiers:\n%s", exact)
	}
	for _, fragment := range []string{"q.IS_SYS = FALSE", "s.SCHEMA_NAME = 'App''Schema'", "q.SEQ_NAME = 'seq''MixedCase'"} {
		if !strings.Contains(exact, fragment) {
			t.Fatalf("exact sequence lookup missing %q:\n%s", fragment, exact)
		}
	}

	folded := xuguCatalogSequenceNameQuery("App'Schema", "seq'MixedCase", true)
	if strings.Contains(folded, "UPPER(?)") {
		t.Fatalf("case-insensitive sequence lookup must not call UPPER(?) on bound parameters:\n%s", folded)
	}
	for _, fragment := range []string{"q.IS_SYS = FALSE", "UPPER(s.SCHEMA_NAME) = 'APP''SCHEMA'", "UPPER(q.SEQ_NAME) = 'SEQ''MIXEDCASE'"} {
		if !strings.Contains(folded, fragment) {
			t.Fatalf("case-insensitive sequence lookup missing %q:\n%s", fragment, folded)
		}
	}
}

func TestCatalogSynonymLookupQueriesPreferExactPrivateIdentifiers(t *testing.T) {
	exact := xuguCatalogSynonymQuery("App'Schema", "syn'MixedCase", false)
	if strings.Contains(strings.ToUpper(exact), "UPPER(") {
		t.Fatalf("exact synonym lookup must not case-fold identifiers:\n%s", exact)
	}
	for _, fragment := range []string{"y.IS_PUBLIC = FALSE", "s.SCHEMA_NAME = 'App''Schema'", "y.SYNO_NAME = 'syn''MixedCase'"} {
		if !strings.Contains(exact, fragment) {
			t.Fatalf("exact synonym lookup missing %q:\n%s", fragment, exact)
		}
	}

	folded := xuguCatalogSynonymQuery("App'Schema", "syn'MixedCase", true)
	for _, fragment := range []string{"y.IS_PUBLIC = FALSE", "UPPER(s.SCHEMA_NAME) = 'APP''SCHEMA'", "UPPER(y.SYNO_NAME) = 'SYN''MIXEDCASE'"} {
		if !strings.Contains(folded, fragment) {
			t.Fatalf("case-insensitive synonym lookup missing %q:\n%s", fragment, folded)
		}
	}
}

func TestTableDDLCatalogQueriesUseExactIdentifiers(t *testing.T) {
	queries := map[string]string{
		"primary key":    xuguPrimaryKeyColumnsSQL,
		"columns":        xuguListColumnsSQL,
		"legacy columns": xuguLegacyListColumnsSQL,
		"indexes":        xuguListIndexesSQL,
		"table metadata": xuguTableMetadataSQL,
		"identities":     xuguTableIdentitySQL,
		"constraints":    xuguTableConstraintsSQL,
		"foreign keys":   xuguTableForeignKeysSQL,
		"partitions":     xuguTablePartitionsSQL,
		"subpartitions":  xuguTableSubpartitionsSQL,
	}
	for name, query := range queries {
		t.Run(name, func(t *testing.T) {
			upper := strings.ToUpper(query)
			if strings.Contains(upper, "UPPER(S.SCHEMA_NAME)") || strings.Contains(upper, "UPPER(T.TABLE_NAME)") {
				t.Fatalf("%s query must not case-fold resolved catalog identifiers:\n%s", name, query)
			}
			if !strings.Contains(query, "s.SCHEMA_NAME = ?") || !strings.Contains(query, "t.TABLE_NAME = ?") {
				t.Fatalf("%s query must match resolved catalog identifiers exactly:\n%s", name, query)
			}
		})
	}
}

func TestTableCatalogQueryEscapesAndPreservesMixedCaseIdentifiers(t *testing.T) {
	query := xuguTableCatalogQuery(xuguListColumnsSQL, "MiX?'Schema", "TaB?'le")
	if strings.Count(query, "?") != 2 {
		t.Fatalf("resolved table metadata query must not retain bound identifier placeholders:\n%s", query)
	}
	for _, want := range []string{"s.SCHEMA_NAME = 'MiX?''Schema'", "t.TABLE_NAME = 'TaB?''le'"} {
		if !strings.Contains(query, want) {
			t.Fatalf("resolved table metadata query missing %q:\n%s", want, query)
		}
	}
}

func TestRenderXuguTableDDLPreservesQuotedIdentifierCase(t *testing.T) {
	ddl := renderXuguTableDDL(
		"tibms_sx_agent", "tb_FileTrans",
		[]columnInfo{
			{Name: "hgListId", DataType: "VARCHAR", IsNullable: false, CharacterMaximumLength: intPtr(50)},
			{Name: "tableName", DataType: "VARCHAR", IsNullable: false, CharacterMaximumLength: intPtr(50)},
		},
		xuguTableMetadata{},
		nil,
		[]xuguConstraintInfo{{Name: "PK_tb_FileTrans", Type: "P", Definition: `"hgListId"`, Enabled: true}},
		nil, nil,
	)
	for _, want := range []string{
		`CREATE TABLE "tibms_sx_agent"."tb_FileTrans"`,
		`"hgListId" VARCHAR(50) NOT NULL`,
		`"tableName" VARCHAR(50) NOT NULL`,
		`CONSTRAINT "PK_tb_FileTrans" PRIMARY KEY ("hgListId")`,
	} {
		if !strings.Contains(ddl, want) {
			t.Fatalf("DDL missing case-preserving fragment %q:\n%s", want, ddl)
		}
	}
	if strings.Contains(ddl, `"TIBMS_SX_AGENT"`) || strings.Contains(ddl, `"TB_FILETRANS"`) || strings.Contains(ddl, `"HGLISTID"`) {
		t.Fatalf("DDL uppercased identifiers that should keep catalog case:\n%s", ddl)
	}
}

func intPtr(v int) *int { return &v }

func TestNormalizeValuePreservesDriverNumericTypes(t *testing.T) {
	if value := normalizeValue(int32(7)); value != int64(7) {
		t.Fatalf("expected int32 to normalize to int64, got %#v", value)
	}
	if value := normalizeValue(float32(1.25)); value != float64(float32(1.25)) {
		t.Fatalf("expected float32 to normalize to float64, got %#v", value)
	}
}

func TestTrimStatementSQLKeepsXuguProgrammableObjectTerminators(t *testing.T) {
	cases := []struct {
		name string
		sql  string
	}{
		{"procedure", "CREATE OR REPLACE PROCEDURE p AS BEGIN NULL; END;"},
		{"procedure without or replace", "CREATE PROCEDURE p AS BEGIN NULL; END;"},
		{"function", "CREATE OR REPLACE FUNCTION f RETURN INTEGER AS BEGIN RETURN 1; END;"},
		{"function without or replace", "CREATE FUNCTION f RETURN INTEGER AS BEGIN RETURN 1; END;"},
		{"trigger", "CREATE OR REPLACE TRIGGER t BEFORE INSERT ON events FOR EACH ROW BEGIN NULL; END;"},
		{"trigger without or replace", "CREATE TRIGGER t BEFORE INSERT ON events FOR EACH ROW BEGIN NULL; END;"},
		{"package", "CREATE OR REPLACE PACKAGE pkg AS PROCEDURE ping; END pkg;"},
		{"package without or replace", "CREATE PACKAGE pkg AS PROCEDURE ping; END pkg;"},
		{"package body", "CREATE OR REPLACE PACKAGE BODY pkg AS PROCEDURE ping AS BEGIN NULL; END ping; END pkg;"},
		{"force package", "CREATE OR REPLACE FORCE PACKAGE pkg AS PROCEDURE ping; END pkg;"},
		{"noforce package", "CREATE OR REPLACE NOFORCE PACKAGE pkg AS PROCEDURE ping; END pkg;"},
		{"force package body", "CREATE OR REPLACE FORCE PACKAGE BODY pkg AS PROCEDURE ping AS BEGIN NULL; END ping; END pkg;"},
		{"noforce package body", "CREATE OR REPLACE NOFORCE PACKAGE BODY pkg AS PROCEDURE ping AS BEGIN NULL; END ping; END pkg;"},
		{"type body", "CREATE OR REPLACE TYPE BODY obj AS MEMBER PROCEDURE ping IS BEGIN NULL; END; END;"},
		{"type body without or replace", "CREATE TYPE BODY obj AS MEMBER PROCEDURE ping IS BEGIN NULL; END; END;"},
		{"force type body", "CREATE OR REPLACE FORCE TYPE BODY obj AS MEMBER PROCEDURE ping IS BEGIN NULL; END; END;"},
		{"leading comments", "-- generated source\n/* object DDL */\nCREATE OR REPLACE PROCEDURE p AS BEGIN NULL; END;"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := trimStatementSQL(tc.sql); got != tc.sql {
				t.Fatalf("trimStatementSQL() = %q, want %q", got, tc.sql)
			}
		})
	}

	if got := trimStatementSQL("CREATE TABLE items (id INTEGER);"); got != "CREATE TABLE items (id INTEGER)" {
		t.Fatalf("regular SQL terminator should be removed, got %q", got)
	}
	// Plain CREATE TYPE ends with ");" and is ordinary SQL — strip the client terminator.
	if got := trimStatementSQL("CREATE OR REPLACE TYPE address_t AS OBJECT (id INT);"); got != "CREATE OR REPLACE TYPE address_t AS OBJECT (id INT)" {
		t.Fatalf("plain TYPE should strip trailing semicolon, got %q", got)
	}
	if got := trimStatementSQL("CREATE TYPE address_t AS OBJECT (id INT);"); got != "CREATE TYPE address_t AS OBJECT (id INT)" {
		t.Fatalf("plain TYPE without OR REPLACE should strip trailing semicolon, got %q", got)
	}
}

func TestExecuteQueryPreservesXuguTypeBodyTerminator(t *testing.T) {
	resetXuguRecordingDriver()
	db, err := sql.Open("xugu-test-recording", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	s := newServer()
	s.db = db
	sqlText := "CREATE OR REPLACE TYPE BODY obj_t AS MEMBER PROCEDURE ping IS BEGIN NULL; END; END;"
	if _, err := s.executeQuery(queryOptions{SQL: sqlText}); err != nil {
		t.Fatalf("executeQuery() error: %v", err)
	}
	if got := recordedXuguSQL(); got != sqlText {
		t.Fatalf("Agent executed %q, want %q", got, sqlText)
	}
}

func TestRestoreBusinessSessionDatabaseReplaysUse(t *testing.T) {
	resetXuguRecordingDriver()
	db, err := sql.Open("xugu-test-recording", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	s := newServer()
	s.db = db
	s.params.Database = "SHOP_DEMO"
	s.currentDatabase = "SHOP_DEMO"
	if err := s.restoreBusinessSessionDatabase("SHOP_ARCHIVE"); err != nil {
		t.Fatalf("restoreBusinessSessionDatabase() error: %v", err)
	}
	if got := recordedXuguSQL(); got != `USE "SHOP_ARCHIVE"` {
		t.Fatalf("restoreBusinessSessionDatabase() executed %q", got)
	}
	if s.currentDatabase != "SHOP_ARCHIVE" {
		t.Fatalf("currentDatabase = %q, want SHOP_ARCHIVE", s.currentDatabase)
	}
}

func TestXuguShowStatementsUseResultSetQueryPath(t *testing.T) {
	resetXuguShowResultDriver()
	db, err := sql.Open("xugu-test-show-result", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	s := newServer()
	s.db = db

	result, err := s.executeQuery(queryOptions{SQL: "SHOW DB_INFO;"})
	if err != nil {
		t.Fatalf("executeQuery(SHOW DB_INFO): %v", err)
	}
	if got, want := result.Columns, []string{"DB_NAME", "DB_ID", "DB_OWNER", "DB_CHARSET", "DB_TIMEZ"}; !equalStrings(got, want) {
		t.Fatalf("SHOW DB_INFO columns = %v, want %v", got, want)
	}
	if len(result.Rows) != 1 || result.Rows[0][0] != "SYSTEM" {
		t.Fatalf("SHOW DB_INFO rows = %#v, want database row", result.Rows)
	}

	page, err := s.executeQueryPage(queryOptions{SQL: "SHOW DB_INFO"}, 10)
	if err != nil {
		t.Fatalf("executeQueryPage(SHOW DB_INFO): %v", err)
	}
	if len(page.Rows) != 1 || page.Rows[0][0] != "SYSTEM" {
		t.Fatalf("SHOW DB_INFO page rows = %#v, want database row", page.Rows)
	}

	queries, execs := recordedXuguShowStatements()
	if got, want := queries, []string{"SHOW DB_INFO", "SHOW DB_INFO"}; !equalStrings(got, want) {
		t.Fatalf("SHOW statements queried = %v, want %v", got, want)
	}
	if len(execs) != 0 {
		t.Fatalf("SHOW statements must not use ExecContext, got %v", execs)
	}
}

func TestXuguQueryKeywordBoundariesUseResultSetPath(t *testing.T) {
	for _, test := range []struct {
		name        string
		sqlText     string
		wantQuery   string
		wantColumns []string
		wantValue   any
	}{
		{name: "parenthesized select", sqlText: "SELECT(1);", wantQuery: "SELECT(1)", wantColumns: []string{"VALUE"}, wantValue: int64(1)},
		{name: "select hint", sqlText: "SELECT/*+ index */1;", wantQuery: "SELECT/*+ index */1", wantColumns: []string{"VALUE"}, wantValue: int64(1)},
		{name: "show comment", sqlText: "SHOW/* metadata */ DB_INFO;", wantQuery: "SHOW/* metadata */ DB_INFO", wantColumns: []string{"DB_NAME", "DB_ID", "DB_OWNER", "DB_CHARSET", "DB_TIMEZ"}, wantValue: "SYSTEM"},
		{name: "explain", sqlText: "EXPLAIN SELECT 1;", wantQuery: "EXPLAIN SELECT 1", wantColumns: []string{"PLAN"}, wantValue: "SeqScan"},
		{name: "explain verbose", sqlText: "EXPLAIN VERBOSE SELECT 1;", wantQuery: "EXPLAIN VERBOSE SELECT 1", wantColumns: []string{"PLAN"}, wantValue: "SeqScan cost=1"},
	} {
		t.Run(test.name, func(t *testing.T) {
			resetXuguShowResultDriver()
			db, err := sql.Open("xugu-test-show-result", "")
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()

			s := newServer()
			s.db = db
			result, err := s.executeQuery(queryOptions{SQL: test.sqlText})
			if err != nil {
				t.Fatalf("executeQuery(%q): %v", test.sqlText, err)
			}
			if !equalStrings(result.Columns, test.wantColumns) {
				t.Fatalf("columns = %v, want %v", result.Columns, test.wantColumns)
			}
			if len(result.Rows) != 1 || len(result.Rows[0]) == 0 || result.Rows[0][0] != test.wantValue {
				t.Fatalf("rows = %#v, want first value %#v", result.Rows, test.wantValue)
			}

			queries, execs := recordedXuguShowStatements()
			if !equalStrings(queries, []string{test.wantQuery}) {
				t.Fatalf("queries = %v, want %v", queries, []string{test.wantQuery})
			}
			if len(execs) != 0 {
				t.Fatalf("query statements must not use ExecContext, got %v", execs)
			}
		})
	}
}

func TestXuguExplainStatementsUseResultSetQueryPagePath(t *testing.T) {
	for _, test := range []struct {
		name    string
		sqlText string
		want    string
	}{
		{name: "explain", sqlText: "EXPLAIN SELECT 1;", want: "SeqScan"},
		{name: "explain verbose", sqlText: "EXPLAIN VERBOSE SELECT 1;", want: "SeqScan cost=1"},
	} {
		t.Run(test.name, func(t *testing.T) {
			resetXuguShowResultDriver()
			db, err := sql.Open("xugu-test-show-result", "")
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()

			s := newServer()
			s.db = db
			page, err := s.executeQueryPage(queryOptions{SQL: test.sqlText}, 10)
			if err != nil {
				t.Fatalf("executeQueryPage(%q): %v", test.sqlText, err)
			}
			if len(page.Rows) != 1 || len(page.Rows[0]) == 0 || page.Rows[0][0] != test.want {
				t.Fatalf("rows = %#v, want first value %q", page.Rows, test.want)
			}
			_, execs := recordedXuguShowStatements()
			if len(execs) != 0 {
				t.Fatalf("EXPLAIN statements must not use ExecContext, got %v", execs)
			}
		})
	}
}

func TestIsQuerySQLRecognizesQueryKeywordBoundaries(t *testing.T) {
	for _, test := range []struct {
		sqlText string
		want    bool
	}{
		{sqlText: "SELECT 1", want: true},
		{sqlText: "SELECT(1)", want: true},
		{sqlText: "SELECT/*+ index */1", want: true},
		{sqlText: "WITH value AS (SELECT 1) SELECT * FROM value", want: true},
		{sqlText: "SHOW DB_INFO", want: true},
		{sqlText: "  show current_schema", want: true},
		{sqlText: "/* Xugu metadata */ SHOW CHARSETS", want: true},
		{sqlText: "SHOW/* metadata */ DB_INFO", want: true},
		{sqlText: "-- leading comment\nSELECT(1)", want: true},
		{sqlText: "EXPLAIN SELECT 1", want: true},
		{sqlText: "EXPLAIN VERBOSE SELECT 1", want: true},
		{sqlText: "/* leading comment */ explain verbose SELECT 1", want: true},
		{sqlText: "SELECTIVE settings", want: false},
		{sqlText: "SHOWCASE settings", want: false},
		{sqlText: "SHOW_CURRENT_SCHEMA", want: false},
		{sqlText: "EXPLAINATION SELECT 1", want: false},
		{sqlText: "CREATE TABLE items (id INTEGER)", want: false},
	} {
		t.Run(test.sqlText, func(t *testing.T) {
			if got := isQuerySQL(test.sqlText); got != test.want {
				t.Fatalf("isQuerySQL(%q) = %t, want %t", test.sqlText, got, test.want)
			}
		})
	}
}

func contains(values []string, target string) bool {
	for _, value := range values {
		if value == target {
			return true
		}
	}
	return false
}

func equalStrings(got, want []string) bool {
	if len(got) != len(want) {
		return false
	}
	for index := range got {
		if got[index] != want[index] {
			return false
		}
	}
	return true
}

// -- fake drivers for agent tests --

func init() {
	sql.Register("xugu-test-blocking", &xuguBlockingDriver{})
	sql.Register("xugu-test-fast", &xuguFastDriver{})
	sql.Register("xugu-test-recording", &xuguRecordingDriver{})
	sql.Register("xugu-test-legacy-columns", &xuguLegacyColumnsDriver{})
	sql.Register("xugu-test-table-objects", &xuguTableObjectsDriver{})
	sql.Register("xugu-test-table-ddl", &xuguTableDDLDriver{})
	sql.Register("xugu-test-show-result", &xuguShowResultDriver{})
	sql.Register("xugu-test-sequence-source", &xuguSequenceSourceDriver{})
	sql.Register("xugu-test-synonym-source", &xuguSynonymSourceDriver{})
	sql.Register("xugu-test-public-synonym-source", &xuguPublicSynonymSourceDriver{})
	sql.Register("xugu-test-permission-metadata", &xuguPermissionMetadataDriver{})
	sql.Register("xugu-test-fallback-errors", &xuguFallbackErrorDriver{})
	sql.Register("xugu-test-eof", &xuguEOFDriver{})
	sql.Register("xugu-test-trigger-details", &xuguTriggerDetailsDriver{})
	sql.Register("xugu-test-schema-listing", &xuguSchemaListingDriver{})
	sql.Register("xugu-test-index-partition-fallback", &xuguIndexPartitionFallbackDriver{})
}

var xuguSchemaListingState struct {
	sync.Mutex
	realGuest           bool
	realReserved        bool
	public              bool
	combinedUnavailable bool
	queryCount          int
}

type xuguSchemaListingDriver struct{}

func (d *xuguSchemaListingDriver) Open(name string) (driver.Conn, error) {
	return &xuguSchemaListingConn{}, nil
}

type xuguSchemaListingConn struct{}

func (c *xuguSchemaListingConn) Prepare(query string) (driver.Stmt, error) {
	return nil, errors.New("not supported")
}
func (c *xuguSchemaListingConn) Close() error              { return nil }
func (c *xuguSchemaListingConn) Begin() (driver.Tx, error) { return nil, errors.New("not supported") }
func (c *xuguSchemaListingConn) QueryContext(_ context.Context, query string, _ []driver.NamedValue) (driver.Rows, error) {
	upper := strings.ToUpper(query)
	xuguSchemaListingState.Lock()
	realGuest, realReserved := xuguSchemaListingState.realGuest, xuguSchemaListingState.realReserved
	public, combinedUnavailable := xuguSchemaListingState.public, xuguSchemaListingState.combinedUnavailable
	xuguSchemaListingState.queryCount++
	xuguSchemaListingState.Unlock()
	switch {
	case strings.Contains(upper, "FROM ALL_SCHEMAS") && strings.Contains(upper, "FROM ALL_SYNONYMS"):
		if combinedUnavailable {
			return nil, errors.New("combined public synonym scope query is unavailable")
		}
		values := [][]driver.Value{{"APP_TEST"}}
		if realGuest {
			values = append(values, []driver.Value{"GUEST"})
		}
		if realReserved {
			values = append(values, []driver.Value{"__DBX_XUGU_PUBLIC_SYNONYMS__"})
		}
		values = append(values, []driver.Value{"SYSDBA"})
		combinedValues := make([][]driver.Value, 0, len(values)+1)
		for _, value := range values {
			combinedValues = append(combinedValues, []driver.Value{value[0], false})
		}
		if public {
			combinedValues = append(combinedValues, []driver.Value{"", true})
		}
		return &xuguStaticRows{columns: []string{"SCHEMA_NAME", "IS_PUBLIC_SCOPE"}, values: combinedValues}, nil
	case strings.Contains(upper, "FROM ALL_SCHEMAS"):
		values := [][]driver.Value{{"APP_TEST"}}
		if realGuest {
			values = append(values, []driver.Value{"GUEST"})
		}
		if realReserved {
			values = append(values, []driver.Value{"__DBX_XUGU_PUBLIC_SYNONYMS__"})
		}
		values = append(values, []driver.Value{"SYSDBA"})
		return &xuguStaticRows{columns: []string{"SCHEMA_NAME"}, values: values}, nil
	default:
		return nil, fmt.Errorf("unexpected schema listing query: %s", query)
	}
}

type xuguEOFDriver struct{}

func (d *xuguEOFDriver) Open(name string) (driver.Conn, error) {
	return &xuguEOFConn{}, nil
}

type xuguEOFConn struct{}

func (c *xuguEOFConn) Prepare(query string) (driver.Stmt, error) {
	return nil, errors.New("not supported")
}
func (c *xuguEOFConn) Close() error              { return nil }
func (c *xuguEOFConn) Begin() (driver.Tx, error) { return nil, errors.New("not supported") }
func (c *xuguEOFConn) QueryContext(_ context.Context, _ string, _ []driver.NamedValue) (driver.Rows, error) {
	return nil, io.EOF
}

func TestXuguMetadataRootsDegradeAfterCatalogConnectionClose(t *testing.T) {
	db, err := sql.Open("xugu-test-eof", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	s := newServer()
	s.db = db
	s.params = connectParams{Database: "SHOP_DEMO", Username: "APP_TEST"}
	s.currentDatabase = "SHOP_DEMO"

	requests := []func() error{
		func() error { _, err := s.listDatabases(); return err },
		func() error { _, err := s.listSchemas(); return err },
		func() error { _, err := s.listTables("APP_TEST", metadataListConstraints{}); return err },
		func() error { _, err := s.listObjects("APP_TEST", metadataListConstraints{}); return err },
		func() error { _, err := s.getColumns("APP_TEST", "T_CUSTOMERS"); return err },
		func() error { _, err := s.listIndexes("APP_TEST", "T_CUSTOMERS"); return err },
		func() error { _, err := s.listForeignKeys("APP_TEST", "T_CUSTOMERS"); return err },
		func() error { _, err := s.listConstraints("APP_TEST", "T_CUSTOMERS"); return err },
		func() error { _, err := s.listTriggers("APP_TEST", "T_CUSTOMERS"); return err },
		func() error { _, err := s.listPartitions("APP_TEST", "T_CUSTOMERS"); return err },
		func() error { _, err := s.listSubpartitions("APP_TEST", "T_CUSTOMERS"); return err },
	}
	for index, request := range requests {
		if err := request(); err != nil {
			t.Fatalf("metadata root %d should degrade without RPC error: %v", index, err)
		}
	}
}

func TestMetadataPermissionFallbackDoesNotReturnRPCError(t *testing.T) {
	db, err := sql.Open("xugu-test-permission-metadata", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	s := newServer()
	s.db = db
	s.params.Username = "APP"

	tables, err := s.listTables("APP", metadataListConstraints{})
	if err != nil || len(tables) != 1 || tables[0].Name != "PUBLIC_TABLE" {
		t.Fatalf("listTables permission fallback = %#v, %v; want USER_TABLES result", tables, err)
	}
	objects, err := s.listObjects("APP", metadataListConstraints{})
	if err != nil || len(objects) != 2 {
		t.Fatalf("listObjects permission fallback = %#v, %v; want table and accessible synonym", objects, err)
	}
	objectNames := map[string]string{}
	for _, object := range objects {
		objectNames[object.ObjectType] = object.Name
	}
	if objectNames["TABLE"] != "PUBLIC_TABLE" || objectNames["SYNONYM"] != "PRIVATE_SYNONYM" {
		t.Fatalf("listObjects permission fallback = %#v", objects)
	}
	indexes, err := s.listIndexes("APP", "PUBLIC_TABLE")
	if err != nil || len(indexes) != 0 {
		t.Fatalf("listIndexes permission fallback = %#v, %v; want empty success", indexes, err)
	}
	partitions, err := s.listPartitions("APP", "PUBLIC_TABLE")
	if err != nil || len(partitions) != 0 {
		t.Fatalf("listPartitions permission fallback = %#v, %v; want empty success", partitions, err)
	}
	subpartitions, err := s.listSubpartitions("APP", "PUBLIC_TABLE")
	if err != nil || len(subpartitions) != 0 {
		t.Fatalf("listSubpartitions permission fallback = %#v, %v; want empty success", subpartitions, err)
	}
}

func TestIndexListingSurvivesUnavailablePartitionCatalog(t *testing.T) {
	db, err := sql.Open("xugu-test-index-partition-fallback", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	s := newServer()
	s.db = db
	indexes, err := s.listIndexes("APP", "T")
	if err != nil {
		t.Fatal(err)
	}
	if len(indexes) != 1 || indexes[0].Name != "IDX_T" || indexes[0].IsLocal {
		t.Fatalf("stable index listing should survive unavailable partition metadata: %#v", indexes)
	}
}

func TestGetColumnsFallsBackToDirectObjectAccessOnMetadataPermission(t *testing.T) {
	db, err := sql.Open("xugu-test-permission-metadata", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	s := newServer()
	s.db = db
	columns, err := s.getColumns("APP", "PUBLIC_TABLE")
	if err != nil {
		t.Fatal(err)
	}
	if len(columns) != 2 || columns[0].Name != "ID" || columns[0].DataType != "INTEGER" || columns[1].Name != "NAME" {
		t.Fatalf("direct column fallback = %#v", columns)
	}
}

func TestTableDDLFallsBackToDirectObjectAccessOnMetadataPermission(t *testing.T) {
	db, err := sql.Open("xugu-test-permission-metadata", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	s := newServer()
	s.db = db
	ddl, err := s.getTableDDL("APP", "PUBLIC_TABLE")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		`CREATE TABLE "APP"."PUBLIC_TABLE"`,
		`"ID" INTEGER`,
		`"NAME" VARCHAR(40)`,
	} {
		if !strings.Contains(ddl, want) {
			t.Fatalf("fallback table DDL missing %q:\n%s", want, ddl)
		}
	}
}

func TestMetadataFallbackPropagatesUserCatalogErrors(t *testing.T) {
	db, err := sql.Open("xugu-test-fallback-errors", "user-catalog-error")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	s := newServer()
	s.db = db
	s.params.Username = "APP"

	if tables, err := s.listTables("APP", metadataListConstraints{}); err == nil || !strings.Contains(err.Error(), "network timeout reading USER_TABLES") {
		t.Fatalf("listTables fallback = %#v, %v; want USER_TABLES error", tables, err)
	}
	if objects, err := s.listObjects("APP", metadataListConstraints{}); err == nil || !strings.Contains(err.Error(), "network timeout reading USER_TABLES") {
		t.Fatalf("listObjects fallback = %#v, %v; want USER_TABLES error", objects, err)
	}
}

func TestTableDDLFallbackPropagatesDirectSelectError(t *testing.T) {
	db, err := sql.Open("xugu-test-fallback-errors", "ddl-select-error")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	s := newServer()
	s.db = db
	ddl, err := s.getTableDDL("APP", "PUBLIC_TABLE")
	if err == nil || !strings.Contains(err.Error(), "network timeout selecting APP.PUBLIC_TABLE") {
		t.Fatalf("table DDL fallback = %q, %v; want direct SELECT error", ddl, err)
	}
}

func TestTableDDLFallbackDegradesDirectPermissionError(t *testing.T) {
	db, err := sql.Open("xugu-test-fallback-errors", "ddl-select-permission")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	s := newServer()
	s.db = db
	ddl, err := s.getTableDDL("APP", "PUBLIC_TABLE")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(ddl, "did not expose enough metadata") {
		t.Fatalf("permission-limited table DDL fallback = %q", ddl)
	}
}

func TestObjectSourcePermissionFallbackIsExplicitAndReadOnly(t *testing.T) {
	db, err := sql.Open("xugu-test-permission-metadata", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	s := newServer()
	s.db = db
	for _, objectType := range []string{"PROCEDURE", "SEQUENCE", "SYNONYM"} {
		source, err := s.getObjectSource("APP", "PRIVATE_OBJECT", objectType)
		if err != nil {
			t.Fatalf("%s source fallback: %v", objectType, err)
		}
		if source["editable"] != false || !strings.Contains(source["source"].(string), "did not expose source metadata") {
			t.Fatalf("%s source fallback = %#v", objectType, source)
		}
	}
}

type xuguShowResultDriver struct{}

type xuguPermissionMetadataDriver struct{}

type xuguIndexPartitionFallbackDriver struct{}

func (d *xuguIndexPartitionFallbackDriver) Open(string) (driver.Conn, error) {
	return &xuguIndexPartitionFallbackConn{}, nil
}

type xuguIndexPartitionFallbackConn struct{}

func (c *xuguIndexPartitionFallbackConn) Prepare(string) (driver.Stmt, error) {
	return nil, errors.New("not supported")
}
func (c *xuguIndexPartitionFallbackConn) Close() error { return nil }
func (c *xuguIndexPartitionFallbackConn) Begin() (driver.Tx, error) {
	return nil, errors.New("not supported")
}
func (c *xuguIndexPartitionFallbackConn) QueryContext(_ context.Context, query string, _ []driver.NamedValue) (driver.Rows, error) {
	upper := strings.ToUpper(query)
	switch {
	case strings.Contains(upper, "SELECT S.SCHEMA_NAME, T.TABLE_NAME"):
		return &xuguStaticRows{columns: []string{"SCHEMA_NAME", "TABLE_NAME"}, values: [][]driver.Value{{"APP", "T"}}}, nil
	case strings.Contains(upper, "I.IS_LOCAL"):
		return nil, errors.New("unknown column IS_LOCAL in older Xugu catalog")
	case strings.Contains(upper, "FROM ALL_IDX_PARTIS"), strings.Contains(upper, "FROM ALL_IDX_SUBPARTIS"):
		return nil, errors.New("index partition views are unavailable in older Xugu catalog")
	case strings.Contains(upper, "SELECT I.INDEX_NAME, I.KEYS"):
		return &xuguStaticRows{
			columns: []string{"INDEX_NAME", "KEYS", "IS_UNIQUE", "IS_PRIMARY", "INDEX_TYPE", "FILTER"},
			values:  [][]driver.Value{{"IDX_T", `"ID"`, false, false, int64(0), nil}},
		}, nil
	default:
		return nil, fmt.Errorf("unexpected index fallback query: %s", query)
	}
}

type xuguFallbackErrorDriver struct{}

func (d *xuguFallbackErrorDriver) Open(name string) (driver.Conn, error) {
	return &xuguFallbackErrorConn{mode: name}, nil
}

type xuguFallbackErrorConn struct {
	mode string
}

func (c *xuguFallbackErrorConn) Prepare(query string) (driver.Stmt, error) {
	return nil, errors.New("not supported")
}
func (c *xuguFallbackErrorConn) Close() error              { return nil }
func (c *xuguFallbackErrorConn) Begin() (driver.Tx, error) { return nil, errors.New("not supported") }
func (c *xuguFallbackErrorConn) ExecContext(_ context.Context, _ string, _ []driver.NamedValue) (driver.Result, error) {
	return driver.ResultNoRows, nil
}
func (c *xuguFallbackErrorConn) QueryContext(_ context.Context, query string, _ []driver.NamedValue) (driver.Rows, error) {
	upper := strings.ToUpper(query)
	switch c.mode {
	case "user-catalog-error":
		if strings.Contains(upper, "FROM USER_TABLES") {
			return nil, errors.New("network timeout reading USER_TABLES")
		}
		if strings.Contains(upper, "FROM ALL_TABLES") {
			return nil, errors.New("[E18012] 权限不够")
		}
	case "ddl-select-error", "ddl-select-permission":
		if strings.Contains(upper, `SELECT * FROM "APP"."PUBLIC_TABLE" WHERE 1 = 0`) {
			if c.mode == "ddl-select-permission" {
				return nil, errors.New("permission denied selecting APP.PUBLIC_TABLE")
			}
			return nil, errors.New("network timeout selecting APP.PUBLIC_TABLE")
		}
		if strings.Contains(upper, "SELECT S.SCHEMA_NAME, T.TABLE_NAME") && strings.Contains(upper, "FROM ALL_TABLES") {
			return nil, errors.New("[E18012] 权限不够")
		}
	}
	return nil, fmt.Errorf("unexpected fallback-error query for %s: %s", c.mode, query)
}

func (d *xuguPermissionMetadataDriver) Open(name string) (driver.Conn, error) {
	return &xuguPermissionMetadataConn{}, nil
}

type xuguPermissionMetadataConn struct{}

func (c *xuguPermissionMetadataConn) Prepare(query string) (driver.Stmt, error) {
	return nil, errors.New("not supported")
}
func (c *xuguPermissionMetadataConn) Close() error { return nil }
func (c *xuguPermissionMetadataConn) Begin() (driver.Tx, error) {
	return nil, errors.New("not supported")
}
func (c *xuguPermissionMetadataConn) ExecContext(_ context.Context, query string, _ []driver.NamedValue) (driver.Result, error) {
	if strings.HasPrefix(strings.ToUpper(strings.TrimSpace(query)), "SET SCHEMA") {
		return nil, errors.New("[E18012] 权限不够")
	}
	return driver.ResultNoRows, nil
}
func (c *xuguPermissionMetadataConn) QueryContext(_ context.Context, query string, _ []driver.NamedValue) (driver.Rows, error) {
	upper := strings.ToUpper(query)
	if strings.Contains(upper, "SELECT S.SCHEMA_NAME, T.TABLE_NAME") {
		return &xuguStaticRows{columns: []string{"SCHEMA_NAME", "TABLE_NAME"}}, nil
	}
	if strings.Contains(upper, "FROM USER_TABLES") {
		return &xuguStaticRows{
			columns: []string{"TABLE_NAME", "TABLE_TYPE", "COMMENTS"},
			values:  [][]driver.Value{{"PUBLIC_TABLE", "TABLE", nil}},
		}, nil
	}
	if strings.Contains(upper, "FROM USER_VIEWS") {
		return &xuguStaticRows{columns: []string{"VIEW_NAME", "TABLE_TYPE", "COMMENTS"}}, nil
	}
	if strings.Contains(upper, "FROM ALL_SYNONYMS") && strings.Contains(upper, "AS OBJECT_TYPE") && !strings.Contains(upper, "FROM ALL_TABLES") {
		return &xuguStaticRows{
			columns: []string{"OBJECT_NAME", "OBJECT_TYPE", "COMMENTS", "VALID", "XUGU_TYPE_MEMBERS_EXPANDABLE"},
			values:  [][]driver.Value{{"PRIVATE_SYNONYM", "SYNONYM", nil, true, nil}},
		}, nil
	}
	if strings.Contains(upper, "ALL_") || strings.Contains(upper, "SYS_") {
		return nil, errors.New("[E18012] 权限不够")
	}
	if strings.Contains(upper, `SELECT * FROM "APP"."PUBLIC_TABLE" WHERE 1 = 0`) {
		return &xuguPermissionColumnsRows{}, nil
	}
	return nil, fmt.Errorf("unexpected permission-fallback query: %s", query)
}

type xuguPermissionColumnsRows struct {
	index int
}

func (r *xuguPermissionColumnsRows) Columns() []string {
	return []string{"ID", "NAME"}
}
func (r *xuguPermissionColumnsRows) Close() error { return nil }
func (r *xuguPermissionColumnsRows) Next(dest []driver.Value) error {
	if r.index > 0 {
		return io.EOF
	}
	r.index++
	return io.EOF
}
func (r *xuguPermissionColumnsRows) ColumnTypeDatabaseTypeName(index int) string {
	return []string{"INTEGER", "VARCHAR"}[index]
}
func (r *xuguPermissionColumnsRows) ColumnTypeLength(index int) (length int64, ok bool) {
	if index == 1 {
		return 40, true
	}
	return 0, false
}
func (r *xuguPermissionColumnsRows) ColumnTypeNullable(index int) (nullable, ok bool) {
	return index != 0, true
}

var xuguShowResultState struct {
	sync.Mutex
	queries []string
	execs   []string
}

func resetXuguShowResultDriver() {
	xuguShowResultState.Lock()
	xuguShowResultState.queries = nil
	xuguShowResultState.execs = nil
	xuguShowResultState.Unlock()
}

func recordedXuguShowStatements() (queries []string, execs []string) {
	xuguShowResultState.Lock()
	defer xuguShowResultState.Unlock()
	return append([]string(nil), xuguShowResultState.queries...), append([]string(nil), xuguShowResultState.execs...)
}

func (d *xuguShowResultDriver) Open(name string) (driver.Conn, error) {
	return &xuguShowResultConn{}, nil
}

type xuguShowResultConn struct{}

func (c *xuguShowResultConn) Prepare(query string) (driver.Stmt, error) {
	return nil, errors.New("not supported")
}
func (c *xuguShowResultConn) Close() error              { return nil }
func (c *xuguShowResultConn) Begin() (driver.Tx, error) { return nil, errors.New("not supported") }
func (c *xuguShowResultConn) QueryContext(_ context.Context, query string, _ []driver.NamedValue) (driver.Rows, error) {
	xuguShowResultState.Lock()
	xuguShowResultState.queries = append(xuguShowResultState.queries, query)
	xuguShowResultState.Unlock()

	switch query {
	case "SELECT(1)", "SELECT/*+ index */1":
		return &xuguStaticRows{columns: []string{"VALUE"}, values: [][]driver.Value{{int64(1)}}}, nil
	case "SHOW DB_INFO", "SHOW/* metadata */ DB_INFO":
		return &xuguStaticRows{
			columns: []string{"DB_NAME", "DB_ID", "DB_OWNER", "DB_CHARSET", "DB_TIMEZ"},
			values:  [][]driver.Value{{"SYSTEM", int64(1), "SYS", "UTF8.UTF8_GENERAL_CI", "GMT+08:00"}},
		}, nil
	case "EXPLAIN SELECT 1":
		return &xuguStaticRows{columns: []string{"PLAN"}, values: [][]driver.Value{{"SeqScan"}}}, nil
	case "EXPLAIN VERBOSE SELECT 1":
		return &xuguStaticRows{columns: []string{"PLAN"}, values: [][]driver.Value{{"SeqScan cost=1"}}}, nil
	default:
		return nil, fmt.Errorf("unexpected query: %s", query)
	}
}
func (c *xuguShowResultConn) ExecContext(_ context.Context, query string, _ []driver.NamedValue) (driver.Result, error) {
	xuguShowResultState.Lock()
	xuguShowResultState.execs = append(xuguShowResultState.execs, query)
	xuguShowResultState.Unlock()
	return nil, fmt.Errorf("SHOW statement was incorrectly sent to ExecContext: %s", query)
}

type xuguSequenceSourceDriver struct{}

func (d *xuguSequenceSourceDriver) Open(name string) (driver.Conn, error) {
	return &xuguSequenceSourceConn{}, nil
}

type xuguSequenceSourceConn struct{}

func (c *xuguSequenceSourceConn) Prepare(query string) (driver.Stmt, error) {
	return nil, errors.New("not supported")
}
func (c *xuguSequenceSourceConn) Close() error              { return nil }
func (c *xuguSequenceSourceConn) Begin() (driver.Tx, error) { return nil, errors.New("not supported") }
func (c *xuguSequenceSourceConn) QueryContext(_ context.Context, query string, _ []driver.NamedValue) (driver.Rows, error) {
	upper := strings.ToUpper(query)
	if !strings.Contains(upper, "FROM ALL_SEQUENCES") || !strings.Contains(upper, "Q.IS_SYS = FALSE") {
		return nil, fmt.Errorf("unexpected sequence source query: %s", query)
	}
	if strings.Contains(upper, "Q.CURR_VAL") {
		if strings.Contains(upper, "UPPER(") || !strings.Contains(query, "s.SCHEMA_NAME = 'AppSchema'") || !strings.Contains(query, "q.SEQ_NAME = 'seqOrderNo'") {
			return nil, fmt.Errorf("sequence metadata must use exact catalog identifiers: %s", query)
		}
		return &xuguStaticRows{
			columns: []string{"SCHEMA_NAME", "SEQ_NAME", "CURR_VAL", "MIN_VAL", "MAX_VAL", "STEP_VAL", "CACHE_VAL", "IS_CYCLE", "COMMENTS"},
			values:  [][]driver.Value{{"AppSchema", "seqOrderNo", int64(500), int64(-100), int64(10000), int64(10), int64(20), true, "order's next number"}},
		}, nil
	}
	if strings.Contains(upper, "SELECT S.SCHEMA_NAME, Q.SEQ_NAME") {
		if strings.Contains(upper, "UPPER(") || !strings.Contains(query, "s.SCHEMA_NAME = 'AppSchema'") || !strings.Contains(query, "q.SEQ_NAME = 'seqOrderNo'") {
			return nil, fmt.Errorf("sequence resolution must prioritize exact catalog identifiers: %s", query)
		}
		return &xuguStaticRows{
			columns: []string{"SCHEMA_NAME", "SEQ_NAME"},
			values:  [][]driver.Value{{"AppSchema", "seqOrderNo"}},
		}, nil
	}
	return &xuguStaticRows{
		columns: []string{"SCHEMA_NAME", "SEQ_NAME"},
	}, nil
}

type xuguSynonymSourceDriver struct{}

func (d *xuguSynonymSourceDriver) Open(name string) (driver.Conn, error) {
	return &xuguSynonymSourceConn{}, nil
}

type xuguSynonymSourceConn struct{}

func (c *xuguSynonymSourceConn) Prepare(query string) (driver.Stmt, error) {
	return nil, errors.New("not supported")
}
func (c *xuguSynonymSourceConn) Close() error              { return nil }
func (c *xuguSynonymSourceConn) Begin() (driver.Tx, error) { return nil, errors.New("not supported") }
func (c *xuguSynonymSourceConn) QueryContext(_ context.Context, query string, _ []driver.NamedValue) (driver.Rows, error) {
	upper := strings.ToUpper(query)
	if !strings.Contains(upper, "FROM ALL_SYNONYMS") || !strings.Contains(upper, "Y.IS_PUBLIC = FALSE") {
		return nil, fmt.Errorf("unexpected synonym source query: %s", query)
	}
	if strings.Contains(upper, "UPPER(") || !strings.Contains(query, "s.SCHEMA_NAME = 'SYSDBA'") || !strings.Contains(query, "y.SYNO_NAME = 'dbxSynonymReplayCase'") {
		return nil, fmt.Errorf("synonym resolution must prioritize exact catalog identifiers: %s", query)
	}
	return &xuguStaticRows{
		columns: []string{"SCHEMA_NAME", "SYNO_NAME", "TARGET_SCHEMA", "TARG_NAME", "IS_PUBLIC"},
		values:  [][]driver.Value{{"SYSDBA", "dbxSynonymReplayCase", "AppSchema", "tbUserProfile", false}},
	}, nil
}

type xuguPublicSynonymSourceDriver struct{}

func (d *xuguPublicSynonymSourceDriver) Open(name string) (driver.Conn, error) {
	return &xuguPublicSynonymSourceConn{}, nil
}

type xuguPublicSynonymSourceConn struct{}

func (c *xuguPublicSynonymSourceConn) Prepare(query string) (driver.Stmt, error) {
	return nil, errors.New("not supported")
}
func (c *xuguPublicSynonymSourceConn) Close() error { return nil }
func (c *xuguPublicSynonymSourceConn) Begin() (driver.Tx, error) {
	return nil, errors.New("not supported")
}
func (c *xuguPublicSynonymSourceConn) QueryContext(_ context.Context, query string, _ []driver.NamedValue) (driver.Rows, error) {
	upper := strings.ToUpper(query)
	if !strings.Contains(upper, "FROM ALL_SYNONYMS") || !strings.Contains(upper, "Y.IS_PUBLIC = TRUE") {
		return nil, fmt.Errorf("unexpected public synonym source query: %s", query)
	}
	if strings.Contains(upper, "S.SCHEMA_NAME =") || strings.Contains(upper, "UPPER(") || !strings.Contains(query, "y.SYNO_NAME = 'DbxPublicMixed'") {
		return nil, fmt.Errorf("public synonym resolution must use the global exact lookup: %s", query)
	}
	return &xuguStaticRows{
		columns: []string{"SCHEMA_NAME", "SYNO_NAME", "TARGET_SCHEMA", "TARG_NAME", "IS_PUBLIC"},
		values:  [][]driver.Value{{nil, "DbxPublicMixed", "SYSDBA", "SHOP_USERS", true}},
	}, nil
}

type xuguTableDDLDriver struct{}

func (d *xuguTableDDLDriver) Open(name string) (driver.Conn, error) {
	return &xuguTableDDLConn{scenario: name}, nil
}

type xuguTableDDLConn struct{ scenario string }

func (c *xuguTableDDLConn) Prepare(query string) (driver.Stmt, error) {
	return nil, errors.New("not supported")
}
func (c *xuguTableDDLConn) Close() error              { return nil }
func (c *xuguTableDDLConn) Begin() (driver.Tx, error) { return nil, errors.New("not supported") }
func (c *xuguTableDDLConn) QueryContext(_ context.Context, query string, _ []driver.NamedValue) (driver.Rows, error) {
	upper := strings.ToUpper(query)
	if c.scenario == "quoted composite foreign key" &&
		(!strings.Contains(query, "s.SCHEMA_NAME = 'Ap?p'") || !strings.Contains(query, "t.TABLE_NAME = 'Chi?ld'")) {
		return nil, fmt.Errorf("catalog query must preserve both quoted identifiers: %s", query)
	}
	if fragment, denied := strings.CutPrefix(c.scenario, "deny "); denied && strings.Contains(upper, fragment) {
		return nil, errors.New("permission denied")
	}
	constraintColumns := []string{"CONS_NAME", "CONS_TYPE", "DEFINE", "SCHEMA_NAME", "TABLE_NAME", "MATCH_TYPE", "UPDATE_ACTION", "DELETE_ACTION", "DEFERRABLE", "INITDEFERRED", "ENABLE", "VALID", "IS_SYS"}
	switch {
	case strings.Contains(upper, "D.ENABLE_ENCRY"):
		if c.scenario == "unknown encryption catalog denied" {
			return nil, errors.New("permission denied")
		}
		rows := &xuguStaticRows{columns: []string{"SCHEMA_NAME", "TABLE_NAME", "IS_ENCRY", "ENCRY_ID", "ENCRY_ID", "ENCRY_ID", "ENABLE_ENCRY"}}
		if c.scenario == "unknown encryption" {
			return rows, nil
		}
		row := []driver.Value{"APP", "CHILD", nil, int64(0), int64(0), int64(0), false}
		switch c.scenario {
		case "unknown encryption owner key unavailable":
			row[4] = nil
		case "unknown encryption table key set":
			row[3] = int64(2)
		case "unknown encryption owner key set":
			row[4] = int64(2)
		case "unknown encryption database key set":
			row[5] = int64(2)
		case "unknown encryption database enabled":
			row[6] = true
		case "unknown encryption different object":
			row[1] = "Child"
		case "unknown encryption changed table flag":
			row[2] = true
		case "quoted composite foreign key":
			row[0], row[1] = "Ap?p", "Chi?ld"
		}
		rows.values = [][]driver.Value{row}
		if c.scenario == "unknown encryption ambiguous catalog" {
			rows.values = append(rows.values, row)
		}
		return rows, nil
	case strings.Contains(upper, "SELECT S.SCHEMA_NAME, T.TABLE_NAME") && strings.Contains(upper, "FROM ALL_TABLES"):
		if c.scenario == "quoted composite foreign key" {
			return &xuguStaticRows{columns: []string{"SCHEMA_NAME", "TABLE_NAME"}, values: [][]driver.Value{{"Ap?p", "Chi?ld"}}}, nil
		}
		if c.scenario == "mixed case foreign key listing" {
			rows := &xuguStaticRows{columns: []string{"SCHEMA_NAME", "TABLE_NAME"}}
			if strings.Contains(query, "s.SCHEMA_NAME = 'App'") && strings.Contains(query, "t.TABLE_NAME = 'Child'") {
				rows.values = [][]driver.Value{{"App", "Child"}}
			}
			return rows, nil
		}
		return &xuguStaticRows{columns: []string{"SCHEMA_NAME", "TABLE_NAME"}, values: [][]driver.Value{{"APP", "CHILD"}}}, nil
	case strings.Contains(upper, "C.CONS_TYPE = 'P'"):
		return &xuguStaticRows{columns: []string{"DEFINE"}, values: [][]driver.Value{{`"ID"`}}}, nil
	case strings.Contains(upper, "SELECT C.CONS_NAME, C.CONS_TYPE"):
		constraints := [][]driver.Value{
			{"PK_CHILD", "P", `"ID"`, nil, nil, nil, nil, nil, false, false, true, true, false},
			{"UK_CHILD_ID", "U", `"ID"`, nil, nil, nil, nil, nil, false, false, true, true, false},
			{"UK_SYS_ID", "U", `"ID"`, nil, nil, nil, nil, nil, false, false, true, true, true},
		}
		switch c.scenario {
		case "missing primary key definition":
			constraints[0][2] = nil
		case "malformed unique definition":
			constraints[1][2] = `"ID",`
		case "malformed check definition":
			constraints = append(constraints, []driver.Value{"CK_CHILD", "C", `("ID" >= 0`, nil, nil, nil, nil, nil, nil, nil, true, true, nil})
		case "faithful catalog ddl":
			constraints = append(constraints,
				[]driver.Value{"CK_CHILD", "C", `("ID") >= (0) AND 'a,b)' = 'a,b)'`, nil, nil, nil, nil, nil, nil, nil, false, true, nil},
				[]driver.Value{"FK_REVERSE", "R", nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil})
		}
		if strings.Contains(upper, "C.CONS_TYPE <> 'F'") {
			return &xuguStaticRows{columns: constraintColumns, values: constraints}, nil
		}
		key := []driver.Value{"FK_CHILD_PARENT", "F", `("PARENT_ID")("ID")`, "APP", "PARENT", "U", "n", "c", false, false, true, true, false}
		switch c.scenario {
		case "mixed case foreign key listing":
			if !strings.Contains(query, "s.SCHEMA_NAME = 'App'") || !strings.Contains(query, "t.TABLE_NAME = 'Child'") {
				return &xuguStaticRows{columns: constraintColumns}, nil
			}
			key[3], key[4] = "App", "Parent"
		case "missing foreign key name":
			key[0] = nil
		case "missing foreign key schema":
			key[3] = nil
		case "missing foreign key table":
			key[4] = nil
		case "missing foreign key match":
			key[5] = nil
		case "missing foreign key update action":
			key[6] = nil
		case "missing foreign key delete action":
			key[7] = nil
		case "single foreign key column group":
			key[2] = `("PARENT_ID","ID")`
		case "unequal foreign key column groups":
			key[2] = `("PARENT_ID","ID")("ID")`
		case "missing foreign key column":
			key[2] = `("PARENT_ID",)("ID")`
		case "empty foreign key column name":
			key[2] = `("")("ID")`
		case "quoted composite foreign key":
			key[2] = `("列""值","a'b--")(ID,"ref,name")`
			key[3], key[4] = `pre?"APP`, `PA?RENT`
		}
		if strings.Contains(upper, "C.CONS_TYPE = 'F'") {
			return &xuguStaticRows{columns: constraintColumns, values: [][]driver.Value{key}}, nil
		}
		if c.scenario == "missing constraint type" {
			constraints = append(constraints, []driver.Value{"UNKNOWN", nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil})
		}
		return &xuguStaticRows{columns: constraintColumns, values: append(constraints, key)}, nil
	case strings.Contains(upper, "Q.MIN_VAL"):
		rows := &xuguStaticRows{columns: []string{"COL_NAME", "MIN_VAL", "STEP_VAL", "IS_SYS"}}
		if c.scenario == "missing identity sequence" {
			if strings.Contains(upper, "LEFT JOIN ALL_SEQUENCES") {
				rows.values = [][]driver.Value{{"ID", nil, nil, nil}}
			}
		} else {
			rows.values = [][]driver.Value{{"ID", int64(1), int64(1), true}}
		}
		return rows, nil
	case strings.Contains(upper, "FROM ALL_COLUMNS"):
		onNull := strings.Contains(upper, "C.ON_NULL")
		if c.scenario == "legacy columns" && onNull {
			return nil, errors.New("E10049: unknown column ON_NULL")
		}
		return xuguTableDDLCatalogColumns(c.scenario, onNull, strings.Contains(upper, "C.TIMESTAMP_T")), nil
	case strings.Contains(upper, "T.TEMP_TYPE"):
		if c.scenario == "missing table properties" {
			return &xuguStaticRows{columns: []string{"TEMP_TYPE"}}, nil
		}
		properties := []driver.Value{int64(0), false, int64(0), int64(0), int64(0), int64(0), nil, int64(0), int64(0), int64(0), int64(0), nil, nil}
		switch c.scenario {
		case "missing table partitions", "missing table subpartitions", "complete partition metadata",
			"offline partition", "unknown partition status":
			properties[4], properties[5], properties[6] = int64(1), int64(1), `"ID"`
			if c.scenario == "missing table subpartitions" {
				properties[9], properties[10], properties[11] = int64(2), int64(1), `"PARENT_ID"`
			}
			if c.scenario == "complete partition metadata" {
				properties[9], properties[10], properties[11] = int64(3), int64(2), `"PARENT_ID"`
			}
		case "faithful catalog ddl":
			properties[4], properties[5], properties[6] = int64(3), int64(2), `"ID"`
			properties[12] = "  raw table comment  "
		}
		columns := []string{"TEMP_TYPE", "ON_COMMIT_DEL", "PCTFREE", "COPY_NUM", "PARTI_TYPE", "PARTI_NUM", "PARTI_KEY", "AUTO_PARTI_TYPE", "AUTO_PARTI_SPAN", "SUBPARTI_TYPE", "SUBPARTI_NUM", "SUBPARTI_KEY", "COMMENTS"}
		if strings.Contains(upper, "T.TABLE_TYPE, T.FIELD_NUM") {
			tableKind, fields := int64(0), int64(2)
			var encrypted, policy, label, labelOption driver.Value = false, nil, nil, nil
			switch c.scenario {
			case "index-organized table":
				tableKind = 1
			case "missing visible column":
				fields = 3
			case "quoted composite foreign key":
				fields = 4
				encrypted = nil
			case "faithful catalog ddl":
				fields = 7
			case "encrypted table":
				encrypted = true
			case "row security policy":
				policy, label, labelOption = int64(1048578), int64(2), int64(0)
			case "hidden security marker":
				labelOption = int64(1)
			}
			if strings.HasPrefix(c.scenario, "unknown encryption") {
				encrypted = nil
			}
			properties = append(properties, tableKind, fields, encrypted, policy, label, labelOption)
			columns = append(columns, "TABLE_TYPE", "FIELD_NUM", "IS_ENCRY", "XLS_PID", "XLS_COL_NO", "XLS_COL_OPT")
		}
		return &xuguStaticRows{
			columns: columns,
			values:  [][]driver.Value{properties},
		}, nil
	case strings.Contains(upper, "FROM ALL_PARTIS"):
		rows := &xuguStaticRows{columns: []string{"PARTI_NO", "PARTI_NAME", "PARTI_VAL", "ONLINE", "PARTI_TYPE", "PARTI_KEY", "AUTO_PARTI_TYPE", "AUTO_PARTI_SPAN"}}
		switch c.scenario {
		case "missing table subpartitions", "complete partition metadata":
			rows.values = [][]driver.Value{{int64(1), "P1", "10", true, int64(1), `"ID"`, int64(0), int64(0)}}
		case "offline partition", "unknown partition status":
			var status driver.Value = false
			if c.scenario == "unknown partition status" {
				status = nil
			}
			rows.values = [][]driver.Value{{int64(1), "P1", "10", status, int64(1), `"ID"`, int64(0), int64(0)}}
		case "faithful catalog ddl":
			rows.values = [][]driver.Value{
				{int64(0), "PART1", "0", true, int64(3), `"ID"`, int64(0), int64(0)},
				{int64(1), "PART2", "1", true, int64(3), `"ID"`, int64(0), int64(0)},
			}
		}
		return rows, nil
	case strings.Contains(upper, "FROM ALL_SUBPARTIS"):
		return &xuguStaticRows{columns: []string{"SUBPARTI_NO", "SUBPARTI_NAME", "SUBPARTI_VAL", "SUBPARTI_TYPE", "SUBPARTI_KEY"}}, nil
	case strings.Contains(upper, "I.KEYS"):
		columns := []string{"INDEX_NAME", "KEYS", "IS_UNIQUE", "IS_PRIMARY", "INDEX_TYPE", "FILTER"}
		index := []driver.Value{"IDX_CHILD_PARENT", `"PARENT_ID"`, false, false, int64(0), nil}
		var filter, vocable, lexer driver.Value
		switch c.scenario {
		case "missing independent index keys":
			index[1] = nil
		case "missing index uniqueness":
			index[2] = nil
		case "full-text index filter":
			index[4], filter = int64(2), "TXT_FILTER"
		case "full-text index vocabulary":
			index[4], vocable = int64(2), "STOP_WORDS"
		case "full-text index lexer":
			index[4], lexer = int64(2), "TEXT_LEXER"
		}
		index[5] = filter
		indexes := [][]driver.Value{index}
		if c.scenario == "faithful catalog ddl" {
			indexes = append(indexes, []driver.Value{"PK_BACKING", `"ID"`, true, true, int64(0), nil},
				[]driver.Value{"UK_BACKING", `"ID"`, true, false, int64(0), nil})
		}
		if strings.Contains(upper, "I.VOCABLE") {
			if !strings.Contains(upper, `I."LEXER"`) {
				return nil, errors.New("Xugu 12.0 requires quoting the LEXER catalog column")
			}
			columns = append(columns, "VOCABLE", "LEXER", "WORD_LEN", "FIELD_NUM", "VALID")
			for i := range indexes {
				indexes[i] = append(indexes[i], vocable, lexer, int64(0), int64(1), int64(1))
			}
		}
		return &xuguStaticRows{columns: columns, values: indexes}, nil
	case strings.Contains(upper, "I.IS_LOCAL"):
		rows := &xuguStaticRows{columns: []string{"INDEX_NAME", "IS_LOCAL", "PARTI_TYPE", "PARTI_NUM", "PARTI_KEY", "SUBPARTI_TYPE", "SUBPARTI_NUM", "SUBPARTI_KEY"}}
		if c.scenario == "missing index attributes" {
			return rows, nil
		}
		index := []driver.Value{"IDX_CHILD_PARENT", false, int64(0), int64(0), nil, int64(0), int64(0), nil}
		switch c.scenario {
		case "missing index locality":
			index[1] = nil
		case "missing index partitions", "partial index partitions", "missing index subpartitions", "complete partition metadata":
			index[2], index[3], index[4] = int64(1), int64(1), `"PARENT_ID"`
			if c.scenario == "partial index partitions" {
				index[3] = int64(2)
			}
			if c.scenario == "missing index subpartitions" || c.scenario == "complete partition metadata" {
				index[5], index[6], index[7] = int64(2), int64(1), `"ID"`
			}
		case "faithful catalog ddl":
			index[1], index[2], index[3], index[4] = true, int64(3), int64(2), `"ID"`
		}
		rows.values = [][]driver.Value{index}
		if c.scenario == "faithful catalog ddl" {
			rows.values = append(rows.values,
				[]driver.Value{"PK_BACKING", true, int64(3), int64(2), `"ID"`, int64(0), int64(0), nil},
				[]driver.Value{"UK_BACKING", true, int64(3), int64(2), `"ID"`, int64(0), int64(0), nil})
		}
		return rows, nil
	case strings.Contains(upper, "FROM ALL_IDX_PARTIS"):
		rows := &xuguStaticRows{columns: []string{"INDEX_NAME", "PARTI_NO", "PARTI_NAME", "PARTI_VAL"}}
		switch c.scenario {
		case "partial index partitions", "missing index subpartitions", "complete partition metadata":
			rows.values = [][]driver.Value{{"IDX_CHILD_PARENT", int64(1), "I1", "10"}}
		}
		return rows, nil
	case strings.Contains(upper, "FROM ALL_IDX_SUBPARTIS"):
		rows := &xuguStaticRows{columns: []string{"INDEX_NAME", "SUBPARTI_NO", "SUBPARTI_NAME", "SUBPARTI_VAL"}}
		if c.scenario == "complete partition metadata" {
			rows.values = [][]driver.Value{{"IDX_CHILD_PARENT", int64(1), "IS1", "1"}}
		}
		return rows, nil
	default:
		return nil, fmt.Errorf("unexpected DDL catalog query: %s", query)
	}
}

func xuguTableDDLCatalogColumns(scenario string, onNull, strict bool) *xuguStaticRows {
	type column struct {
		name, dataType, timestamp string
		scale                     int64
		notNull, serial           bool
		hidden, deleted           bool
		comment, virtual          driver.Value
		collator                  driver.Value
		domain                    int64
	}
	catalog := []column{
		{name: "ID", dataType: "INTEGER", timestamp: "n", scale: -1, notNull: true, serial: true},
		{name: "PARENT_ID", dataType: "INTEGER", timestamp: "n", scale: -1},
	}
	switch scenario {
	case "quoted composite foreign key":
		catalog = append(catalog, column{name: `列"值`, dataType: "INTEGER", timestamp: "n", scale: -1},
			column{name: "a'b--", dataType: "INTEGER", timestamp: "n", scale: -1})
	case "faithful catalog ddl":
		catalog[0].comment = "  'raw column comment'  "
		catalog = append(catalog,
			column{name: "INSERTED_ON", dataType: "DATETIME", timestamp: "i", scale: 3},
			column{name: "UPDATED_ON", dataType: "DATETIME WITH TIME ZONE", timestamp: "u", scale: 0},
			column{name: "SPAN", dataType: "INTERVAL DAY TO SECOND", timestamp: "n", scale: 2*65536 + 3, comment: "  "},
			column{name: "HIDDEN", dataType: "ROWID", timestamp: "n", scale: -1, hidden: true},
			column{name: "DELETED", dataType: "INTEGER", timestamp: "n", scale: -1, deleted: true})
	case "virtual column":
		catalog[1].virtual = true
	case "domain column":
		catalog[1].domain = 47
	case "column collator":
		catalog[1].collator = "CUSTOM_COLLATOR"
	case "unknown interval precision":
		catalog[1].dataType, catalog[1].scale = "INTERVAL YEAR TO MONTH", 9*65536+2
	case "schema-qualified object type":
		catalog[1].dataType = "APP.TYPE_OBJECT"
	}
	columns := []string{"COL_NAME", "TYPE_NAME", "NOT_NULL", "DEF_VAL"}
	if onNull {
		columns = append(columns, "ON_NULL")
	}
	columns = append(columns, "COMMENTS", "SCALE", "VARYING")
	if strict {
		columns = append(columns, "COL_NO", "IS_HIDE", "DELETED", "IS_SERIAL", "TIMESTAMP_T", "COLLATOR", "DOMAIN_ID", "IS_VIRTUAL")
	}
	rows := &xuguStaticRows{columns: columns}
	for ordinal, item := range catalog {
		if item.hidden && !strict {
			continue
		}
		row := []driver.Value{item.name, item.dataType, item.notNull, nil}
		if onNull {
			row = append(row, int64(0))
		}
		row = append(row, item.comment, item.scale, false)
		if strict {
			row = append(row, int64(ordinal), item.hidden, item.deleted, item.serial, item.timestamp, item.collator, item.domain, item.virtual)
		}
		rows.values = append(rows.values, row)
	}
	return rows
}

func TestTableObjectSourceRequiresCompleteCatalogAccess(t *testing.T) {
	for _, scenario := range []string{
		"deny FROM ALL_TABLES", "deny FROM ALL_COLUMNS",
		"deny T.TEMP_TYPE", "missing table properties", "deny Q.MIN_VAL",
		"deny FROM ALL_CONSTRAINTS", "deny FROM ALL_PARTIS",
		"deny FROM ALL_SUBPARTIS", "deny I.KEYS", "deny I.IS_LOCAL",
		"deny FROM ALL_IDX_PARTIS", "deny FROM ALL_IDX_SUBPARTIS",
	} {
		t.Run(scenario, func(t *testing.T) {
			db, err := sql.Open("xugu-test-table-ddl", scenario)
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			s := newServer()
			s.db = db
			if result, err := s.getObjectSource("APP", "CHILD", "TABLE"); err == nil || result != nil {
				t.Fatalf("expected strict catalog failure, got %+v, %v", result, err)
			} else if !strings.Contains(err.Error(), "permission denied") && !strings.Contains(err.Error(), "table properties unavailable") {
				t.Fatalf("expected the catalog error, got: %v", err)
			}
		})
	}
}

func TestTableObjectSourceRequiresCompleteIdentityAndPartitionMetadata(t *testing.T) {
	for _, tc := range []struct{ scenario, wantError string }{
		{"missing identity sequence", "incomplete identity metadata"},
		{"missing table partitions", "incomplete partition metadata for table"},
		{"missing table subpartitions", "incomplete partition metadata for table"},
		{"missing index attributes", "incomplete index attributes"},
		{"missing index partitions", "incomplete partition metadata for index"},
		{"partial index partitions", "incomplete partition metadata for index"},
		{"missing index subpartitions", "incomplete partition metadata for index"},
	} {
		t.Run(tc.scenario, func(t *testing.T) {
			db, err := sql.Open("xugu-test-table-ddl", tc.scenario)
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			s := newServer()
			s.db = db
			if result, err := s.getObjectSource("APP", "CHILD", "TABLE"); result != nil || err == nil || !strings.Contains(err.Error(), tc.wantError) {
				t.Fatalf("expected %q, got %+v, %v", tc.wantError, result, err)
			}
			if ddl, err := s.buildTableDDL("APP", "CHILD"); err != nil || !strings.Contains(ddl, "CREATE TABLE") {
				t.Fatalf("ordinary DDL browsing must remain best-effort, got %s, %v", ddl, err)
			}
			if indexes, err := s.listIndexes("APP", "CHILD"); err != nil || len(indexes) != 1 {
				t.Fatalf("ordinary index browsing must remain best-effort, got %+v, %v", indexes, err)
			}
		})
	}
}

func TestTableObjectSourceRejectsCatalogDefinitionsItCannotPreserve(t *testing.T) {
	for _, tc := range []struct{ scenario, wantError string }{
		{"index-organized table", "cannot copy table kind 1"},
		{"encrypted table", "cannot copy encrypted Xugu table"},
		{"unknown encryption", "cannot confirm encryption state"},
		{"unknown encryption owner key unavailable", "cannot confirm encryption state"},
		{"unknown encryption table key set", "cannot confirm encryption state"},
		{"unknown encryption owner key set", "cannot confirm encryption state"},
		{"unknown encryption database key set", "cannot confirm encryption state"},
		{"unknown encryption database enabled", "cannot confirm encryption state"},
		{"unknown encryption different object", "cannot confirm encryption state"},
		{"unknown encryption changed table flag", "cannot confirm encryption state"},
		{"unknown encryption ambiguous catalog", "cannot confirm encryption state"},
		{"unknown encryption catalog denied", "permission denied"},
		{"row security policy", "row security or a security label column"},
		{"hidden security marker", "row security or a security label column"},
		{"offline partition", "cannot copy offline partition"},
		{"unknown partition status", "unknown online state for partition"},
		{"missing visible column", "incomplete column metadata"},
		{"virtual column", "cannot preserve virtual column"},
		{"domain column", "cannot preserve domain 47"},
		{"column collator", "cannot preserve collator"},
		{"unknown interval precision", "unsupported interval precision"},
		{"schema-qualified object type", "schema-qualified object type"},
		{"missing constraint type", `"" constraint metadata`},
		{"missing primary key definition", `"P" constraint metadata`},
		{"malformed unique definition", `"U" constraint metadata`},
		{"malformed check definition", `"C" constraint metadata`},
		{"missing independent index keys", "incomplete keys for index"},
		{"missing index uniqueness", "incomplete uniqueness, primary-key status or locality"},
		{"missing index locality", "incomplete uniqueness, primary-key status or locality"},
		{"full-text index filter", "cannot preserve full-text FILTER"},
		{"full-text index vocabulary", "cannot preserve full-text VOCABLE"},
		{"full-text index lexer", "cannot preserve full-text LEXER"},
	} {
		t.Run(tc.scenario, func(t *testing.T) {
			db, err := sql.Open("xugu-test-table-ddl", tc.scenario)
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			s := newServer()
			s.db = db
			if result, err := s.getObjectSource("APP", "CHILD", "TABLE"); result != nil || err == nil || !strings.Contains(err.Error(), tc.wantError) {
				t.Fatalf("expected %q, got %+v, %v", tc.wantError, result, err)
			}
			if ddl, err := s.buildTableDDL("APP", "CHILD"); err != nil || !strings.Contains(ddl, "CREATE TABLE") {
				t.Fatalf("ordinary DDL browsing must remain best-effort, got %s, %v", ddl, err)
			}
		})
	}
}

func TestTableObjectSourceProvesUnencryptedTableWhenCatalogFlagIsNull(t *testing.T) {
	db, err := sql.Open("xugu-test-table-ddl", "unknown encryption confirmed unencrypted")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s := newServer()
	s.db = db
	result, err := s.getObjectSource("APP", "CHILD", "TABLE")
	if err != nil {
		t.Fatal(err)
	}
	ddl := result["source"].(string)
	for _, fragment := range []string{`CREATE TABLE "APP"."CHILD"`, `FOREIGN KEY`, `CREATE INDEX "IDX_CHILD_PARENT"`} {
		if !strings.Contains(ddl, fragment) {
			t.Fatalf("missing %q from table DDL: %s", fragment, ddl)
		}
	}
}

func TestTableObjectSourceReplaysValidatedCatalogWithoutChangingSemantics(t *testing.T) {
	db, err := sql.Open("xugu-test-table-ddl", "faithful catalog ddl")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s := newServer()
	s.db = db
	result, err := s.getObjectSource("APP", "CHILD", "TABLE")
	if err != nil {
		t.Fatal(err)
	}
	ddl := result["source"].(string)
	for _, fragment := range []string{
		`"INSERTED_ON" TIMESTAMP(3)`,
		`"UPDATED_ON" TIMESTAMP(0) WITH TIME ZONE AUTO UPDATE`,
		`"SPAN" INTERVAL DAY(2) TO SECOND(3) COMMENT '  '`,
		`COMMENT '  ''raw column comment''  '`,
		`COMMENT '  raw table comment  '`,
		`CHECK (("ID") >= (0) AND 'a,b)' = 'a,b)')`,
		`DISABLE CONSTRAINT "CK_CHILD"`,
		`INDEXTYPE IS BTREE LOCAL`,
	} {
		if !strings.Contains(ddl, fragment) {
			t.Fatalf("missing %q from table DDL: %s", fragment, ddl)
		}
	}
	for _, omitted := range []string{`"HIDDEN"`, `"DELETED"`, `"FK_REVERSE"`, `"PK_BACKING"`, `"UK_BACKING"`} {
		if strings.Contains(ddl, omitted) {
			t.Fatalf("unexpected %q in table DDL: %s", omitted, ddl)
		}
	}
}

func TestTableObjectSourceReplaysCompletePartitionMetadata(t *testing.T) {
	db, err := sql.Open("xugu-test-table-ddl", "complete partition metadata")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s := newServer()
	s.db = db
	result, err := s.getObjectSource("APP", "CHILD", "TABLE")
	if err != nil {
		t.Fatal(err)
	}
	ddl := result["source"].(string)
	for _, fragment := range []string{
		`PARTITION BY RANGE ("ID") PARTITIONS (`,
		`SUBPARTITION BY HASH ("PARENT_ID") SUBPARTITIONS 2`,
		`GLOBAL PARTITION BY RANGE ("PARENT_ID") PARTITIONS (`,
		`SUBPARTITION BY LIST ("ID") SUBPARTITIONS (`,
	} {
		if !strings.Contains(ddl, fragment) {
			t.Fatalf("missing %q from table DDL: %s", fragment, ddl)
		}
	}
}

func TestTableObjectSourceRequiresCompleteForeignKeys(t *testing.T) {
	for _, scenario := range []string{
		"missing foreign key name", "missing foreign key schema", "missing foreign key table",
		"missing foreign key match", "missing foreign key update action", "missing foreign key delete action",
		"single foreign key column group", "unequal foreign key column groups",
		"missing foreign key column", "empty foreign key column name",
	} {
		t.Run(scenario, func(t *testing.T) {
			db, err := sql.Open("xugu-test-table-ddl", scenario)
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			s := newServer()
			s.db = db
			if result, err := s.getObjectSource("APP", "CHILD", "TABLE"); err == nil || result != nil ||
				!strings.Contains(err.Error(), "incomplete foreign key metadata for APP.CHILD") {
				t.Fatalf("expected incomplete foreign key metadata error, got %+v, %v", result, err)
			}
			if _, err := s.buildTableDDL("APP", "CHILD"); err != nil {
				t.Fatalf("ordinary DDL browsing must remain best-effort: %v", err)
			}
		})
	}
}

func TestTableObjectSourcePreservesQuotedCompositeForeignKey(t *testing.T) {
	db, err := sql.Open("xugu-test-table-ddl", "quoted composite foreign key")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s := newServer()
	s.db = db
	result, err := s.getObjectSource("Ap?p", "Chi?ld", "TABLE")
	if err != nil {
		t.Fatal(err)
	}
	ddl := result["source"].(string)
	want := `FOREIGN KEY ("列""值", "a'b--") REFERENCES "pre?""APP"."PA?RENT" ("ID", "ref,name")`
	if !strings.Contains(ddl, want) {
		t.Fatalf("missing %q from table DDL: %s", want, ddl)
	}
	targets := result["foreign_key_targets"].([]xuguForeignKeyTarget)
	wantTargets := []xuguForeignKeyTarget{{Schema: `pre?"APP`, Table: "PA?RENT", Columns: []string{"ID", "ref,name"}}}
	if !reflect.DeepEqual(targets, wantTargets) {
		t.Fatalf("unexpected dependency targets: %+v", targets)
	}
}

func TestListForeignKeysPreservesExactSchemaAndTableCase(t *testing.T) {
	db, err := sql.Open("xugu-test-table-ddl", "mixed case foreign key listing")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s := newServer()
	s.db = db
	keys, err := s.listForeignKeys("App", "Child")
	if err != nil || len(keys) != 1 || keys[0].RefSchema == nil || *keys[0].RefSchema != "App" || keys[0].RefTable != "Parent" {
		t.Fatalf("expected a mixed-case parent in the exact schema, got %+v, %v", keys, err)
	}
}

func TestTableObjectSourcePreservesExactIdentityAndSharedDDL(t *testing.T) {
	for _, scenario := range []string{"", "legacy columns"} {
		db, err := sql.Open("xugu-test-table-ddl", scenario)
		if err != nil {
			t.Fatal(err)
		}
		s := newServer()
		s.db = db
		result, err := s.getObjectSource("APP", "CHILD", "TABLE")
		if err != nil {
			t.Fatal(err)
		}
		if result["object_type"] != "TABLE" || result["schema"] != "APP" || result["name"] != "CHILD" {
			t.Fatalf("unexpected table identity: %+v", result)
		}
		ddl := result["source"].(string)
		for _, fragment := range []string{`CREATE TABLE "APP"."CHILD"`, "IDENTITY", "FK_CHILD_PARENT", `CREATE INDEX "IDX_CHILD_PARENT"`} {
			if !strings.Contains(ddl, fragment) {
				t.Fatalf("missing %q from table DDL: %s", fragment, ddl)
			}
		}
		if _, err := s.getObjectSource("APP", "Child", "TABLE"); err == nil {
			t.Fatal("a case-folded table response must be rejected")
		}
		db.Close()
	}
}

type xuguRecordingDriver struct{}

var xuguRecordingState struct {
	sync.Mutex
	sql string
}

func resetXuguRecordingDriver() {
	xuguRecordingState.Lock()
	xuguRecordingState.sql = ""
	xuguRecordingState.Unlock()
}

func recordedXuguSQL() string {
	xuguRecordingState.Lock()
	defer xuguRecordingState.Unlock()
	return xuguRecordingState.sql
}

func (d *xuguRecordingDriver) Open(name string) (driver.Conn, error) {
	return &xuguRecordingConn{}, nil
}

type xuguRecordingConn struct{}

func (c *xuguRecordingConn) Prepare(query string) (driver.Stmt, error) {
	return nil, errors.New("not supported")
}
func (c *xuguRecordingConn) Close() error              { return nil }
func (c *xuguRecordingConn) Begin() (driver.Tx, error) { return nil, errors.New("not supported") }
func (c *xuguRecordingConn) ExecContext(_ context.Context, query string, _ []driver.NamedValue) (driver.Result, error) {
	xuguRecordingState.Lock()
	xuguRecordingState.sql = query
	xuguRecordingState.Unlock()
	return driver.ResultNoRows, nil
}

type xuguTableObjectsDriver struct{}

func (d *xuguTableObjectsDriver) Open(name string) (driver.Conn, error) {
	return &xuguTableObjectsConn{}, nil
}

type xuguTableObjectsConn struct{}

func (c *xuguTableObjectsConn) Prepare(query string) (driver.Stmt, error) {
	return nil, errors.New("not supported")
}
func (c *xuguTableObjectsConn) Close() error              { return nil }
func (c *xuguTableObjectsConn) Begin() (driver.Tx, error) { return nil, errors.New("not supported") }
func (c *xuguTableObjectsConn) QueryContext(_ context.Context, query string, _ []driver.NamedValue) (driver.Rows, error) {
	switch upper := strings.ToUpper(query); {
	case strings.Contains(upper, "FROM ALL_CONSTRAINTS"):
		if !strings.Contains(upper, "C.CONS_TYPE <> 'F'") {
			return nil, errors.New("generic constraints query must exclude foreign keys")
		}
		return &xuguStaticRows{
			columns: []string{"CONS_NAME", "CONS_TYPE", "DEFINE", "SCHEMA_NAME", "TABLE_NAME", "MATCH_TYPE", "UPDATE_ACTION", "DELETE_ACTION", "DEFERRABLE", "INITDEFERRED", "ENABLE", "VALID", "IS_SYS"},
			values:  [][]driver.Value{{"PK_ORDERS", "P", `("ORDER_ID")`, nil, nil, nil, nil, nil, false, false, true, true, false}},
		}, nil
	case strings.Contains(upper, "FROM ALL_PARTIS"):
		return &xuguStaticRows{
			columns: []string{"PARTI_NO", "PARTI_NAME", "PARTI_VAL", "ONLINE", "PARTI_TYPE", "PARTI_KEY", "AUTO_PARTI_TYPE", "AUTO_PARTI_SPAN"},
			values:  [][]driver.Value{{int64(1), "P_2025", "'2026-01-01'", true, int64(1), `"ORDER_TIME"`, int64(0), int64(0)}},
		}, nil
	case strings.Contains(upper, "FROM ALL_SUBPARTIS"):
		return &xuguStaticRows{
			columns: []string{"SUBPARTI_NO", "SUBPARTI_NAME", "SUBPARTI_VAL", "SUBPARTI_TYPE", "SUBPARTI_KEY"},
			values:  [][]driver.Value{{int64(1), "SP_PENDING", "'10'", int64(2), `"ORDER_STATUS"`}},
		}, nil
	default:
		return nil, fmt.Errorf("unexpected query: %s", query)
	}
}

type xuguTriggerDetailsDriver struct{}

func (d *xuguTriggerDetailsDriver) Open(name string) (driver.Conn, error) {
	return &xuguTriggerDetailsConn{}, nil
}

type xuguTriggerDetailsConn struct{}

func (c *xuguTriggerDetailsConn) Prepare(query string) (driver.Stmt, error) {
	return nil, errors.New("not supported")
}
func (c *xuguTriggerDetailsConn) Close() error              { return nil }
func (c *xuguTriggerDetailsConn) Begin() (driver.Tx, error) { return nil, errors.New("not supported") }
func (c *xuguTriggerDetailsConn) QueryContext(_ context.Context, query string, _ []driver.NamedValue) (driver.Rows, error) {
	upper := strings.ToUpper(query)
	if !strings.Contains(upper, "FROM ALL_TRIGGERS") || !strings.Contains(upper, "CURRENT_DB_ID") {
		return nil, fmt.Errorf("unexpected trigger details query: %s", query)
	}
	for _, column := range []string{"TRIG_TYPE", "TRIG_COND", "LANGUAGE", "ENABLE", "VALID", "COMMENTS", "CREATE_TIME"} {
		if !strings.Contains(upper, column) {
			return nil, fmt.Errorf("trigger details query omits %s: %s", column, query)
		}
	}
	if strings.Contains(upper, "JOIN ALL_TABLES") {
		return &xuguStaticRows{
			columns: []string{"TRIG_NAME", "TRIG_EVENT", "TRIG_TIME", "TRIG_TYPE", "TRIG_COND", "LANGUAGE", "ENABLE", "VALID", "COMMENTS", "CREATE_TIME"},
			values: [][]driver.Value{
				{"TR_EVENTS_ROW", int64(3), int64(1), int64(1), "NEW_VALUE >= 0", "PL/SQL", true, true, "row audit trigger", "2026-08-10 09:30:00"},
				{"TR_EVENTS_STATEMENT", int64(4), int64(4), int64(2), nil, "PL/SQL", false, false, nil, nil},
			},
		}, nil
	}
	return &xuguStaticRows{
		columns: []string{"OBJECT_NAME", "OBJECT_TYPE", "COMMENTS", "VALID", "TRIG_EVENT", "TRIG_TIME", "TRIG_TYPE", "TRIG_COND", "LANGUAGE", "ENABLE", "CREATE_TIME"},
		values: [][]driver.Value{
			{"TR_EVENTS_ROW", "TRIGGER", "row audit trigger", true, int64(3), int64(1), int64(1), "NEW_VALUE >= 0", "PL/SQL", true, "2026-08-10 09:30:00"},
			{"TR_EVENTS_STATEMENT", "TRIGGER", nil, false, int64(4), int64(4), int64(2), nil, "PL/SQL", false, nil},
		},
	}, nil
}

type xuguLegacyColumnsDriver struct{}

func (d *xuguLegacyColumnsDriver) Open(name string) (driver.Conn, error) {
	return &xuguLegacyColumnsConn{}, nil
}

type xuguLegacyColumnsConn struct{}

func (c *xuguLegacyColumnsConn) Prepare(query string) (driver.Stmt, error) {
	return nil, errors.New("not supported")
}
func (c *xuguLegacyColumnsConn) Close() error              { return nil }
func (c *xuguLegacyColumnsConn) Begin() (driver.Tx, error) { return nil, errors.New("not supported") }
func (c *xuguLegacyColumnsConn) QueryContext(_ context.Context, query string, _ []driver.NamedValue) (driver.Rows, error) {
	upper := strings.ToUpper(query)
	switch {
	case strings.Contains(upper, "SELECT S.SCHEMA_NAME, T.TABLE_NAME") && strings.Contains(upper, "FROM ALL_TABLES"):
		return &xuguStaticRows{columns: []string{"SCHEMA_NAME", "TABLE_NAME"}, values: [][]driver.Value{{"SYSDBA", "PRODUCTS"}}}, nil
	case strings.Contains(upper, "ALL_CONSTRAINTS"):
		return &xuguStaticRows{columns: []string{"DEFINE"}, values: [][]driver.Value{{`PRIMARY KEY ("PRODUCT_ID")`}}}, nil
	case strings.Contains(upper, "ON_NULL"):
		return nil, errors.New("[E10049 L2 C57] 字段变量或函数\"C\".\"ON_NULL\"不存在\x00")
	case strings.Contains(upper, "ALL_COLUMNS"):
		return &xuguStaticRows{
			columns: []string{"COL_NAME", "TYPE_NAME", "NOT_NULL", "DEF_VAL", "COMMENTS", "SCALE", "VARYING"},
			values:  [][]driver.Value{{"PRODUCT_ID", "INTEGER", true, nil, nil, int64(-1), false}},
		}, nil
	default:
		return nil, fmt.Errorf("unexpected query: %s", query)
	}
}

type xuguStaticRows struct {
	columns []string
	values  [][]driver.Value
	index   int
}

func (r *xuguStaticRows) Columns() []string { return r.columns }
func (r *xuguStaticRows) Close() error      { return nil }
func (r *xuguStaticRows) Next(dest []driver.Value) error {
	if r.index >= len(r.values) {
		return io.EOF
	}
	copy(dest, r.values[r.index])
	r.index++
	return nil
}

var xuguBlockingUnblock chan struct{}

// resetXuguBlockingDriver creates a fresh unblock channel for the blocking
// driver. Call before each test that uses "xugu-test-blocking".
func resetXuguBlockingDriver() {
	xuguBlockingUnblock = make(chan struct{})
}

type xuguBlockingDriver struct{}

func (d *xuguBlockingDriver) Open(name string) (driver.Conn, error) {
	return &xuguBlockingConn{}, nil
}

type xuguBlockingConn struct{}

func (c *xuguBlockingConn) Prepare(query string) (driver.Stmt, error) {
	return &xuguBlockingStmt{}, nil
}
func (c *xuguBlockingConn) Close() error              { return nil }
func (c *xuguBlockingConn) Begin() (driver.Tx, error) { return nil, errors.New("not supported") }

type xuguBlockingStmt struct{}

func (s *xuguBlockingStmt) Close() error  { return nil }
func (s *xuguBlockingStmt) NumInput() int { return -1 }
func (s *xuguBlockingStmt) Exec(args []driver.Value) (driver.Result, error) {
	<-xuguBlockingUnblock
	return nil, errors.New("killed")
}
func (s *xuguBlockingStmt) Query(args []driver.Value) (driver.Rows, error) {
	<-xuguBlockingUnblock
	return nil, errors.New("killed")
}

type xuguFastDriver struct{}

func (d *xuguFastDriver) Open(name string) (driver.Conn, error) {
	return &xuguFastConn{}, nil
}

type xuguFastConn struct{}

func (c *xuguFastConn) Prepare(query string) (driver.Stmt, error) {
	return &xuguFastStmt{}, nil
}
func (c *xuguFastConn) Close() error              { return nil }
func (c *xuguFastConn) Begin() (driver.Tx, error) { return nil, errors.New("not supported") }

type xuguFastStmt struct{}

func (s *xuguFastStmt) Close() error  { return nil }
func (s *xuguFastStmt) NumInput() int { return -1 }
func (s *xuguFastStmt) Exec(args []driver.Value) (driver.Result, error) {
	return driver.ResultNoRows, nil
}
func (s *xuguFastStmt) Query(args []driver.Value) (driver.Rows, error) {
	return &xuguFastRows{}, nil
}

type xuguFastRows struct {
	pos    int
	closed bool
}

func (r *xuguFastRows) Columns() []string { return []string{"id"} }
func (r *xuguFastRows) Close() error      { r.closed = true; return nil }
func (r *xuguFastRows) Next(dest []driver.Value) error {
	if r.pos >= 3 || r.closed {
		return io.EOF
	}
	dest[0] = int64(r.pos + 1)
	r.pos++
	return nil
}

// -- timeout tests --

func TestXuguWatchdogFiresKillAndCancel(t *testing.T) {
	s := newServer()
	killCh := make(chan struct{})
	s.killSession = func() { close(killCh) }

	ctx, cancel := s.beginActiveOperationWithTimeout(0)
	cancel() // clean up the initial call

	ctx, cancel = s.beginActiveOperationWithTimeout(1)
	defer func() {
		s.activeCancelMu.Lock()
		if s.activeTimer != nil {
			s.activeTimer.Stop()
		}
		s.activeCancelMu.Unlock()
		cancel()
	}()

	select {
	case <-ctx.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("watchdog timer did not fire within 2 seconds")
	}

	select {
	case <-killCh:
	case <-time.After(time.Second):
		t.Fatal("killSession was not called after watchdog cancellation")
	}
}

func TestXuguNoWatchdogWhenTimeoutZero(t *testing.T) {
	s := newServer()
	var killed bool
	var killMu sync.Mutex
	s.killSession = func() {
		killMu.Lock()
		killed = true
		killMu.Unlock()
	}

	ctx, cancel := s.beginActiveOperationWithTimeout(0)
	defer cancel()

	s.activeCancelMu.Lock()
	hasTimer := s.activeTimer != nil
	timedOut := s.activeTimedOut
	s.activeCancelMu.Unlock()

	if hasTimer {
		t.Fatal("timer should not be created when timeoutSecs=0")
	}
	if timedOut {
		t.Fatal("activeTimedOut should be false when timeoutSecs=0")
	}

	select {
	case <-ctx.Done():
		t.Fatal("context should not be cancelled when timeoutSecs=0")
	default:
	}

	killMu.Lock()
	if killed {
		t.Fatal("killSession should not be called when timeoutSecs=0")
	}
	killMu.Unlock()
}

func TestXuguCursorSurvivesDeadlineWindow(t *testing.T) {
	s := newServer()
	var killed bool
	var killMu sync.Mutex
	s.killSession = func() {
		killMu.Lock()
		killed = true
		killMu.Unlock()
	}

	db, err := sql.Open("xugu-test-fast", "dsn")
	if err != nil {
		t.Fatal(err)
	}
	s.db = db
	s.cancelDB = db

	rows, err := s.queryRowsWithTimeout("SELECT id FROM test", nil, 1)
	if err != nil {
		t.Fatalf("queryRowsWithTimeout failed: %v", err)
	}
	defer s.closeRows(rows)

	s.activeCancelMu.Lock()
	timerStopped := s.activeTimer == nil
	s.activeCancelMu.Unlock()
	if !timerStopped {
		t.Fatal("timer should be stopped after QueryContext returns")
	}

	time.Sleep(1200 * time.Millisecond)

	// Read all rows to verify cursor survived the deadline window.
	cols, _ := rows.Columns()
	values := make([]any, len(cols))
	for i := range values {
		values[i] = new(any)
	}
	rowCount := 0
	for rows.Next() {
		rowCount++
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("cursor was killed by deadline: %v", err)
	}
	if rowCount != 3 {
		t.Fatalf("expected 3 rows, got %d", rowCount)
	}

	killMu.Lock()
	if killed {
		t.Fatal("killSession should not be called when query completes normally")
	}
	killMu.Unlock()
}

func TestXuguWatchdogCallsKillOnBlockingQuery(t *testing.T) {
	resetXuguBlockingDriver()

	s := newServer()
	killCh := make(chan struct{})
	s.killSession = func() { close(killCh) }

	db, err := sql.Open("xugu-test-blocking", "dsn")
	if err != nil {
		t.Fatal(err)
	}
	s.db = db
	s.cancelDB = db

	errCh := make(chan error, 1)
	go func() {
		_, err := s.queryRowsWithTimeout("SELECT 1", nil, 1)
		errCh <- err
	}()

	select {
	case <-killCh:
		// kill was called as expected
	case <-time.After(3 * time.Second):
		t.Fatal("killSession was not called within timeout window")
	}

	// Unblock the fake driver so queryRowsWithTimeout can return.
	close(xuguBlockingUnblock)

	select {
	case err := <-errCh:
		if !errors.Is(err, errXuguOperationTimeout) || !strings.Contains(err.Error(), "killed") {
			t.Fatalf("expected recorded timeout preserving the driver error, got: %v", err)
		}
		rpcErr := classifyRPCError("execute_query", "watchdog-query", err)
		if rpcErr.Data.Category != "timeout" || rpcErr.Data.SessionDisposition != "quarantine" {
			t.Fatalf("unexpected query timeout contract: %+v", rpcErr.Data)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("query did not return after unblocking driver")
	}
}

func TestXuguWatchdogClassifiesBlockingExecAsTimeout(t *testing.T) {
	resetXuguBlockingDriver()
	s := newServer()
	killCh := make(chan struct{})
	s.killSession = func() { close(killCh) }
	db, err := sql.Open("xugu-test-blocking", "dsn")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s.db = db

	errCh := make(chan error, 1)
	go func() {
		_, err := s.executeQuery(queryOptions{SQL: "UPDATE DBX_TIMEOUT_TEST SET VALUE = 1", TimeoutSecs: 1})
		errCh <- err
	}()

	select {
	case <-killCh:
	case <-time.After(3 * time.Second):
		t.Fatal("killSession was not called for the blocking exec")
	}
	close(xuguBlockingUnblock)

	select {
	case err := <-errCh:
		if !errors.Is(err, errXuguOperationTimeout) || !strings.Contains(err.Error(), "killed") {
			t.Fatalf("expected recorded exec timeout preserving the driver error, got: %v", err)
		}
		rpcErr := classifyRPCError("execute_query", "watchdog-exec", err)
		if rpcErr.Data.Category != "timeout" || rpcErr.Data.SessionDisposition != "quarantine" {
			t.Fatalf("unexpected exec timeout contract: %+v", rpcErr.Data)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("exec did not return after unblocking driver")
	}
}

func TestXuguExplicitCancelClassifiesBlockingQueryAndExec(t *testing.T) {
	for _, test := range []struct {
		name string
		run  func(*server) error
	}{
		{
			name: "query",
			run: func(s *server) error {
				rows, err := s.queryRowsWithTimeout("SELECT 1", nil, 0)
				if rows != nil {
					_ = rows.Close()
				}
				return err
			},
		},
		{
			name: "exec",
			run: func(s *server) error {
				_, err := s.executeQuery(queryOptions{SQL: "UPDATE DBX_CANCEL_TEST SET VALUE = 1"})
				return err
			},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			resetXuguBlockingDriver()
			s := newServer()
			killCh := make(chan struct{})
			s.killSession = func() { close(killCh) }
			db, err := sql.Open("xugu-test-blocking", "dsn")
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			s.db = db

			errCh := make(chan error, 1)
			go func() { errCh <- test.run(s) }()
			waitForXuguActiveOperation(t, s)
			s.cancelActiveQuery()
			select {
			case <-killCh:
			case <-time.After(time.Second):
				t.Fatal("killSession was not called for explicit cancellation")
			}
			close(xuguBlockingUnblock)

			select {
			case err := <-errCh:
				if !errors.Is(err, errXuguOperationCanceled) || !strings.Contains(err.Error(), "killed") {
					t.Fatalf("expected recorded cancellation preserving the driver error, got: %v", err)
				}
				rpcErr := classifyRPCError("execute_query", "explicit-cancel", err)
				if rpcErr.Data.Category != "canceled" || rpcErr.Data.SessionDisposition != "quarantine" {
					t.Fatalf("unexpected cancellation contract: %+v", rpcErr.Data)
				}
			case <-time.After(3 * time.Second):
				t.Fatal("operation did not return after explicit cancellation")
			}
		})
	}
}

func TestXuguExplicitCancelWinsWatchdogRace(t *testing.T) {
	resetXuguBlockingDriver()
	s := newServer()
	var killMu sync.Mutex
	killCount := 0
	s.killSession = func() {
		killMu.Lock()
		killCount++
		killMu.Unlock()
	}
	db, err := sql.Open("xugu-test-blocking", "dsn")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s.db = db

	errCh := make(chan error, 1)
	go func() {
		_, err := s.queryRowsWithTimeout("SELECT 1", nil, 1)
		errCh <- err
	}()
	waitForXuguActiveOperation(t, s)
	s.cancelActiveQuery()

	// Keep the driver blocked beyond the original watchdog deadline. The
	// explicit cancel happened first, so the timer must not fire or relabel it.
	time.Sleep(1200 * time.Millisecond)
	killMu.Lock()
	gotKillCount := killCount
	killMu.Unlock()
	if gotKillCount != 1 {
		t.Fatalf("expected exactly one kill from explicit cancel, got %d", gotKillCount)
	}
	close(xuguBlockingUnblock)

	select {
	case err := <-errCh:
		if !errors.Is(err, errXuguOperationCanceled) || errors.Is(err, errXuguOperationTimeout) {
			t.Fatalf("explicit cancel was relabeled after its watchdog deadline: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("query did not return after unblocking driver")
	}
}

func waitForXuguActiveOperation(t *testing.T, s *server) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		s.activeCancelMu.Lock()
		active := s.activeCancel != nil
		s.activeCancelMu.Unlock()
		if active {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("operation did not become active")
}

func TestNormalizeValueWithTypeFormatsXuguWritableTemporals(t *testing.T) {
	// XuguDB rejects the ISO "T"/"Z" literal that RFC3339Nano produces
	// (E19138 时间值常数错误), so temporal values must round-trip as a
	// space-separated wall-clock string. See issue #8110.
	loc := time.FixedZone("CST", 8*3600)
	instant := time.Date(2026, 6, 1, 19, 42, 21, 17_000_000, loc)

	cases := []struct {
		name       string
		columnType string
		expected   string
	}{
		{name: "datetime", columnType: "DATETIME", expected: "2026-06-01 19:42:21.017"},
		{name: "timestamp", columnType: "TIMESTAMP", expected: "2026-06-01 19:42:21.017"},
		{name: "date", columnType: "DATE", expected: "2026-06-01 19:42:21.017"},
		{name: "unknown type falls back to timezone-less", columnType: "", expected: "2026-06-01 19:42:21.017"},
		{name: "datetime with time zone keeps offset", columnType: "DATETIME WITH TIME ZONE", expected: "2026-06-01 19:42:21.017 +08:00"},
		{name: "timestamp with time zone keeps offset", columnType: "TIMESTAMP(6) WITH TIME ZONE", expected: "2026-06-01 19:42:21.017 +08:00"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := normalizeValueWithType(instant, tc.columnType)
			if got != tc.expected {
				t.Fatalf("normalizeValueWithType(%q) = %q, want %q", tc.columnType, got, tc.expected)
			}
			if str, ok := got.(string); ok && strings.ContainsAny(str, "TZ") {
				t.Fatalf("formatted temporal %q still contains an ISO T/Z literal Xugu rejects", str)
			}
		})
	}
}
