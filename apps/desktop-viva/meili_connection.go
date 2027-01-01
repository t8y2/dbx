package main

import (
	"encoding/json"
	"strings"
)

// A connection to Meilisearch is an address with the path the server has behind a proxy,
// and a key.

func (c *connectionConfig) meiliPath() string {
	var stored struct {
		Path string `json:"basePath"`
		Old  string `json:"base_path"`
	}
	_ = json.Unmarshal(c.External, &stored) // a new one has none
	return basePath(firstText(stored.Path, stored.Old))
}

func (c *connectionConfig) setMeiliPath(path string) {
	kept := map[string]any{}
	_ = json.Unmarshal(c.External, &kept) // a new one has none
	delete(kept, "base_path")
	if kept["basePath"] = path; path == "" {
		delete(kept, "basePath")
	}
	if c.External = nil; len(kept) > 0 {
		c.External, _ = json.Marshal(kept) // it was JSON before
	}
}

// meiliAddress is the address as it is typed. What the connection has follows it.
type meiliAddress struct {
	typed string
	of    string // the address of the connection when typed was taken
}

// take fills the connection in from what was typed.
func (a *meiliAddress) take(config *connectionConfig) error {
	kind := kindByProfile(meiliStore)
	parsed, err := parseConnectionURL(strings.TrimSpace(a.typed), kind)
	if err != nil {
		return err
	}
	parsed.apply(config)
	return nil
}

func (d *connectionDialog) declareMeili() {
	a, config, grid := &d.meili, &d.config, basicGrid
	if address := connectionURLText(config, d.kind, false); address != a.of { // it was changed elsewhere
		a.typed, a.of = address, address
	}
	grid.row(tr("Host"), func() {
		if lineField(&a.typed, "Host", d.kind.urlExample).Changed() && a.take(config) == nil { // or it is not complete yet
			a.of = connectionURLText(config, d.kind, false)
		}
	})
	grid.row(tr("API Key"), func() { d.secret(&config.Password, "API Key", "") })
	d.declareSavePassword()
}
