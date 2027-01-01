package main

import (
	"strings"
	"testing"
)

func testPlugins() *pluginStore {
	return &pluginStore{
		installed: []*plugin{{Manifest: pluginManifest{ID: "a", Version: "1.0.0", Permissions: []string{"host.events"}}}},
		offers: []*pluginOffer{
			{ID: "a", Name: "Beta", Latest: "2.0.0", Installed: "1.0.0", Status: offerUpdate, Released: "2026-03-01", First: "2025-01-01", Repository: pluginRepository{ID: "x"}},
			{ID: "a", Name: "Beta", Latest: "1.5.0", Installed: "1.0.0", Status: offerUpdate, Verified: true, Released: "2026-02-01", First: "2025-02-01", Repository: pluginRepository{ID: "y"}},
			{ID: "b", Name: "alpha", Latest: "1.0.0", Status: offerNew, Released: "2026-01-01", First: "2026-01-01", Tags: []string{"Redis"}},
		},
	}
}

func TestUpdateComesFromTheTrustedRepository(t *testing.T) {
	s := testPlugins()
	if got := s.update("a"); got == nil || got.Latest != "1.5.0" || len(s.updates()) != 1 {
		t.Errorf("got %+v", got)
	}
	s.installed[0].Manifest.Version = "1.5.0"
	if s.settle(); s.offers[1].Status != offerInstalled || s.update("a").Latest != "2.0.0" {
		t.Errorf("got %+v", s.offers[1])
	}
	s.installed = nil
	if s.settle(); s.offers[0].Status != offerNew || s.offers[0].Installed != "" {
		t.Errorf("got %+v once it is gone", s.offers[0])
	}
}

func TestOffersAreSortedAndFound(t *testing.T) {
	s := testPlugins()
	for order, want := range map[string]string{
		byOfferName: "alpha Beta Beta", byOfferUpdate: "Beta Beta alpha", byOfferListing: "alpha Beta Beta", updatesFirst: "Beta Beta alpha",
	} {
		sortOffers(s.offers, order)
		var names []string
		for _, offer := range s.offers {
			names = append(names, offer.Name)
		}
		if got := strings.Join(names, " "); got != want {
			t.Errorf("%s: got %s, want %s", order, got, want)
		}
	}
	if offer := testPlugins().offers[2]; !offer.contains("redis") || offer.contains("mysql") {
		t.Error("a tag is not searched")
	}
}

func TestPluginIsInstalledOnlyWithWhatTheUserAllowed(t *testing.T) {
	w := testWorkspace()
	w.plugins = *testPlugins()
	offer := w.plugins.offers[2]
	offer.Permissions, offer.Native = []string{"host.data:read"}, true
	if w.wantOffer(offer); w.plugins.asks == nil || len(w.plugins.asks.permissions) != 1 || w.plugins.busy != "" {
		t.Errorf("a new one is not asked about: %+v", w.plugins.asks)
	}
	w.plugins.asks = nil
	offer = w.plugins.offers[0]
	offer.Permissions = []string{"host.events", "host.clipboard:read"}
	if w.wantOffer(offer); w.plugins.asks == nil || strings.Join(w.plugins.asks.permissions, " ") != "host.clipboard:read" || w.plugins.busy != "" {
		t.Errorf("more than before is not asked about: %+v", w.plugins.asks)
	}
	w.plugins.asks = nil
	offer.Permissions, offer.Change = nil, &sourceChange{}
	if w.wantOffer(offer); w.plugins.asks == nil || w.plugins.busy != "" {
		t.Error("another source is not asked about")
	}
}

func TestPluginSpeaksTheLanguageOfTheUser(t *testing.T) {
	m := pluginManifest{
		Name: "Files", Contributions: []pluginContribution{{ID: "main", Label: "Open"}},
		Localizations: map[string]pluginLocalizationText{"zh-CN": {Name: "文件"}, "zh": {}},
	}
	if m.localize("zh-CN"); m.Name != "文件" || m.Contributions[0].Label != "Open" {
		t.Errorf("got %+v", m)
	}
	if got := pluginFailure("Plugin update blocked by active connections: Shop"); got != "Close these connections before updating or rolling back the plugin: Shop" {
		t.Errorf("got %q", got)
	}
}
