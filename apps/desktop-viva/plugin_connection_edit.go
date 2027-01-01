package main

import (
	"encoding/json"
	"errors"
	"math"
	"net/netip"
	"regexp"
	"slices"
	"strings"
	"unicode/utf16"
)

// A page can propose changes to a saved connection, which the user sees in the dialog before
// anything is saved: pluginConnectionEdit.ts.

// editField is a field that a page can fill in, as the page gets to know of it.
type editField struct {
	Key        string `json:"key"`
	Type       string `json:"type"`
	Longest    int    `json:"maxLength,omitempty"`
	AllowEmpty *bool  `json:"allowEmpty,omitempty"`
	Least      int    `json:"min,omitempty"`
	Most       int    `json:"max,omitempty"`
}

var editFields = []editField{
	{Key: "name", Type: "text", Longest: 256, AllowEmpty: new(false)},
	{Key: "note", Type: "text", Longest: 4096, AllowEmpty: new(true)},
	{Key: "color", Type: "color", Longest: 7, AllowEmpty: new(true)},
	{Key: "host", Type: "hostname", Longest: 255, AllowEmpty: new(false)},
	{Key: "port", Type: "integer", Least: 1, Most: 65535},
	{Key: "database", Type: "text", Longest: 4096, AllowEmpty: new(true)},
	{Key: "username", Type: "text", Longest: 4096, AllowEmpty: new(true)},
	{Key: "password", Type: "password", Longest: 4096, AllowEmpty: new(true)},
}

// editable are the fields that the form of a connection has in the usual way.
func (c *connectionConfig) editable() []editField {
	keys := []string{"name", "note", "color"}
	switch {
	case strings.TrimSpace(c.ConnectionString) != "":
	case slices.Contains([]string{"mysql", "postgres", "sqlserver", "redshift", "clickhouse"}, c.DatabaseType),
		c.DatabaseType == "mongodb" && !strings.EqualFold(c.mongoOption("authMechanism"), mongoOIDC):
		keys = append(keys, "host", "port", "database", "username", "password")
	case c.DatabaseType == "redis":
		keys = append(keys, "username", "password")
		if c.RedisMode == "" || c.RedisMode == standaloneRedis {
			keys = append(keys, "host", "port")
		}
	}
	return slices.DeleteFunc(slices.Clone(editFields), func(field editField) bool { return !slices.Contains(keys, field.Key) })
}

var (
	pageColor = regexp.MustCompile(`^(#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}))?$`)
	hostName  = regexp.MustCompile(`^[\p{L}\p{N}._-]+$`)
)

func isHost(text string) bool {
	_, err := netip.ParseAddr(strings.TrimSuffix(strings.TrimPrefix(text, "["), "]"))
	return err == nil || hostName.MatchString(text)
}

// edit puts what a page proposes into a connection, or says what is wrong with it.
func (c *connectionConfig) edit(proposed map[string]any) error {
	fields := c.editable()
	for key, value := range proposed {
		i := slices.IndexFunc(editFields, func(field editField) bool { return field.Key == key })
		if i < 0 {
			return errors.New("Unsupported connection edit field")
		}
		if !slices.ContainsFunc(fields, func(field editField) bool { return field.Key == key }) {
			return errors.New("Requested connection edit fields are unavailable for this connection form")
		}
		field := editFields[i]
		if field.Type == "integer" {
			port, ok := value.(float64)
			if !ok || port != math.Trunc(port) || port < float64(field.Least) || port > float64(field.Most) {
				return errors.New("Connection edit port must be an integer between 1 and 65535")
			}
			c.Port = int(port)
			continue
		}
		text, ok := value.(string)
		switch {
		case !ok || len(utf16.Encode([]rune(text))) > field.Longest || !*field.AllowEmpty && strings.TrimSpace(text) == "" || strings.Contains(text, "\x00"):
			return errors.New("Invalid connection edit value for " + key)
		case key == "host" && !isHost(text):
			return errors.New("Connection edit host must be a hostname or IP address")
		case key == "color" && !pageColor.MatchString(text):
			return errors.New("Connection edit color must be a hex color")
		}
		*map[string]*string{"name": &c.Name, "note": &c.Note, "color": &c.Color, "host": &c.Host, "database": &c.Database, "username": &c.Username, "password": &c.Password}[key] = text
	}
	return nil
}

// editConnection answers what a page can propose for a connection, or opens the dialog with it.
func (p *pluginView) editConnection(message pageMessage, answer pageAnswer) {
	w := p.workspace
	var wanted struct {
		ID     string         `json:"connectionId"`
		Fields map[string]any `json:"fields"`
	}
	if json.Unmarshal(message.Params, &wanted) != nil || w.connection(wanted.ID) == nil {
		answer(nil, errors.New("The connection to update was not found."))
		return
	}
	w.background.run(func() func() {
		draft, err := w.core.connectionDraft(wanted.ID)
		var config connectionConfig
		if err == nil {
			config, err = decodeConfig(draft.Config)
		}
		return func() {
			switch {
			case err != nil:
				answer(nil, err)
			case message.Method == "host.getConnectionEditFields":
				answer(config.editable(), nil)
			case w.dialog.open:
				answer(nil, errors.New("Close the current connection dialog first."))
			default:
				if err := config.edit(wanted.Fields); err != nil {
					answer(nil, err)
					return
				}
				w.showConnection(config, draft)
				w.readTunnels()
				answer(map[string]bool{"opened": true}, nil)
			}
		}
	})
}
