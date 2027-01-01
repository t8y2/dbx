package main

import (
	"net/url"
	"strings"

	"github.com/vivaui/viva/ui"
)

// webSearch is the web search of the assistant as the core has it; see ai_search.rs.
type webSearch struct {
	Enabled   bool                          `json:"enabled"`
	Provider  string                        `json:"activeProvider"`
	Toggle    string                        `json:"toggleMode"`
	Providers map[string]*webSearchProvider `json:"providers"`
}

type webSearchProvider struct {
	Auth     string  `json:"authMode,omitempty"`
	Endpoint string  `json:"endpoint"`
	Key      *string `json:"apiKey"` // nil leaves the stored one
	HasKey   bool    `json:"hasKey,omitempty"`
}

const (
	perMessage = "per_message"
	stickyWeb  = "sticky"

	searchKeyAuth = "api_key"
)

// searchProviders are the services, with what the web client says about them.
var searchProviders = []struct {
	id, label, about string
	auth             [2]string // without a key, and what that is called
	endpoint, key    string    // examples
}{
	{"tavily", "Tavily", "Supports keyless search and page extraction with free-tier limits.", [2]string{"keyless", "Keyless (free)"}, "https://api.tavily.com", "tvly-..."},
	{"exa_mcp", "Exa MCP", "Free search and page fetching through Exa's hosted MCP endpoint; add an Exa API key for higher limits.", [2]string{"anonymous", "Anonymous (free)"}, "https://mcp.exa.ai/mcp", ""},
	{"deepseek", "DeepSeek", "Search and fetch pages with the DeepSeek Search & Fetch API (API key required, billed per request).", [2]string{}, "https://api.deepseek.com", "sk-..."},
	{"searxng", "SearXNG", "Search through your self-hosted SearXNG instance with JSON output enabled (page fetching is not supported).", [2]string{}, "http://localhost:8080", ""},
}

// aiSearchStatus is what the chat needs to know of it.
type aiSearchStatus struct {
	Usable bool   `json:"usable"`
	Toggle string `json:"toggleMode"`
}

// searches reports whether the next question may search the web.
func (w *workspace) searches() bool {
	status := &w.ai.settings.WebSearch
	return status.Usable && (w.ai.searching || status.Toggle == stickyWeb && w.panes.layout.WebSearch)
}

func (w *workspace) setSearching(on bool) {
	if w.ai.searching = on; w.ai.settings.WebSearch.Toggle == stickyWeb {
		w.ai.searching = false
		w.keepLayout(func(l *layout) { l.WebSearch = on })
	}
}

// searchPage is the web search in the settings. It is stored by its button.
type searchPage struct {
	form            *webSearch
	loading, saving bool
	failure         string
	keys            map[string]*string // typed, by the provider
	reveal          bool
}

func (p *searchPage) load(w *workspace) {
	p.loading, p.failure = true, ""
	w.background.run(func() func() {
		var found webSearch
		err := w.core.call("ai.webSearch", struct{}{}, &found)
		return func() {
			if p.loading = false; err != nil {
				p.failure = err.Error()
				return
			}
			p.form, p.keys = &found, map[string]*string{}
			for _, provider := range searchProviders {
				p.keys[provider.id] = new(string)
			}
		}
	})
}

func (p *searchPage) save(w *workspace) {
	provider := p.form.Providers[p.form.Provider]
	endpoint, err := url.Parse(strings.TrimSpace(provider.Endpoint))
	if err != nil || endpoint.Host == "" || endpoint.Scheme != "http" && endpoint.Scheme != "https" {
		w.toast("Enter a valid http(s) endpoint URL.")
		return
	}
	if p.needsKey() && !provider.HasKey && strings.TrimSpace(*p.keys[p.form.Provider]) == "" {
		w.toast("Enter an API key for the selected search provider.")
		return
	}
	for id, other := range p.form.Providers {
		other.Endpoint, other.Key = strings.TrimSpace(other.Endpoint), nil
		if typed := strings.TrimSpace(*p.keys[id]); typed != "" {
			other.Key = &typed
		}
	}
	p.saving = true
	form := *p.form
	w.background.run(func() func() {
		err := w.core.call("ai.saveWebSearch", form, new(any))
		return func() {
			if p.saving = false; err != nil {
				w.toaster.Show(err.Error(), "", ui.ToastError)
				return
			}
			if !form.Enabled || form.Toggle != stickyWeb {
				w.keepLayout(func(l *layout) { l.WebSearch = false })
			}
			w.ai.searching = false
			w.toast("Web search settings saved")
			w.loadAI()
			p.load(w)
		}
	})
}

// needsKey reports whether the chosen service does not work without one.
func (p *searchPage) needsKey() bool {
	return p.form.Provider == "deepseek" || p.form.Providers[p.form.Provider].Auth == searchKeyAuth
}

func (p *searchPage) declare(w *workspace) {
	ui.Column().FillWidth().Shrink(0).Gap(4).Children(func() {
		settingLabel("Web Search")
		formNote("Allow the AI assistant to search public web content and database documentation.")
	})
	if p.form == nil {
		if p.failure != "" {
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				ui.Wrap(p.failure).FontSize(12).LineHeight(16).Color(danger).Basis(0).Grow(1)
				if textButton(tr("Retry"), outlineButton, nil).Clicked() {
					p.load(w)
				}
			})
		} else if !p.loading {
			p.load(w)
		}
		return
	}
	form := p.form
	settingCard("Enable web search", "When enabled, you can turn on web search for a chat from the composer.", func() {
		settingSwitch("Enable web search", &form.Enabled, 32, 18)
	}).Shrink(0)
	settingCard("Composer button behavior", "Choose whether the composer Globe button applies only to the current message or stays on until you turn it off.", func() {
		names := map[string]string{perMessage: "Current message only", stickyWeb: "Stay on until turned off"}
		ui.Select(&form.Toggle, []string{perMessage, stickyWeb}, func(id string) string { return tr(names[id]) }).Label(tr("Composer button behavior")).Width(192).Height(32).Shrink(0)
	}).Shrink(0)
	at, ids := 0, make([]string, len(searchProviders))
	for i, provider := range searchProviders {
		if ids[i] = provider.id; provider.id == form.Provider {
			at = i
		}
	}
	formRow("Search provider", func() {
		label := func(id string) string {
			for _, provider := range searchProviders {
				if provider.id == id {
					return provider.label
				}
			}
			return id
		}
		ui.Select(&form.Provider, ids, label).Label(tr("Search provider")).Width(240).Height(32)
		formNote(searchProviders[at].about)
	})
	about, provider := &searchProviders[at], form.Providers[searchProviders[at].id]
	if about.auth[0] != "" {
		formRow("Authentication", func() {
			names := map[string]string{about.auth[0]: about.auth[1], searchKeyAuth: "API key"}
			ui.Key(about.id)
			ui.Select(&provider.Auth, []string{about.auth[0], searchKeyAuth}, func(id string) string { return tr(names[id]) }).Label(tr("Authentication")).Width(240).Height(32)
		})
	}
	formRow("Service endpoint", func() {
		ui.Key(about.id)
		ui.TextField(&provider.Endpoint, tr("Service endpoint"), about.endpoint).FillWidth().Height(32).FontSize(12)
	})
	if p.needsKey() {
		formRow("API key", func() {
			ui.Key(about.id)
			hint := about.key
			if provider.HasKey {
				hint = "Saved. Type to replace it."
			}
			passwordField(p.keys[about.id], &p.reveal, "API key", hint).FillWidth().FontSize(12)
		})
	}
	formNote("Search queries and page URLs are sent to the selected third-party service.")
	ui.Row().FillWidth().Children(func() {
		ui.Spacer()
		ui.Key("save")
		if enabled(textButton(tr("Save"), primaryButton, nil), !p.saving).Clicked() {
			p.save(w)
		}
	})
}
