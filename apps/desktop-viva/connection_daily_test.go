package main

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

func TestAConnectionHasNoNullLists(t *testing.T) {
	config, err := decodeConfig(json.RawMessage(`{"db_type":"mysql","name":"a"}`))
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(connectionDraft{Config: config})
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"transport_layers", "jdbc_driver_paths", "agent_java_options", "production_databases"} {
		if !strings.Contains(string(data), `"`+name+`":[]`) {
			t.Errorf("%s is no empty list in %s", name, data)
		}
	}
}

func TestConnectionsThatTookTooLong(t *testing.T) {
	for message, want := range map[string]bool{
		"PostgreSQL connection failed: Timeout occurred while creating a new object": true,
		"SSH layer 1 failed: SSH connection timed out (5s)":                          true,
		"timed out during the handshake":                                             true,
		"Pool checkout: connection timed out":                                        false,
		"Query timed out after 30 s":                                                 false,
		"Access denied for user 'root'":                                              false,
	} {
		if connectionTimedOut(message) != want {
			t.Errorf("%q counts as a connection that took too long: %v", message, !want)
		}
	}
}

// The press of a click has already moved the selection when the click arrives.
func TestClicksThatSelectSeveralConnections(t *testing.T) {
	nodes := make([]*treeNode, 4)
	s := &sidebar{}
	for i, id := range []string{"a", "b", "c", "d"} {
		nodes[i] = &treeNode{kind: connectionNode, at: target{ConnectionID: id}}
		s.rows = append(s.rows, treeRow{node: nodes[i]})
	}
	click := func(i int, keys gfx.Modifiers) {
		if s.selected != nodes[i] {
			s.picks.pressed, s.picks.before = nodes[i], s.selected
		}
		s.selected = nodes[i]
		s.pickWith(keys, nodes[i])
	}
	expect := func(when string, want ...string) {
		t.Helper()
		var got []string
		for _, n := range nodes {
			if s.picks.ids[n.at.ConnectionID] {
				got = append(got, n.at.ConnectionID)
			}
		}
		if !slices.Equal(got, want) {
			t.Errorf("%s: %v are selected, want %v", when, got, want)
		}
	}
	click(1, ui.Primary)
	expect("one with the key", "b")
	click(3, ui.Primary)
	expect("another with the key", "b", "d")
	click(1, ui.Primary)
	expect("the first once more", "d")
	s.picks.clear()
	s.selected = nodes[0]
	click(2, gfx.ModifierShift)
	expect("up to the third", "a", "b", "c")
}

func TestAllTablesAtOnce(t *testing.T) {
	core, tree := newFakeTree()
	tree.follow([]connection{{ID: "c", Name: "Server", DatabaseType: "postgres", LoadsAll: true}})
	core.answers["tree.objects dbx.journey.TABLE"] = `{"objects":[{"name":"a","kind":"TABLE"}],"nextOffset":1000}`
	core.answers["tree.objects dbx.journey.TABLE+1000"] = `{"objects":[{"name":"b","kind":"TABLE"}],"nextOffset":2000}`
	core.answers["tree.objects dbx.journey.TABLE+2000"] = `{"objects":[{"name":"c","kind":"TABLE"}]}`
	tables := openPath(core, tree, "dbx", "journey", "Tables")
	if len(tables.children) != 3 || tables.children[2].label != "c" {
		t.Errorf("the tables are %v", tables.children)
	}
}

func TestAFailedConnectionIsTold(t *testing.T) {
	core, tree := newFakeTree()
	delete(core.answers, "tree.databases")
	var told string
	tree.failed = func(n *treeNode, err error) { told = n.at.ConnectionID + ": " + err.Error() }
	tree.open(tree.roots[0], nil)
	core.deliver()
	if !strings.HasPrefix(told, "c: no answer to tree.databases") {
		t.Errorf("told %q", told)
	}
}

func TestWatermarks(t *testing.T) {
	production := connection{Name: " Orders "}
	production.Production = true
	if mark := production.watermark("db"); mark == nil || mark.text != "PROD" || mark.size != 0 {
		t.Errorf("the mark of a production database is %+v", mark)
	}
	production.Watermark = `{"mode":"off"}`
	if mark := production.watermark("db"); mark != nil {
		t.Errorf("a mark that is off is %+v", mark)
	}
	other := connection{Name: " Orders "}
	if mark := other.watermark("db"); mark != nil {
		t.Errorf("the mark of another database is %+v", mark)
	}
	other.Watermark = `{"mode":"custom","font_size":500,"color":"red"}`
	usual, _ := parseColor(usualMarkColor)
	if mark := other.watermark("db"); mark == nil || mark.text != "Orders" || mark.size != mostMarkSize || mark.tint != usual.WithAlpha(markStrength) {
		t.Errorf("the mark of the user is %+v", mark)
	}
}
