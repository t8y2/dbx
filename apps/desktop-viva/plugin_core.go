package main

import (
	"bytes"
	"cmp"
	"context"
	"encoding/base64"
	"image"
	"maps"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/markdown"

	"github.com/t8y2/dbx/apps/desktop-viva/language"
)

// plugin is one that is installed; see plugins.rs.
type plugin struct {
	Manifest      pluginManifest `json:"manifest"`
	Compatibility struct {
		Compatible bool     `json:"compatible"`
		Errors     []string `json:"errors"`
	} `json:"compatibility"`
	AITools       bool     `json:"aiTools"`
	ProvidesTools bool     `json:"providesTools"`
	Connections   []string `json:"connections"` // the saved ones that need it
}

type pluginManifest struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Version     string   `json:"version"`
	Publisher   string   `json:"publisher"`
	Description string   `json:"description"`
	Icon        string   `json:"icon"`
	Source      string   `json:"source"`
	Homepage    string   `json:"homepage"`
	Permissions []string `json:"permissions"`
	Entrypoints struct {
		UI      *struct{} `json:"ui"`
		Backend *struct{} `json:"backend"`
	} `json:"entrypoints"`
	Contributions []pluginContribution              `json:"contributions"`
	Capabilities  []pluginCapability                `json:"capabilities"`
	Localizations map[string]pluginLocalizationText `json:"localizations"`
}

// pluginContribution is a part of DBX that the plugin adds to.
type pluginContribution struct {
	Type        string `json:"type"`
	ID          string `json:"id"`
	Label       string `json:"label"`
	Description string `json:"description"`
	Workbench   string `json:"workbench"` // the page of a connection

	// The files of a connection that has no page, and what their provider has.
	Filesystem string   `json:"filesystem_provider"`
	Schemes    []string `json:"schemes"`
	Root       string   `json:"root_uri"`

	// What a connection-provider has; see plugin_connection.go.
	Icon         string         `json:"icon"`
	DatabaseType string         `json:"database_type"`
	Fields       []pluginField  `json:"fields"`
	Actions      []pluginAction `json:"actions"`

	// What a command, its places, and an entry of a menu have; see plugin_commands.go.
	Action       *commandAction  `json:"action"`
	Enablement   *pluginRequires `json:"enablement"`
	Items        []placement     `json:"items"`
	Menu         string          `json:"menu"`
	Dynamic      bool            `json:"dynamic"` // the plugin makes the entries
	Capabilities []string        `json:"capabilities"`
}

type pluginCapability struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Kind  string `json:"kind"`
}

type pluginLocalizationText struct {
	Name          string `json:"name"`
	Description   string `json:"description"`
	Contributions map[string]struct {
		Label       string `json:"label"`
		Description string `json:"description"`
		Fields      map[string]struct {
			Label       string            `json:"label"`
			Description string            `json:"description"`
			Placeholder string            `json:"placeholder"`
			Options     map[string]string `json:"options"`
		} `json:"fields"`
		Actions map[string]struct {
			Label       string `json:"label"`
			Description string `json:"description"`
		} `json:"actions"`
	} `json:"contributions"`
}

// localize puts the texts in the language of the user in place of the others.
func (m *pluginManifest) localize(code string) {
	short, _, _ := strings.Cut(code, "-")
	text, ok := m.Localizations[code]
	if !ok {
		text = m.Localizations[short]
	}
	m.Name, m.Description = firstText(text.Name, m.Name), firstText(text.Description, m.Description)
	for i := range m.Contributions {
		part := &m.Contributions[i]
		other := text.Contributions[part.ID]
		part.Label, part.Description = firstText(other.Label, part.Label), firstText(other.Description, part.Description)
		for i := range part.Fields {
			field := &part.Fields[i]
			other := other.Fields[field.Key]
			field.Label, field.Description = firstText(other.Label, field.Label), firstText(other.Description, field.Description)
			field.Placeholder = firstText(other.Placeholder, field.Placeholder)
			for i := range field.Options {
				field.Options[i].Label = firstText(other.Options[field.Options[i].Value], field.Options[i].Label)
			}
		}
		for i := range part.Actions {
			action := &part.Actions[i]
			other := other.Actions[action.ID]
			action.Label, action.Description = firstText(other.Label, action.Label), firstText(other.Description, action.Description)
		}
	}
}

// pluginOffer is a plugin of a repository.
type pluginOffer struct {
	ID          string           `json:"id"`
	Name        string           `json:"name"`
	Description string           `json:"description"`
	Publisher   string           `json:"publisher"`
	Verified    bool             `json:"verified"`
	Icon        string           `json:"icon"`
	Tags        []string         `json:"tags"`
	Permissions []string         `json:"permissions"`
	Tools       bool             `json:"mcpTools"`
	Source      string           `json:"source"`
	Homepage    string           `json:"homepage"`
	License     string           `json:"license"`
	Latest      string           `json:"latestVersion"`
	Versions    []pluginVersion  `json:"versions"`
	Repository  pluginRepository `json:"repository"`
	Target      string           `json:"target"`
	Status      offerStatus      `json:"status"`
	Native      bool             `json:"native"`
	Installed   string           `json:"installed"` // its version, if it is
	Released    string           `json:"released"`
	First       string           `json:"firstReleased"`
	Requirement string           `json:"requirement"`
	Change      *sourceChange    `json:"change"`
}

type pluginVersion struct {
	Version  string `json:"version"`
	Released string `json:"releasedAt"`
	Notes    string `json:"releaseNotes"`

	text *markdown.State
}

// sourceChange says that an update comes from elsewhere: each has the old and the new.
type sourceChange struct {
	Repository [2]string `json:"repository"`
	Publisher  [2]string `json:"publisher"`
	SigningKey [2]string `json:"signingKey"`
}

type pluginRepository struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Kind    string `json:"kind"`
	Catalog string `json:"catalogUrl,omitempty"`
	Enabled bool   `json:"enabled"`
	Managed bool   `json:"managed"`
}

type pluginKey struct {
	ID     string `json:"keyId"`
	Public string `json:"publicKey"`
}

type offerStatus string

const (
	offerNew          offerStatus = "install"
	offerInstalled    offerStatus = "installed"
	offerUpdate       offerStatus = "update"
	offerUnsupported  offerStatus = "unsupported"
	offerTooNew       offerStatus = "requires-newer-dbx"
	offerIncompatible offerStatus = "incompatible"
)

var offerLabels = map[offerStatus]string{
	offerNew: "Install", offerInstalled: "Installed", offerUpdate: "Update", offerUnsupported: "Unsupported",
	offerTooNew: "Needs newer DBX", offerIncompatible: "Incompatible",
}

func (o *pluginOffer) key() string { return o.Repository.ID + ":" + o.ID }

// takes reports whether it can be installed here.
func (o *pluginOffer) takes() bool { return o.Status == offerNew || o.Status == offerUpdate }

// obstacle is why it cannot be.
func (o *pluginOffer) obstacle() string {
	switch {
	case o.Status == offerTooNew && o.Requirement != "":
		return trf("This version requires %s.", o.Requirement)
	case o.Status == offerTooNew:
		return tr("This version needs a newer DBX release.")
	case o.Status == offerIncompatible:
		return tr("This version is not compatible with this DBX build.")
	}
	return ""
}

func (o *pluginOffer) contains(query string) bool {
	for _, text := range append([]string{o.ID, o.Name, o.Description, o.Publisher, o.Repository.Name}, o.Tags...) {
		if strings.Contains(strings.ToLower(text), query) {
			return true
		}
	}
	return false
}

// The orders of the marketplace.
const (
	byOfferName    = "name"
	byOfferUpdate  = "recently-updated"
	byOfferListing = "recently-listed"
	updatesFirst   = "updates-first"
)

func sortOffers(offers []*pluginOffer, order string) {
	slices.SortStableFunc(offers, func(a, b *pluginOffer) int {
		byName := cmp.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
		switch order {
		case byOfferListing:
			return cmp.Or(cmp.Compare(b.First, a.First), byName)
		case updatesFirst:
			if first := a.Status == offerUpdate; first != (b.Status == offerUpdate) {
				return map[bool]int{true: -1, false: 1}[first]
			}
			fallthrough
		case byOfferUpdate:
			return cmp.Or(cmp.Compare(b.Released, a.Released), byName)
		}
		return byName
	})
}

// sensitivePermissions hand the user's data to the plugin without asking each time.
var sensitivePermissions = []string{"host.clipboard:read", "host.observe:queries", "host.observe:ai"}

// pluginStore is the Plugin Center and what it knows.
type pluginStore struct {
	open, front bool
	tab         pluginTab

	installed []*plugin
	providers []*pluginProvider
	menus     pluginMenus

	shortcutBar shortcutState
	loaded      bool
	access      pluginAccess
	offers      []*pluginOffer
	problems    [][2]string // repositories that could not be read, and why
	offering    bool        // they are being read
	offered     bool        // they were
	failure     string
	load        int

	search     string
	publisher  string
	repository string // "" for all
	detail     *pluginOffer
	detailTab  string
	chosen     string // the installed plugin that is shown
	asks       *installQuestion
	removing   *plugin
	rolling    *plugin

	busy     string // the plugin that is worked on, or what is installed from elsewhere
	received int64
	expected int64
	queue    []*pluginOffer // the updates to come

	repositories []pluginRepository
	keys         []pluginKey
	form         pluginForm
	icons        map[string]*pluginIcon
}

// pluginForm are the fields of the settings.
type pluginForm struct {
	url               string
	id, name, catalog string
	keyID, key        string
	dropped           ui.FileDropState
}

// installRequest is a package to install, from one of these places.
type installRequest struct {
	Offer         *installOffer `json:"offer,omitempty"`
	Path          string        `json:"path,omitempty"`
	URL           string        `json:"url,omitempty"`
	AllowUnsigned bool          `json:"allowUnsigned,omitempty"`
}

type installOffer struct {
	Repository  string `json:"repositoryId"`
	Plugin      string `json:"pluginId"`
	Version     string `json:"version"`
	AllowChange bool   `json:"allowSourceChange"`
}

// installNews is how far an installation is, or what it installed.
type installNews struct {
	Downloaded int64  `json:"downloaded"`
	Total      *int64 `json:"total"`
	ID         string `json:"id"`
	Name       string `json:"name"`
	Version    string `json:"version"`
}

// readPlugins reads what is installed, and then what the repositories offer.
func (w *workspace) readPlugins(offers bool) {
	s := &w.plugins
	w.background.run(func() func() {
		var installed []*plugin
		err := w.core.call("plugins.list", struct{}{}, &installed)
		return func() {
			if err != nil {
				w.report(err)
				return
			}
			for _, plugin := range installed {
				plugin.Manifest.localize(language.Code())
			}
			s.installed, s.loaded = installed, true
			s.readProviders()
			s.settle()
			if offers {
				w.readOffers()
			}
		}
	})
}

// settle tells the offers what is installed by now, which the catalogs take a while for.
func (s *pluginStore) settle() {
	for _, offer := range s.offers {
		installed := s.plugin(offer.ID)
		switch {
		case installed == nil && offer.Installed != "":
			offer.Installed, offer.Status, offer.Change = "", offerNew, nil
		case installed != nil && installed.Manifest.Version == offer.Latest:
			offer.Installed, offer.Status = offer.Latest, offerInstalled
		}
	}
}

func (w *workspace) readOffers() {
	s := &w.plugins
	s.load++
	load := s.load
	s.offering, s.failure = true, ""
	w.background.run(func() func() {
		var found struct {
			Plugins  []*pluginOffer `json:"plugins"`
			Problems [][2]string    `json:"problems"`
		}
		err := w.core.call("plugins.offers", map[string]string{"locale": language.Code()}, &found)
		return func() {
			if s.load != load {
				return
			}
			if s.offering = false; err != nil {
				s.failure = err.Error()
				return
			}
			s.offers, s.problems, s.offered = found.Plugins, found.Problems, true
			if s.detail != nil {
				s.detail = s.offer(s.detail.key())
			}
		}
	})
}

func (s *pluginStore) offer(key string) *pluginOffer {
	if i := slices.IndexFunc(s.offers, func(offer *pluginOffer) bool { return offer.key() == key }); i >= 0 {
		return s.offers[i]
	}
	return nil
}

func (s *pluginStore) plugin(id string) *plugin {
	if i := slices.IndexFunc(s.installed, func(plugin *plugin) bool { return plugin.Manifest.ID == id }); i >= 0 {
		return s.installed[i]
	}
	return nil
}

// update is the offer that is newer than an installed plugin, from the repository that is
// trusted more or else has the newer one: buildInstalledUpdateIndex.
func (s *pluginStore) update(id string) *pluginOffer {
	var best *pluginOffer
	for _, offer := range s.offers {
		if offer.ID == id && offer.Status == offerUpdate && (best == nil || offer.Verified && !best.Verified ||
			offer.Verified == best.Verified && offer.Released > best.Released) {
			best = offer
		}
	}
	return best
}

func (s *pluginStore) updates() []*pluginOffer {
	var found []*pluginOffer
	for _, plugin := range s.installed {
		if offer := s.update(plugin.Manifest.ID); offer != nil {
			found = append(found, offer)
		}
	}
	return found
}

// wantOffer installs or updates a plugin once the user knows what it is allowed.
func (w *workspace) wantOffer(offer *pluginOffer) {
	s := &w.plugins
	if s.busy != "" || !offer.takes() {
		return
	}
	question := &installQuestion{offer: offer, permissions: offer.Permissions}
	if installed := s.plugin(offer.ID); installed != nil {
		question.permissions = slices.DeleteFunc(slices.Clone(offer.Permissions), func(permission string) bool {
			return slices.Contains(installed.Manifest.Permissions, permission)
		})
		if len(question.permissions) == 0 && offer.Change == nil {
			w.installOffer(offer) // the user has agreed to all of it before
			return
		}
	}
	s.asks = question
}

func (w *workspace) installOffer(offer *pluginOffer) {
	w.install(offer.key(), installRequest{Offer: &installOffer{offer.Repository.ID, offer.ID, offer.Latest, offer.Change != nil}})
}

// install installs a package and tells the user.
func (w *workspace) install(busy string, request installRequest) {
	s := &w.plugins
	s.busy, s.received, s.expected = busy, 0, 0
	updating := request.Offer != nil && s.plugin(request.Offer.Plugin) != nil
	w.background.run(func() func() {
		var done installNews
		hear := func(updates []installNews) {
			for _, news := range updates {
				if news.ID != "" {
					done = news
					continue
				}
				w.background.post(func() {
					if s.received = news.Downloaded; news.Total != nil {
						s.expected = *news.Total
					}
				})
			}
		}
		news := followTask(context.Background(), w.core.call, "plugins.install", request, hear)
		hear(news.Updates)
		return func() {
			s.busy = ""
			if news.State == taskFailed {
				s.queue = nil
				w.toaster.Show(pluginFailure(news.Error), "", ui.ToastError)
			} else {
				text := "Installed %s %s"
				if updating {
					text = "Updated %s to %s"
				}
				w.toaster.Show(trf(text, done.Name, done.Version), "", ui.ToastSuccess)
				s.forgetIcons(done.ID)
				s.chosen = done.ID
				if request.URL != "" {
					s.form.url = ""
				}
				if request.Offer == nil {
					s.tab = installedPlugins
				}
			}
			w.pluginsChanged()
			if len(s.queue) > 0 {
				next := s.queue[0]
				s.queue = s.queue[1:]
				w.installOffer(next)
			}
		}
	})
}

// pluginsChanged reads all again that depends on what is installed.
func (w *workspace) pluginsChanged() { w.readPlugins(w.plugins.offered) }

// updatePlugins updates all plugins that ask for nothing new, one after the other.
func (w *workspace) updatePlugins() {
	s := &w.plugins
	var left []string
	for _, offer := range s.updates() {
		if offer.Change != nil || slices.ContainsFunc(offer.Permissions, func(permission string) bool {
			return !slices.Contains(s.plugin(offer.ID).Manifest.Permissions, permission)
		}) {
			left = append(left, offer.Name)
		} else {
			s.queue = append(s.queue, offer)
		}
	}
	if len(left) > 0 {
		w.toaster.Show(trf("These plugins want more than before and are updated one by one: %s", strings.Join(left, ", ")), "", ui.ToastDefault)
	}
	if len(s.queue) > 0 {
		next := s.queue[0]
		s.queue = s.queue[1:]
		w.installOffer(next)
	}
}

// changePlugin does something to an installed plugin, and says said about it.
func (w *workspace) changePlugin(id, method string, params any, said func(result string) string) {
	s := &w.plugins
	s.busy = id
	w.background.run(func() func() {
		var result *string
		err := w.core.call(method, params, &result)
		return func() {
			if s.busy = ""; err != nil {
				w.toaster.Show(pluginFailure(err.Error()), "", ui.ToastError)
			} else if said != nil {
				text := ""
				if result != nil {
					text = *result
				}
				s.forgetIcons(id)
				w.toaster.Show(said(text), "", ui.ToastSuccess)
			}
			w.pluginsChanged()
		}
	})
}

// pluginFailures are what the core says about plugins, in the words of the web client:
// backend-errors.ts.
var pluginFailures = []struct {
	pattern *regexp.Regexp
	text    string
}{
	{regexp.MustCompile(`^Plugin update is in progress\.`), "This plugin is being updated. Try again after the update finishes."},
	{regexp.MustCompile(`^Plugin update blocked by active operations\.`), "Wait for this plugin's active operations to finish before updating or rolling back."},
	{regexp.MustCompile(`^Plugin update blocked by active connections: ([\s\S]+)$`), "Close these connections before updating or rolling back the plugin: %s"},
	{regexp.MustCompile(`^Cannot uninstall plugin '(.+?)' while these connections still use it: ([\s\S]+)$`), "Cannot uninstall plugin '%s' while these connections still use it: %s. Delete these connections first, then uninstall again."},
	{regexp.MustCompile(`^Plugin update source change requires confirmation:`), "The update source has changed. Confirm the change in the Plugin Center first."},
	{regexp.MustCompile(`^Plugin downgrade to version .+ is not allowed`), "Downgrading to an older plugin version is not allowed."},
}

func pluginFailure(message string) string {
	for _, failure := range pluginFailures {
		if match := failure.pattern.FindStringSubmatch(message); match != nil {
			values := make([]any, len(match)-1)
			for i := range values {
				values[i] = match[i+1]
			}
			return trf(failure.text, values...)
		}
	}
	return message
}

// readRepositories reads what the settings of the page show.
func (w *workspace) readRepositories() {
	s := &w.plugins
	w.background.run(func() func() {
		var repositories []pluginRepository
		var keys []pluginKey
		err := w.core.call("plugins.repositories", struct{}{}, &repositories)
		if err == nil {
			err = w.core.call("plugins.keys", struct{}{}, &keys)
		}
		return func() {
			w.report(err)
			s.repositories, s.keys = repositories, keys
		}
	})
}

// changeRepositories changes the repositories or their keys.
func (w *workspace) changeRepositories(method string, params any, said string, done func()) {
	w.background.run(func() func() {
		err := w.core.call(method, params, new(any))
		return func() {
			if err != nil {
				w.toaster.Show(pluginFailure(err.Error()), "", ui.ToastError)
				return
			}
			done()
			w.toaster.Show(said, "", ui.ToastSuccess)
			w.readRepositories()
			w.readOffers()
		}
	})
}

// pluginIcon is an icon, or nothing when it could not be read.
type pluginIcon struct{ picture gfx.Bitmap }

func (s *pluginStore) forgetIcons(id string) {
	maps.DeleteFunc(s.icons, func(key string, _ *pluginIcon) bool { return strings.HasPrefix(key, id+"/") })
}

// pluginIcon is the picture of a plugin or of a part of it. It is read when it is first wanted.
func (w *workspace) pluginIcon(id, icon string) gfx.Bitmap {
	s := &w.plugins
	if icon == "" {
		return gfx.Bitmap{}
	}
	key := id + "/" + icon
	if strings.HasPrefix(icon, "https://") {
		key = icon
	}
	if known := s.icons[key]; known != nil {
		return known.picture
	}
	if s.icons == nil {
		s.icons = map[string]*pluginIcon{}
	}
	entry := &pluginIcon{}
	s.icons[key] = entry
	w.background.run(func() func() {
		var data []byte
		var text string
		if w.core.call("plugins.icon", map[string]string{"id": id, "icon": icon}, &text) == nil {
			data, _ = base64.StdEncoding.DecodeString(text)
		}
		picture, _, err := image.Decode(bytes.NewReader(data))
		if err != nil {
			return func() {}
		}
		bitmap := toBitmap(picture)
		return func() { entry.picture = bitmap }
	})
	return gfx.Bitmap{}
}

// releaseDate is a date of a catalog for people.
func releaseDate(text string) string {
	at, err := time.Parse(time.RFC3339, text)
	if err != nil {
		if at, err = time.Parse(time.DateOnly, text); err != nil {
			return ""
		}
	}
	if language.Code() == "en" {
		return at.Local().Format("Jan 2, 2006")
	}
	return at.Local().Format(time.DateOnly)
}
