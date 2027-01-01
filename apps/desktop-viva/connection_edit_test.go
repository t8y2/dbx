package main

import (
	"encoding/json"
	"maps"
	"os"
	"reflect"
	"slices"
	"testing"
)

// filled is a connection of a kind with what its form asks for, and with the most a user
// usually adds when more is set.
func filled(kind *connectionKind, more bool) connectionConfig {
	c := newConfig(kind)
	c.Name = "first"
	switch {
	case kind.isFile():
		c.Host = "/tmp/a file.db"
	case c.Host == "":
		c.Host = "example.com"
	}
	if kind.isType("h2") {
		c.Host = "/tmp/a"
	}
	if kind.isType("jdbc") {
		c.ConnectionString, c.DriverClass = firstText(c.ConnectionString, "jdbc:x://example.com/a"), firstText(c.DriverClass, "org.example.Driver")
		c.DriverPaths = []string{"/tmp/driver.jar"}
	}
	if kind.isType("cloudflare-d1") {
		c.Host, c.Database, c.Password = "account", "11111111-2222-3333-4444-555555555555", "token"
	}
	if kind.isType("spanner") {
		c.Host, c.Database = "", "projects/p/instances/i/databases/d"
	}
	if kind.isType("dynamodb") {
		c.Username, c.Password = "key", "secret"
	}
	if kind.isNacos() {
		s := c.nacos()
		s.Address = "http://example.com:8848"
		c.keepNacos(s)
	}
	if kind.isType("xugu", "kingbase", "gbase8c") {
		c.Database = "shop" // they have no default
	}
	c.Port = max(c.Port, 1)
	if !more {
		return c
	}
	c.Username, c.Password, c.Database = firstText(c.Username, "me"), "p@ss/wörd", firstText(c.Database, "shop")
	c.Note, c.Color, c.ReadOnly, c.ProductionDatabases = "a note", "#2563eb", true, []string{"shop"}
	c.VisibleDatabases, c.VisiblePatterns, c.VisibleSchemas = []string{"shop"}, []string{"s*"}, map[string][]string{"shop": {"a"}}
	c.InitScript, c.JavaOptions, c.ConnectionLimit = "SELECT 1", []string{"-Dx=y"}, 5
	c.URLParams = setQueryParameter(c.URLParams, "application_name", "x y")
	if kind.hasTLS() {
		c.SSL, c.CACert, c.ClientCert, c.ClientKey = true, "/tmp/ca.pem", "/tmp/client.pem", "/tmp/client.key"
	}
	if d := (connectionDialog{kind: kind, config: c}); d.hasTunnels() {
		layers := []string{httpLayer, sshLayer, proxyLayer}
		if kind.isType("sqlite") {
			layers = []string{proxyLayer, sshLayer} // the way to a file ends with SSH
		}
		for _, layer := range layers {
			d.addLayer(layer)
		}
		c.Layers = d.config.Layers
		for i := range c.Layers {
			c.Layers[i].Host, c.Layers[i].URL, c.Layers[i].Password = "bastion", "https://example.com/tunnel.php", "secret"
		}
	}
	return c
}

// plainConfig makes configurations comparable: what is empty is stored as nothing.
func plainConfig(t *testing.T, config any) map[string]any {
	t.Helper()
	data, err := json.Marshal(config)
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]any
	if err := json.Unmarshal(data, &fields); err != nil {
		t.Fatal(err)
	}
	var clean func(value any) any
	clean = func(value any) any {
		switch value := value.(type) {
		case map[string]any:
			for key, field := range value {
				value[key] = clean(field)
			}
			maps.DeleteFunc(value, func(_ string, field any) bool { return field == nil })
			if len(value) == 0 {
				return nil
			}
		case []any:
			for i := range value {
				value[i] = clean(value[i])
			}
			if len(value) == 0 {
				return nil
			}
		case string:
			if value == "" {
				return nil
			}
		}
		return value
	}
	clean(fields)
	layers, _ := fields["transport_layers"].([]any)
	for _, layer := range layers {
		layer := layer.(map[string]any)
		kept := layerFields[layer["type"].(string)]
		maps.DeleteFunc(layer, func(field string, _ any) bool { return field != "type" && !slices.Contains(kept, field) })
	}
	return fields
}

// layerFields are what each type of layer keeps; the core drops the others.
var layerFields = map[string][]string{
	sshLayer:   {"id", "name", "enabled", "host", "port", "user", "password", "auth_method", "connect_timeout_secs"},
	proxyLayer: {"id", "name", "enabled", "host", "port", "password", "proxy_type"},
	httpLayer:  {"id", "name", "enabled", "url", "protocol", "connect_timeout_secs"},
}

// Every kind of connection is entered, saved, read, renamed, saved and read again, as the form
// does it and through the core, which needs no server for that.
func TestEveryConnectionCanBeEdited(t *testing.T) {
	library := os.Getenv("DBX_VIVA_LIBRARY")
	if library == "" {
		t.Skip("DBX_VIVA_LIBRARY is not set")
	}
	state := t.TempDir()
	core, err := openCore(library, sessionOptions{StateDir: state, OwnDir: state, Connections: []json.RawMessage{}})
	if err != nil {
		t.Fatal(err)
	}
	defer core.close()
	for i := range connectionKinds {
		kind := &connectionKinds[i]
		for name, more := range map[string]bool{"defaults": false, "more": true} {
			t.Run(kind.label+"/"+name, func(t *testing.T) {
				editTwice(t, core, kind, filled(kind, more))
			})
		}
	}
}

func editTwice(t *testing.T, core *coreSession, kind *connectionKind, config connectionConfig) {
	var dialog connectionDialog
	read := func(id string) savedDraft {
		t.Helper()
		draft, err := core.connectionDraft(id)
		if err != nil {
			t.Fatalf("it is not read: %v", err)
		}
		return draft
	}
	save := func(what string) connectionConfig {
		t.Helper()
		draft, err := dialog.ready()
		if err != nil {
			t.Fatalf("%s: it is not complete: %v", what, err)
		}
		if _, err := core.saveConnection(draft); err != nil {
			t.Fatalf("%s: it is not saved: %v", what, err)
		}
		return draft.Config
	}
	edit := func() connectionConfig {
		t.Helper()
		stored := read(config.ID)
		config, err := decodeConfig(stored.Config)
		if err != nil {
			t.Fatal(err)
		}
		if found := kindOf(config.DatabaseType, config.DriverProfile); found != kind {
			t.Fatalf("it comes back as %+v", found)
		}
		dialog = connectionDialog{editing: true}
		dialog.begin(kind, config)
		dialog.limits.load(&dialog.config, stored)
		return config
	}

	dialog.begin(kind, config)
	dialog.limits.load(&dialog.config, read(""))
	compare := func(what string, entered, stored connectionConfig) {
		t.Helper()
		was, is := plainConfig(t, entered), plainConfig(t, stored)
		for field := range maps.Keys(was) {
			if !reflect.DeepEqual(was[field], is[field]) {
				t.Errorf("%s: %s was %v and is %v", what, field, was[field], is[field])
			}
		}
	}
	entered := save("new")
	stored := edit()
	compare("new", entered, stored)
	dialog.config.Name = "second"
	entered = save("edited")
	stored = edit()
	compare("edited", entered, stored)
	if stored.Name != "second" {
		t.Errorf("its name is %q", stored.Name)
	}
}
