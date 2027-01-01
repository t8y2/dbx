package main

import (
	"cmp"
	"encoding/json"
	"errors"
	"maps"
	"math"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/language"
)

const pluginKinds kindCategory = "Plugins"

// connectTimeoutField is the field of a plugin that has a time limit of its own for connecting.
const connectTimeoutField = "connect_timeout_secs"

// pluginProvider is a type of connection that a plugin adds to the others: connection-provider
// of its manifest.
type pluginProvider struct {
	connectionKind
	plugin *plugin
	of     *pluginContribution
}

// pluginField is a field of the form of such a connection.
type pluginField struct {
	Key         string `json:"key"`
	Label       string `json:"label"`
	Type        string `json:"type"`
	Description string `json:"description"`
	Placeholder string `json:"placeholder"`
	Required    bool   `json:"required"`
	Default     any    `json:"default"`
	Options     []struct {
		Value string `json:"value"`
		Label string `json:"label"`
	} `json:"options"`
	Binding string `json:"binding"`
	Picker  *struct {
		Kind    string   `json:"kind"`
		Accept  []string `json:"accept"`
		Content string   `json:"content_field"`
	} `json:"picker"`
	OptionsAction string          `json:"options_action"` // the method that has the options
	VisibleWhen   *fieldCondition `json:"visible_when"`
	RequiredWhen  *fieldCondition `json:"required_when"`
}

// fieldCondition is about the values of the other fields. One of its parts is there.
type fieldCondition struct {
	Field string            `json:"field"`
	OneOf []any             `json:"one_of"`
	All   []*fieldCondition `json:"all_of"`
	Any   []*fieldCondition `json:"any_of"`
	Not   *fieldCondition   `json:"not"`
}

// pluginAction is a button of the dialog that the plugin adds.
type pluginAction struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Description string `json:"description"`
	Variant     string `json:"variant"`
	When        string `json:"when"`
	Closes      bool   `json:"close_on_success"`
	NeedsForm   *bool  `json:"requires_valid_form"`
}

// boundTo is where the value is kept.
func (f *pluginField) boundTo() string {
	if f.Binding == "" && f.Type == "password" {
		return "secret"
	}
	return cmp.Or(f.Binding, "config")
}

// fieldText is a value as the fields and the conditions have it. There is none for null.
func fieldText(value any) (text string, ok bool) {
	switch value := value.(type) {
	case string:
		return value, true
	case bool:
		return strconv.FormatBool(value), true
	case float64:
		return strconv.FormatFloat(value, 'f', -1, 64), true
	}
	return "", false
}

// readProviders collects the types of connections of what is installed.
func (s *pluginStore) readProviders() {
	s.providers = nil
	for _, plugin := range s.installed {
		if !plugin.Compatibility.Compatible {
			continue
		}
		for i := range plugin.Manifest.Contributions {
			of := &plugin.Manifest.Contributions[i]
			if of.Type == "connection-provider" {
				of.Label = cmp.Or(strings.TrimSpace(of.Label), plugin.Manifest.Name, of.ID)
				s.providers = append(s.providers, &pluginProvider{pluginConnectionKind(plugin.Manifest.ID, of.ID, of.Label), plugin, of})
			}
		}
	}
	slices.SortStableFunc(s.providers, func(a, b *pluginProvider) int {
		return cmp.Or(strings.Compare(a.plugin.Manifest.Name, b.plugin.Manifest.Name), strings.Compare(a.label, b.label))
	})
}

func pluginConnectionKind(plugin, provider, label string) connectionKind {
	return connectionKind{profile: plugin + "/" + provider, label: label, databaseType: pluginDatabase, category: pluginKinds}
}

func (k *connectionKind) isPlugin() bool { return k.isType(pluginDatabase) }

func (s *pluginStore) provider(kind *connectionKind) *pluginProvider {
	if i := slices.IndexFunc(s.providers, func(p *pluginProvider) bool { return p.profile == kind.profile }); i >= 0 && kind.isPlugin() {
		return s.providers[i]
	}
	return nil
}

// pluginKindOf is the kind of a saved connection of a plugin, also of one that is gone.
func (s *pluginStore) pluginKindOf(config *connectionConfig) *connectionKind {
	kind := pluginConnectionKind(config.PluginID, config.Provider, config.DriverLabel)
	if provider := s.provider(&kind); provider != nil {
		return &provider.connectionKind
	}
	return &kind
}

// icon is that of the type, or else of the plugin.
func (p *pluginProvider) icon() string { return cmp.Or(p.of.Icon, p.plugin.Manifest.Icon) }

// connectLimit is the time limit that the plugin has for connecting, or 0.
func (p *pluginProvider) connectLimit() int {
	for _, field := range p.of.Fields {
		if limit, ok := field.Default.(float64); ok && field.Key == connectTimeoutField && field.boundTo() == "config" && limit > 0 {
			return connectSeconds(limit)
		}
	}
	return 0
}

func connectSeconds(limit float64) int { return int(min(max(math.Trunc(limit), 1), 300)) }

// pluginValues are the values of a form, as text. What has not been given has none, which for
// a condition is not the same as an empty text or an unticked box.
type pluginValues struct {
	of     *pluginContribution
	given  map[string]string
	offers map[string]options // of the fields whose options the plugin has to be asked for
	keys   *options           // the private keys of this computer
}

// take fills the form in from a saved connection: pluginConnectionFormValues.
func (v *pluginValues) take(config *connectionConfig) {
	var external map[string]any
	_ = json.Unmarshal(config.External, &external) // a new connection has none
	for i := range v.of.Fields {
		field := &v.of.Fields[i]
		var value any
		switch field.boundTo() {
		case "name":
			continue // the dialog has it
		case "host":
			value = config.Host
		case "port":
			if value = float64(config.Port); config.Port == 0 && field.Default == nil {
				continue // the plugin chooses it
			}
		case "username":
			value = config.Username
		case "password":
			value = config.Password
		case "database":
			if config.Database != "" {
				value = config.Database
			}
		case "secret":
			if secret, ok := config.Secrets[field.Key]; ok {
				value = secret
				break
			}
			value = external[field.Key] // from before it was one
		default:
			value = external[field.Key]
		}
		if text, ok := fieldText(value); ok {
			v.given[field.Key] = text
		}
	}
}

func (v *pluginValues) field(key string) *pluginField {
	if i := slices.IndexFunc(v.of.Fields, func(field pluginField) bool { return field.Key == key }); i >= 0 {
		return &v.of.Fields[i]
	}
	return nil
}

func (v *pluginValues) value(field *pluginField, config *connectionConfig) (string, bool) {
	if field.Binding == "name" {
		return config.Name, true
	}
	if text, ok := v.given[field.Key]; ok {
		return text, true
	}
	return fieldText(field.Default)
}

// matches evaluates a condition. Where shown is set, a part only counts while the field it is
// about can be seen, or the default of a hidden field would show others.
func (v *pluginValues) matches(c *fieldCondition, config *connectionConfig, shown func(key string) bool) bool {
	part := func(c *fieldCondition) bool { return v.matches(c, config, shown) }
	switch {
	case c.Field != "":
		field := v.field(c.Field)
		if field == nil {
			return false
		}
		value, _ := v.value(field, config)
		return strings.TrimSpace(value) != "" && slices.ContainsFunc(c.OneOf, func(one any) bool {
			text, _ := fieldText(one)
			return text == value
		}) && (shown == nil || shown(c.Field))
	case c.All != nil:
		return !slices.ContainsFunc(c.All, func(c *fieldCondition) bool { return !part(c) })
	case c.Any != nil:
		return slices.ContainsFunc(c.Any, part)
	case c.Not == nil:
		return false
	}
	return (shown == nil || !slices.ContainsFunc(c.Not.fields(), func(key string) bool { return !shown(key) })) && !v.matches(c.Not, config, nil)
}

// fields are those a condition is about.
func (c *fieldCondition) fields() []string {
	if c.Field != "" {
		return []string{c.Field}
	}
	var found []string
	for _, part := range slices.Concat(c.All, c.Any) {
		found = append(found, part.fields()...)
	}
	if c.Not != nil {
		found = append(found, c.Not.fields()...)
	}
	return found
}

// shows reports whether the form has a field now: pluginFieldIsVisible.
func (v *pluginValues) shows(field *pluginField, config *connectionConfig) bool {
	asked := map[string]bool{} // a circle of conditions counts as seen
	var shown func(key string) bool
	shown = func(key string) bool {
		field := v.field(key)
		if field == nil || field.VisibleWhen == nil || asked[key] {
			return true
		}
		asked[key] = true
		defer delete(asked, key)
		return v.matches(field.VisibleWhen, config, shown)
	}
	return shown(field.Key)
}

func (v *pluginValues) requires(field *pluginField, config *connectionConfig) bool {
	return field.Required || field.RequiredWhen != nil && v.matches(field.RequiredWhen, config, nil)
}

// missing is the first field that needs a value and has none.
func (v *pluginValues) missing(config *connectionConfig) *pluginField {
	for i := range v.of.Fields {
		field := &v.of.Fields[i]
		value, ok := v.value(field, config)
		if field.Type != "password" { // where a space can be all of it
			value = strings.TrimSpace(value)
		}
		if (!ok || value == "") && v.shows(field, config) && v.requires(field, config) {
			return field
		}
	}
	return nil
}

// put writes the values into a connection: buildPluginConnectionConfig. What the plugin does
// not have a field for stays.
func (v *pluginValues) put(config *connectionConfig) {
	external := map[string]any{}
	_ = json.Unmarshal(config.External, &external) // a new connection has none
	config.Secrets = maps.Clone(config.Secrets)
	if config.Secrets == nil {
		config.Secrets = map[string]string{}
	}
	for i := range v.of.Fields {
		field := &v.of.Fields[i]
		text, ok := v.value(field, config)
		switch field.boundTo() {
		case "name":
			config.Name = firstText(strings.TrimSpace(config.Name), v.of.Label)
		case "host":
			config.Host = text
		case "port":
			port, _ := strconv.ParseFloat(text, 64)
			config.Port = int(min(max(port, 0), 65535))
		case "username":
			config.Username = text
		case "password":
			config.Password = text
		case "database":
			config.Database = text
		case "secret":
			delete(external, field.Key)
			if delete(config.Secrets, field.Key); text != "" {
				config.Secrets[field.Key] = text
			}
		default:
			if delete(external, field.Key); ok {
				external[field.Key] = field.typed(text)
			}
		}
	}
	config.External, _ = json.Marshal(external)
}

// typed is a value as the plugin gets it.
func (f *pluginField) typed(text string) any {
	switch f.Type {
	case "boolean":
		return text == "true"
	case "number":
		if number, err := strconv.ParseFloat(text, 64); err == nil {
			return number
		}
	}
	return text
}

// answer takes what an action returned for the fields.
func (v *pluginValues) answer(values map[string]any, config *connectionConfig) {
	for key, value := range values {
		field := v.field(key)
		if field == nil {
			continue
		}
		text, ok := fieldText(value)
		switch {
		case field.Binding == "name":
			config.Name = text
		case ok:
			v.given[key] = text
		default:
			delete(v.given, key)
		}
	}
}

func newPluginValues(of *pluginContribution) *pluginValues {
	return &pluginValues{of: of, given: map[string]string{}, offers: map[string]options{}}
}

// becomePlugin makes the connection of the dialog one of a plugin.
func (d *connectionDialog) becomePlugin(kind *connectionKind) {
	i := slices.IndexFunc(d.picker.plugins, func(p *pluginProvider) bool { return p.profile == kind.profile })
	provider := d.picker.plugins[i]
	d.provider, d.plugin = provider, newPluginValues(provider.of)
	name := provider.of.Label
	for _, field := range provider.of.Fields {
		if text, ok := field.Default.(string); ok && field.Binding == "name" {
			name = firstText(strings.TrimSpace(text), name)
		}
	}
	config := &d.config
	config.PluginID, config.Provider, config.ProviderType = provider.plugin.Manifest.ID, provider.of.ID, provider.of.DatabaseType
	config.Name, config.DriverLabel = name, provider.of.Label
}

// readyPlugin is the connection of a plugin as it is entered.
func (d *connectionDialog) readyPlugin(complete bool) (connectionDraft, error) {
	config := d.config
	if d.plugin == nil {
		return connectionDraft{}, errors.New(tr("This plugin connection provider is unavailable. Reinstall or enable the plugin, then try again."))
	}
	if missing := d.plugin.missing(&config); missing != nil && complete {
		return connectionDraft{}, errors.New(trf("%s is required", missing.Label))
	}
	d.plugin.put(&config)
	config.Layers = append([]transportLayer{}, config.Layers...)
	config.DriverPaths, config.JavaOptions = []string{}, []string{}
	config.Info = nil
	config.Production, config.ProductionDatabases = false, []string{}
	if err := config.complete(); err != nil {
		return connectionDraft{}, err
	}
	if d.provider.connectLimit() > 0 { // DBX would give up before the plugin does
		limit, _ := d.plugin.value(d.plugin.field(connectTimeoutField), &config)
		if seconds, err := strconv.ParseFloat(limit, 64); err == nil && seconds > 0 {
			config.ConnectTimeout = connectSeconds(seconds)
		}
		delete(d.limits.follows, "connect")
	}
	return d.limits.draft(&config)
}

// runPluginAction asks the plugin to do what one of its buttons says.
func (w *workspace) runPluginAction(action *pluginAction) {
	d := &w.dialog
	draft, err := d.readyPlugin(action.NeedsForm == nil || *action.NeedsForm)
	if err != nil {
		d.said(err.Error(), true)
		return
	}
	d.forget()
	d.busy = actionWork
	task := d.task
	w.background.run(func() func() {
		var result struct {
			Message string         `json:"message"`
			Values  map[string]any `json:"fieldValues"`
		}
		err := w.core.call("plugins.act", map[string]any{"draft": draft, "action": action.ID}, &result)
		return func() {
			if d.task != task {
				return
			}
			if d.busy = noWork; err != nil {
				d.said(err.Error(), true)
				return
			}
			d.plugin.answer(result.Values, &d.config)
			message := strings.TrimSpace(result.Message)
			if action.Closes {
				if message != "" {
					w.toaster.Show(message, "", ui.ToastDefault)
				}
				w.closeDialog()
			} else if message != "" {
				d.said(message, false)
			}
		}
	})
}

// askOptions asks the plugin what a field offers. Without an answer it stays a line of text.
func (w *workspace) askOptions(field *pluginField) {
	values := w.dialog.plugin
	values.offers[field.Key] = nil
	wanted := map[string]string{"plugin": w.dialog.config.PluginID, "method": field.OptionsAction, "locale": language.Code()}
	w.background.run(func() func() {
		var answer struct {
			Options []struct {
				Value any    `json:"value"`
				Label string `json:"label"`
			} `json:"options"`
		}
		err := w.core.call("plugins.options", wanted, &answer)
		return func() {
			if err != nil {
				return
			}
			for _, option := range answer.Options {
				if text, ok := fieldText(option.Value); ok {
					values.offers[field.Key] = append(values.offers[field.Key], struct{ value, name string }{text, option.Label})
				}
			}
		}
	})
}

// findKeys looks for private keys that a field can name.
func (w *workspace) findKeys() {
	values := w.dialog.plugin
	values.keys = &options{}
	w.background.run(func() func() {
		var found []struct {
			Path      string `json:"path"`
			Algorithm string `json:"algorithm"`
			Encrypted bool   `json:"encrypted"`
		}
		err := w.core.call("tunnels.keys", struct{}{}, &found)
		return func() {
			if err != nil {
				return
			}
			for _, key := range found {
				name := key.Path[strings.LastIndexAny(key.Path, `/\`)+1:] + " · " + firstText(key.Algorithm, "?")
				if key.Encrypted {
					name += " · " + tr("encrypted")
				}
				*values.keys = append(*values.keys, struct{ value, name string }{key.Path, name})
			}
		}
	})
}
