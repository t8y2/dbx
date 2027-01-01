package main

import (
	"encoding/json"
	"strings"
	"testing"
	"unsafe"
)

// sessionCore answers every run with the same aftermath and keeps what it was asked.
func sessionCore(after string, asked *[]string) *coreSession {
	return &coreSession{
		callMethod: func(_ uintptr, method, params string, size *uintptr) unsafe.Pointer {
			result := "{}"
			switch method {
			case "query.run":
				result = `{"statements":[{"sql":"update t"}],` + after + `}`
				var where place
				_ = json.Unmarshal([]byte(params), &where)
				in, _ := json.Marshal(where.Transaction)
				*asked = append(*asked, "run in "+string(in))
			case "transaction.end", "query.leave":
				*asked = append(*asked, method+" "+params)
			}
			reply := []byte(`{"result":` + result + `}`)
			*size = uintptr(len(reply))
			return unsafe.Pointer(&reply[0])
		},
		freeReply: func(unsafe.Pointer) {},
	}
}

func TestATransactionIsKeptBetweenRunsAndEndsOnce(t *testing.T) {
	var asked []string
	w := testWorkspace()
	w.core = sessionCore(`"transaction":{"id":"t1","dirty":true}`, &asked)
	tab := w.openQuery("q", target{ConnectionID: "a", Database: "shop"}, "")
	tab.follow()
	tab.setManual(true)
	run := func() {
		tab.execute("update t")
		w.settle()
	}
	run()
	run()
	if !tab.uncommitted() {
		t.Error("there is nothing to commit")
	}
	tab.endTransaction(true)
	w.settle()
	if tab.uncommitted() || tab.busy {
		t.Error("the transaction did not end")
	}
	want := `run in {"dirty":false}|run in {"id":"t1","dirty":true}|transaction.end {"commit":true,"id":"t1"}`
	if got := strings.Join(asked, "|"); got != want {
		t.Errorf("asked %s\nwant  %s", got, want)
	}

	// Another database is another connection: what was not committed is rolled back.
	run()
	asked = nil
	tab.at.Database = "other"
	tab.follow()
	w.settle()
	if got := strings.Join(asked, "|"); !strings.Contains(got, `{"commit":false,"id":"t1"}`) || !strings.Contains(got, "query.leave") || tab.uncommitted() {
		t.Errorf("asked %s", got)
	}
}

func TestATransactionThatBeganForAClosedTabIsRolledBack(t *testing.T) {
	var asked []string
	w := testWorkspace()
	w.core = sessionCore(`"transaction":{"id":"t2","dirty":true}`, &asked)
	tab := w.openQuery("q", target{ConnectionID: "a", Database: "shop"}, "")
	tab.follow()
	tab.setManual(true)
	tab.execute("update t")
	w.removeTab(tab)
	w.settle()
	if got := strings.Join(asked, "|"); !strings.Contains(got, `{"commit":false,"id":"t2"}`) {
		t.Errorf("asked %s", got)
	}
}

func TestAMySQLConnectionGoesAlongToAnotherDatabaseUnlessTheUserEndsItsTransactions(t *testing.T) {
	var asked []string
	w := testWorkspace()
	w.core = sessionCore(`"open":true`, &asked)
	w.connections = append(w.connections, connection{ID: "m", DatabaseType: "mysql"})
	tab := w.openQuery("q", target{ConnectionID: "m", Database: "shop"}, "")
	tab.follow()
	tab.execute("begin")
	w.settle()
	client := tab.client()
	tab.at.Database = "other"
	tab.follow()
	w.settle()
	if tab.client() != client || !tab.uncommitted() || !tab.inSession(tab.at) {
		t.Error("the connection did not go along")
	}
	tab.setManual(true)
	tab.at.Database = "shop"
	tab.follow()
	if tab.client() == client {
		t.Error("a manual transaction kept its connection")
	}
}

func TestAResultAfterUSEBelongsToTheDatabaseItRanIn(t *testing.T) {
	w := testWorkspace()
	tab := w.openQuery("q", target{ConnectionID: "a", Database: "shop"}, "")
	tab.results.show(tab.at, "use other; select 1", queryPageReply{Databases: []string{"", "other"},
		Statements: []statementRun{{SQL: "use other"}, {SQL: "select 1"}}})
	if got := []string{tab.results.results[0].at.Database, tab.results.results[1].at.Database}; got[0] != "shop" || got[1] != "other" {
		t.Errorf("the results are of %q", got)
	}
}
