package main

import (
	"cmp"
	"encoding/json"
	"errors"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

type syncMethod string

const (
	webdavSync  syncMethod = "webdav"
	s3Sync      syncMethod = "s3"
	snippetSync syncMethod = "snippet"
	fileSync    syncMethod = "file"
)

// syncPlaces is where snapshots go, as the user filled it in. The web client has it in the
// browser's storage, so it is in a file of this client. Passwords are only in the storage of
// dbx-core, which encrypts them.
type syncPlaces struct {
	Method syncMethod `json:"method"`
	WebDAV struct {
		Endpoint  string `json:"endpoint"`
		Username  string `json:"username"`
		Path      string `json:"remotePath"`
		UserAgent string `json:"userAgent"`
	} `json:"webdav"`
	S3 struct {
		Endpoint  string `json:"endpoint"`
		Region    string `json:"region"`
		Bucket    string `json:"bucket"`
		KeyID     string `json:"accessKeyId"`
		ObjectKey string `json:"objectKey"`
		PathStyle bool   `json:"forcePathStyle"`
	} `json:"s3"`
	Snippet struct {
		Provider string `json:"provider"` // "github", "gitee" or "gitlab"
		Instance string `json:"instanceUrl"`
		ID       string `json:"-"` // the core keeps it
	} `json:"snippet"`
	Last map[string]time.Time `json:"lastSync"` // by the place, as place names it
}

const defaultSnapshotPath = "DBX/sync/snapshot.json"

func syncFile(stateDir string) string { return filepath.Join(stateDir, "viva-sync.json") }

func readSyncPlaces(path string) (syncPlaces, error) {
	var p syncPlaces
	data, err := os.ReadFile(path)
	if err == nil {
		err = json.Unmarshal(data, &p)
	} else if errors.Is(err, fs.ErrNotExist) {
		err = nil
	}
	p.Method = cmp.Or(p.Method, webdavSync)
	p.WebDAV.Path = cmp.Or(p.WebDAV.Path, defaultSnapshotPath)
	p.S3.ObjectKey = cmp.Or(p.S3.ObjectKey, defaultSnapshotPath)
	p.Snippet.Provider = cmp.Or(p.Snippet.Provider, "github")
	p.Snippet.Instance = cmp.Or(p.Snippet.Instance, "https://gitlab.com")
	if p.Last == nil {
		p.Last = map[string]time.Time{}
	}
	return p, err
}

// place is the place of the method as the core takes it, with the password, key or token
// that was typed.
func (p *syncPlaces) place(access string) map[string]any {
	at := map[string]any{}
	set := func(name, value string) {
		if value = strings.TrimSpace(value); value != "" {
			at[name] = value
		}
	}
	secret := ""
	switch p.Method {
	case webdavSync:
		at["endpoint"] = strings.TrimSpace(p.WebDAV.Endpoint)
		set("username", p.WebDAV.Username)
		set("remotePath", cmp.Or(strings.TrimSpace(p.WebDAV.Path), defaultSnapshotPath))
		set("userAgent", p.WebDAV.UserAgent)
		secret = "password"
	case s3Sync:
		at["bucket"], at["accessKeyId"] = strings.TrimSpace(p.S3.Bucket), strings.TrimSpace(p.S3.KeyID)
		set("endpoint", p.S3.Endpoint)
		set("region", p.S3.Region)
		set("objectKey", cmp.Or(strings.TrimSpace(p.S3.ObjectKey), defaultSnapshotPath))
		at["forcePathStyle"] = p.S3.PathStyle
		secret = "secretAccessKey"
	case snippetSync:
		at["provider"] = p.Snippet.Provider
		if p.Snippet.Provider == "gitlab" {
			set("instanceUrl", p.Snippet.Instance)
		}
		set("snippetId", p.Snippet.ID)
		secret = "token"
	}
	if access != "" {
		at[secret] = access
	}
	return map[string]any{"kind": p.Method, "at": at}
}

// name is the same for the same place, whatever the snippet in it is.
func (p syncPlaces) name() string {
	p.Snippet.ID = ""
	name, _ := json.Marshal(p.place(""))
	return string(name)
}

// ready reports whether enough is filled in to reach the place.
func (p *syncPlaces) ready() bool {
	switch p.Method {
	case webdavSync:
		return strings.TrimSpace(p.WebDAV.Endpoint) != ""
	case s3Sync:
		return strings.TrimSpace(p.S3.Bucket) != "" && strings.TrimSpace(p.S3.KeyID) != ""
	case snippetSync:
		return p.Snippet.Provider != "gitlab" || strings.TrimSpace(p.Snippet.Instance) != ""
	}
	return true
}

// syncSecrets is what the core has saved for a place.
type syncSecrets struct {
	Access            bool   `json:"access"`
	SnippetPassphrase bool   `json:"snippetPassphrase"`
	SnippetID         string `json:"snippetId"`
	WithSecrets       bool   `json:"withSecrets"`
	SecretsPassphrase bool   `json:"secretsPassphrase"`
}

type syncItem struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}

type pluginItem struct {
	Plugin string `json:"pluginId"`
	Key    string `json:"key"`
	Name   string `json:"pluginName"`
}

// syncCatalog is what a snapshot has, or what there is to put into one.
type syncCatalog struct {
	ExportedAt        string         `json:"exportedAt"`
	AppVersion        string         `json:"appVersion"`
	Encrypted         bool           `json:"hasEncryptedSecrets"`
	Connections       []syncItem     `json:"connections"`
	ConnectionSecrets []string       `json:"connectionSecrets"`
	Tunnels           []syncItem     `json:"tunnelProfiles"`
	TunnelSecrets     []string       `json:"tunnelSecrets"`
	Folders           []syncItem     `json:"savedSqlFolders"`
	Files             []syncItem     `json:"savedSqlFiles"`
	Desktop           []syncItem     `json:"desktopSettings"`
	Editor            []syncItem     `json:"editorSettings"`
	AI                []syncItem     `json:"aiConfigs"`
	Plugins           []pluginItem   `json:"pluginUiStorage"`
	Sidebar           bool           `json:"hasSidebarLayout"`
	Pins              bool           `json:"hasPinnedTreeNodeIds"`
	Selection         *syncSelection `json:"selection"`
}

// syncSelection is what of it is taken. A list that is missing stands for all.
type syncSelection struct {
	Connections       *[]string     `json:"connections,omitempty"`
	ConnectionSecrets *[]string     `json:"connectionSecrets,omitempty"`
	Tunnels           *[]string     `json:"tunnelProfiles,omitempty"`
	TunnelSecrets     *[]string     `json:"tunnelSecrets,omitempty"`
	Folders           *[]string     `json:"savedSqlFolders,omitempty"`
	Files             *[]string     `json:"savedSqlFiles,omitempty"`
	Desktop           *[]string     `json:"desktopSettings,omitempty"`
	Editor            *[]string     `json:"editorSettings,omitempty"`
	AI                *[]string     `json:"aiConfigs,omitempty"`
	Plugins           *[]pluginItem `json:"pluginUiStorage,omitempty"`
	Sidebar           *bool         `json:"sidebarLayout,omitempty"`
	Pins              *bool         `json:"pinnedTreeNodeIds,omitempty"`
	Secrets           bool          `json:"includeSecrets"`
	Credentials       bool          `json:"syncCredentials"`
}

// syncEffects are what a snapshot does to its items: "new", "replaced" or "same", by the
// name of their list in syncSelection and their ID.
type syncEffects map[string]map[string]string

type fetchedSnapshot struct {
	ID      string      `json:"id"`
	Bytes   int         `json:"bytes"`
	Catalog syncCatalog `json:"catalog"`
	Effects syncEffects `json:"effects"`
}

// The settings of the desktop that the web client offers.
var desktopSettingKeys = []string{
	"app_theme_mode", "show_tray_icon", "minimize_to_tray_on_start", "linux_floating_frame_enabled", "icon_theme", "quit_on_close",
	"close_action_prompted", "sidebar_table_page_size", "metadata_cache_max_memory_mb", "duckdb_worker_process_isolation", "duckdb_worker_max_processes",
}

// syncLine is what can be ticked: one item, or several that go together.
type syncLine struct {
	list  string // of syncSelection
	label string // shown as it is
	ids   []string
	on    bool
	// changed are the names of the settings the line changes.
	changed                 []string
	added, replaced, intact int
}

// syncGroup is a part of a snapshot, such as its connections.
type syncGroup struct {
	title  string
	secret bool // all in it is encrypted
	open   bool
	lines  []*syncLine
}

func (g *syncGroup) ticked() (on int) {
	for _, line := range g.lines {
		if line.on {
			on++
		}
	}
	return on
}

func (g *syncGroup) tick(on bool) {
	for _, line := range g.lines {
		line.on = on
	}
}

// syncGroups are the parts of a catalog. What was selected when the snapshot was made is
// ticked, and what is encrypted only if secrets is set.
func syncGroups(c *syncCatalog, effects syncEffects, secrets bool) []*syncGroup {
	taken := c.Selection
	if taken == nil {
		taken = &syncSelection{Credentials: true}
	}
	in := func(chosen *[]string, id string) bool { return chosen == nil || slices.Contains(*chosen, id) }
	line := func(list, label string, on bool, ids ...string) *syncLine {
		made := &syncLine{list: list, label: label, ids: ids, on: on}
		for _, id := range ids {
			switch effects[list][id] {
			case "new":
				made.added++
			case "replaced":
				made.replaced++
				made.changed = append(made.changed, id)
			case "same":
				made.intact++
			}
		}
		return made
	}
	each := func(group *syncGroup, list string, items []syncItem, chosen *[]string, allowed bool) {
		for _, item := range items {
			group.lines = append(group.lines, line(list, cmp.Or(item.Label, item.ID), allowed && in(chosen, item.ID), item.ID))
		}
	}
	together := func(group *syncGroup, list, label string, ids []string, chosen *[]string, allowed bool) {
		ids = slices.DeleteFunc(slices.Clone(ids), func(id string) bool { return !in(chosen, id) })
		if len(ids) > 0 {
			group.lines = append(group.lines, line(list, tr(label), allowed, ids...))
		}
	}
	ids := func(items []syncItem) (ids []string) {
		for _, item := range items {
			ids = append(ids, item.ID)
		}
		return ids
	}
	flag := func(group *syncGroup, list, label string, has bool, chosen *bool) {
		if has {
			group.lines = append(group.lines, line(list, tr(label), chosen == nil || *chosen, ""))
		}
	}

	connections := &syncGroup{title: "Connections and SSH"}
	each(connections, "connections", c.Connections, taken.Connections, true)
	tunnels := &syncGroup{title: "Shared tunnel profiles"}
	each(tunnels, "tunnelProfiles", c.Tunnels, taken.Tunnels, true)
	sql := &syncGroup{title: "Saved SQL"}
	together(sql, "savedSqlFolders", "SQL folders", ids(c.Folders), taken.Folders, true)
	each(sql, "savedSqlFiles", c.Files, taken.Files, true)
	settings := &syncGroup{title: "Personal settings"}
	together(settings, "editorSettings", "Editor settings", ids(c.Editor), taken.Editor, true)
	desktop := slices.DeleteFunc(ids(c.Desktop), func(id string) bool { return !slices.Contains(desktopSettingKeys, id) })
	together(settings, "desktopSettings", "Desktop settings", desktop, taken.Desktop, true)
	workspace := &syncGroup{title: "Workspace layout"}
	flag(workspace, "sidebarLayout", "Sidebar layout", c.Sidebar, taken.Sidebar)
	flag(workspace, "pinnedTreeNodeIds", "Pinned tree nodes", c.Pins, taken.Pins)
	encrypted := &syncGroup{title: "Encrypted sensitive information", secret: true}
	together(encrypted, "connectionSecrets", "Connection credentials", c.ConnectionSecrets, taken.ConnectionSecrets, secrets)
	together(encrypted, "tunnelSecrets", "Tunnel credentials", c.TunnelSecrets, taken.TunnelSecrets, secrets)
	encrypted.lines = append(encrypted.lines, line("syncCredentials", tr("Saved sync service credentials"), secrets && taken.Credentials))
	each(encrypted, "aiConfigs", c.AI, taken.AI, secrets)
	plugins := map[string][]string{}
	names := map[string]string{}
	for _, item := range c.Plugins {
		plugins[item.Plugin] = append(plugins[item.Plugin], item.Plugin+"/"+item.Key)
		names[item.Plugin] = cmp.Or(item.Name, item.Plugin)
	}
	for _, id := range slices.Sorted(maps.Keys(plugins)) {
		encrypted.lines = append(encrypted.lines, line("pluginUiStorage", names[id], secrets, plugins[id]...))
	}
	return slices.DeleteFunc([]*syncGroup{connections, tunnels, sql, settings, encrypted, workspace}, func(g *syncGroup) bool { return len(g.lines) == 0 })
}

// selected is what the ticks stand for. Each list is there, because a missing one would
// take everything and would delete what the snapshot does not have.
func selected(groups []*syncGroup) syncSelection {
	lists := map[string]*[]string{}
	for _, list := range []string{"connections", "connectionSecrets", "tunnelProfiles", "tunnelSecrets", "savedSqlFolders", "savedSqlFiles", "desktopSettings", "editorSettings", "aiConfigs"} {
		lists[list] = &[]string{}
	}
	plugins, flags := []pluginItem{}, map[string]bool{}
	chosen := syncSelection{}
	for _, group := range groups {
		for _, line := range group.lines {
			if !line.on {
				continue
			}
			chosen.Secrets = chosen.Secrets || group.secret
			switch list := lists[line.list]; {
			case list != nil:
				*list = append(*list, line.ids...)
			case line.list == "pluginUiStorage":
				for _, id := range line.ids {
					plugin, key, _ := strings.Cut(id, "/")
					plugins = append(plugins, pluginItem{Plugin: plugin, Key: key})
				}
			case line.list == "syncCredentials":
				chosen.Credentials = true
			default:
				flags[line.list] = true
			}
		}
	}
	// Credentials go with what they are of.
	with := func(secrets, owners string) *[]string {
		kept := slices.DeleteFunc(*lists[secrets], func(id string) bool { return !slices.Contains(*lists[owners], id) })
		return &kept
	}
	sidebar, pins := flags["sidebarLayout"], flags["pinnedTreeNodeIds"]
	chosen.Connections, chosen.ConnectionSecrets = lists["connections"], with("connectionSecrets", "connections")
	chosen.Tunnels, chosen.TunnelSecrets = lists["tunnelProfiles"], with("tunnelSecrets", "tunnelProfiles")
	chosen.Folders, chosen.Files = lists["savedSqlFolders"], lists["savedSqlFiles"]
	chosen.Desktop, chosen.Editor, chosen.AI = lists["desktopSettings"], lists["editorSettings"], lists["aiConfigs"]
	chosen.Plugins, chosen.Sidebar, chosen.Pins = &plugins, &sidebar, &pins
	return chosen
}
