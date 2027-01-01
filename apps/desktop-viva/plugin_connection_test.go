package main

import (
	"encoding/json"
	"reflect"
	"testing"
)

const providerManifest = `{"id": "lab", "name": "Lab", "localizations": {"de": {"contributions": {"c": {
	"label": "Labor", "fields": {"mode": {"label": "Art", "options": {"key": "Schlüssel"}}}, "actions": {"find": {"label": "Finden"}}}}}},
"contributions": [{"type": "connection-provider", "id": "c", "label": "Lab connection", "database_type": "lab", "fields": [
	{"key": "name", "label": "Name", "type": "text", "binding": "name", "required": true},
	{"key": "host", "label": "Host", "type": "text", "binding": "host", "required": true},
	{"key": "port", "label": "Port", "type": "number", "binding": "port"},
	{"key": "mode", "label": "Mode", "type": "select", "default": "password", "options": [{"value": "password", "label": "Password"}, {"value": "key", "label": "Key"}]},
	{"key": "pass", "label": "Password", "type": "password", "visible_when": {"field": "mode", "one_of": ["password"]}, "required_when": {"field": "mode", "one_of": ["password"]}},
	{"key": "key", "label": "Key", "type": "textarea", "binding": "secret", "visible_when": {"not": {"field": "mode", "one_of": ["password"]}}},
	{"key": "sudo", "label": "Sudo", "type": "boolean", "default": false},
	{"key": "level", "label": "Level", "type": "number", "default": 3, "visible_when": {"all_of": [{"field": "sudo", "one_of": [true]}, {"field": "mode", "one_of": ["key"]}]}},
	{"key": "deep", "label": "Deep", "type": "text", "visible_when": {"any_of": [{"field": "level", "one_of": [3]}]}},
	{"key": "connect_timeout_secs", "label": "Limit", "type": "number", "default": 45}],
	"actions": [{"id": "find", "label": "Find"}]}]}`

func providerDialog(t *testing.T) *connectionDialog {
	t.Helper()
	installed := &plugin{}
	if err := json.Unmarshal([]byte(providerManifest), &installed.Manifest); err != nil {
		t.Fatal(err)
	}
	installed.Compatibility.Compatible = true
	store := pluginStore{installed: []*plugin{installed}}
	store.readProviders()
	d := &connectionDialog{}
	d.begin(&connectionKinds[0], newConfig(&connectionKinds[0]))
	d.picker.plugins = store.providers
	d.choose(&store.providers[0].connectionKind)
	d.limits.load(&d.config, savedDraft{Follows: []string{"connect"}, Globals: map[string]int{"connect": 10}})
	return d
}

func TestTheFieldsOfAPluginDependOnEachOther(t *testing.T) {
	d := providerDialog(t)
	shown := func() (keys []string) {
		for i := range d.plugin.of.Fields {
			if field := &d.plugin.of.Fields[i]; d.plugin.shows(field, &d.config) {
				keys = append(keys, field.Key)
			}
		}
		return keys[3:]
	}
	if got := shown(); !reflect.DeepEqual(got, []string{"mode", "pass", "sudo", "connect_timeout_secs"}) {
		t.Errorf("at first %v", got)
	}
	// The default of a field that is hidden does not show another.
	d.plugin.given["mode"] = "key"
	if got := shown(); !reflect.DeepEqual(got, []string{"mode", "key", "sudo", "connect_timeout_secs"}) {
		t.Errorf("with a key %v", got)
	}
	d.plugin.given["sudo"] = "true"
	if got := shown(); !reflect.DeepEqual(got, []string{"mode", "key", "sudo", "level", "deep", "connect_timeout_secs"}) {
		t.Errorf("with sudo %v", got)
	}
}

func TestAConnectionOfAPluginIsPutTogether(t *testing.T) {
	d := providerDialog(t)
	if d.config.Name != "Lab connection" || d.config.DriverProfile != "plugin" || d.config.ProviderType != "lab" || d.config.Host != "" {
		t.Errorf("a new one is %+v", d.config)
	}
	if _, err := d.ready(); err == nil || err.Error() != "Host is required" {
		t.Errorf("without a host: %v", err)
	}
	d.plugin.given["host"] = "lab.test"
	if _, err := d.ready(); err == nil || err.Error() != "Password is required" {
		t.Errorf("without a password: %v", err)
	}
	d.plugin.given["pass"] = " " // can be one
	d.config.External = json.RawMessage(`{"pass": "in the clear", "other": [1]}`)
	draft, err := d.ready()
	if err != nil {
		t.Fatal(err)
	}
	var external map[string]any
	if err := json.Unmarshal(draft.Config.External, &external); err != nil {
		t.Fatal(err)
	}
	want := map[string]any{"mode": "password", "sudo": false, "level": 3.0, "connect_timeout_secs": 45.0, "other": []any{1.0}}
	if !reflect.DeepEqual(external, want) || draft.Config.Secrets["pass"] != " " || draft.Config.Host != "lab.test" {
		t.Errorf("%v %v", external, draft.Config.Secrets)
	}
	if draft.Config.ConnectTimeout != 45 || len(draft.Follows) != 0 {
		t.Errorf("the plugin has its own limit: %d %v", draft.Config.ConnectTimeout, draft.Follows)
	}

	// The form of the saved one is the same.
	again := newPluginValues(d.plugin.of)
	again.take(&draft.Config)
	if again.given["pass"] != " " || again.given["host"] != "lab.test" || again.given["level"] != "3" || again.given["port"] != "" {
		t.Errorf("%v", again.given)
	}
	again.answer(map[string]any{"mode": "key", "pass": nil, "name": "New", "unknown": 1.0}, &d.config)
	if _, ok := again.given["pass"]; ok || again.given["mode"] != "key" || d.config.Name != "New" || len(again.given["unknown"]) > 0 {
		t.Errorf("%v", again.given)
	}
	d.choose(&connectionKinds[1])
	if d.plugin != nil || d.config.PluginID != "" || d.config.Secrets != nil || d.config.Name != "" || d.config.Host == "" {
		t.Errorf("another type keeps %+v", d.config)
	}
}

func TestAProviderSpeaksTheLanguageOfTheUser(t *testing.T) {
	var m pluginManifest
	if err := json.Unmarshal([]byte(providerManifest), &m); err != nil {
		t.Fatal(err)
	}
	m.localize("de")
	of := m.Contributions[0]
	if of.Label != "Labor" || of.Fields[3].Label != "Art" || of.Fields[3].Options[1].Label != "Schlüssel" || of.Fields[3].Options[0].Label != "Password" || of.Actions[0].Label != "Finden" {
		t.Errorf("%+v", of)
	}
}
