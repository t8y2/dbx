package main

import (
	"encoding/json"
	"testing"
)

func TestMongoConnectionStrings(t *testing.T) {
	for _, test := range []struct{ typed, stored, host, user, password, database string }{
		{"mongodb+srv://me:p@ss/w@c.a.mongodb.net/shop?w=1", "mongodb+srv://me:p%40ss%2Fw@c.a.mongodb.net/shop?w=1", "c.a.mongodb.net", "me", "p@ss/w", "shop"},
		{"mongodb://a:1,b:2/?replicaSet=r", "mongodb://a:1,b:2/?replicaSet=r", "a:1,b:2", "", "", ""},
		{"mongodb://u%40x:p%25@h", "mongodb://u%40x:p%25@h", "h", "u@x", "p%", ""},
	} {
		config := newConfig(kindByProfile("postgres"))
		parsed, err := parseConnectionURL(test.typed, kindByProfile("postgres"))
		if err != nil {
			t.Fatal(err)
		}
		parsed.apply(&config)
		if config.ConnectionString != test.stored || config.Host != test.host || config.Password != test.password || config.Database != test.database || config.DatabaseType != "mongodb" {
			t.Errorf("%s is %q at %q, %q in %q", test.typed, config.ConnectionString, config.Host, config.Password, config.Database)
		}
	}
}

func TestMongoOptions(t *testing.T) {
	config := newConfig(kindByProfile("mongodb"))
	config.URLParams = "AuthSource=admin&replicaSet=rs0"
	config.setMongoOption("authSource", "shop")
	if config.URLParams != "replicaSet=rs0&authSource=shop" {
		t.Errorf("the options are %q", config.URLParams)
	}
	config.setMongoFlag("retryWrites", false, true)
	config.SSL, config.CACert = true, " /ca.pem "
	config.Username, config.Password, config.Host, config.Database = "me", "p@w", "c.a.mongodb.net", "shop"
	if want := "mongodb+srv://me:p%40w@c.a.mongodb.net/shop?replicaSet=rs0&authSource=shop&retryWrites=false&tlsCAFile=%2Fca.pem"; config.mongoClusterURL() != want {
		t.Errorf("the cluster is %s", config.mongoClusterURL())
	}
	if config.mongoOption("tlsCAFile") != "" {
		t.Error("writing the URL changed the connection")
	}
	config.setMongoFlag("tlsAllowInvalidCertificates", true, false)
	config.SSL = false
	config.completeMongo(false)
	if config.URLParams != "replicaSet=rs0&authSource=shop&retryWrites=false" || config.CACert != "" {
		t.Errorf("without TLS there are %q and %q", config.URLParams, config.CACert)
	}
	for host, cluster := range map[string]bool{"cluster0.ab1.mongodb.net": true, "c-shard-00-00.ab1.mongodb.net": false, "localhost": false} {
		if namesCluster(host) != cluster {
			t.Errorf("%s names a cluster: %v", host, !cluster)
		}
	}
}

func TestMongoCollectionsInTheTree(t *testing.T) {
	answers := map[string]string{
		"tree.profile":   `{"tableGroups":["COLUMN","INDEX"]}`,
		"tree.databases": `[{"name":"shop","default":true}]`,
		"tree.objects":   `{"objects":[{"name":"orders","kind":"COLLECTION","tableType":"TABLE"},{"name":"paid","kind":"COLLECTION","tableType":"VIEW"}]}`,
		"tree.indexes":   `[{"name":"by (city)","columns":["city","at"],"key_directions":["ASC","DESC"]}]`,
	}
	call := func(method string, _, result any) error { return json.Unmarshal([]byte(answers[method]), result) }
	tree := newSidebarTree(call, func(work func() func()) { work()() }, func() {}, func() {})
	tree.follow([]connection{{ID: "m", Name: "Mongo", DatabaseType: "mongodb"}})
	shop := func() *treeNode { return tree.roots[0].children[0] }
	tree.open(tree.roots[0], nil)
	tree.open(shop(), nil)
	files, orders, paid := shop().children[0], shop().children[1], shop().children[2]
	tree.open(orders, nil)
	tree.open(paid, nil)
	if files.kind != gridFSNode || files.branch() || len(shop().children) != 3 || len(orders.children) != 2 || len(paid.children) != 1 {
		t.Fatalf("there are %d collections, with %d and %d groups", len(shop().children), len(orders.children), len(paid.children))
	}
	tree.open(orders.children[1], nil)
	if index := orders.children[1].children[0]; index.label != "by (city) (city, at DESC)" || index.mongoIndexName() != "by (city)" {
		t.Errorf("the index is %q, named %q", index.label, index.mongoIndexName())
	}
	if !orders.object.ordinary() || paid.object.ordinary() || (&treeObject{Name: "system.views", TableType: "TABLE"}).ordinary() {
		t.Error("only plain collections are to be renamed")
	}
}

func TestMongoChangesInTheShell(t *testing.T) {
	name, at := `a"b`, target{Database: "shop"}
	for want, change := range map[string]mongoChange{
		`db.getSiblingDB("shop").getCollection("o").dropIndex("a\"b")`:     {target: at, Action: "dropIndexes", Collection: "o", Name: &name},
		`db.getSiblingDB("shop").getCollection("o").dropIndexes()`:         {target: at, Action: "dropIndexes", Collection: "o"},
		`db.getSiblingDB("shop").getCollection("o").renameCollection("p")`: {target: at, Action: "renameCollection", Collection: "o", NewName: "p"},
		`db.getSiblingDB("shop").createCollection("dbx_init");`:            {target: at, Action: "createDatabase"},
	} {
		if got := change.shell(); got != want {
			t.Errorf("%s is %s", want, got)
		}
	}
}

func TestMongoCollectionsInTheObjectBrowser(t *testing.T) {
	object := func(name, kind string) browserObject {
		return browserObject{treeObject: treeObject{Name: name, Kind: collectionKind, TableType: kind}}
	}
	rows := objectRows([]browserObject{object("metrics", "TIMESERIES"), object("orders", "TABLE"), object("paid", "VIEW")}, "shop")
	documents, bytes := int64(3), int64(4096)
	addStatistics(rows, []objectStatistics{{Name: "orders", Rows: &documents, Bytes: &bytes}}, "shop")
	for i, want := range []struct {
		kind        string
		collection  bool
		rows, bytes string
	}{{"Time Series", true, "", ""}, {"Collection", true, "3", "4.00 KB"}, {"View", false, "", ""}} {
		row := rows[i]
		if row.text(objectTypeColumn) != want.kind || row.is(collectionKind) != want.collection || row.is(viewKind) == want.collection || !row.is("") {
			t.Errorf("%s is a %s", row.Name, row.text(objectTypeColumn))
		}
		if row.text(rowsColumn) != want.rows || row.text(sizeColumn) != want.bytes {
			t.Errorf("%s has %s documents of %s", row.Name, row.text(rowsColumn), row.text(sizeColumn))
		}
	}
}
