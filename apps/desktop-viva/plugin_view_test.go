package main

import "testing"

func TestAPageOpensOnlyDeclaredSites(t *testing.T) {
	plugin := &plugin{}
	plugin.Manifest.ID, plugin.Manifest.Permissions = "a", []string{"host.openUrl:https://good.test", "host.openUrl:http://local.test:81"}
	w := &workspace{}
	w.plugins.installed = append(w.plugins.installed, plugin)
	for address, asks := range map[string]bool{
		"https://good.test/a?b=1": true, "https://GOOD.test/": true, "http://local.test:81/": true,
		"http://good.test/": false, "https://good.test:8443/": false, "https://bad.test/": false, "https://good.test@bad.test/": false,
		"https://me@good.test/": false, "file:///etc/passwd": false, "javascript:alert(1)": false, "https://good.test/ b": false, `https:\\good.test`: false, "": false,
	} {
		p := &pluginView{serverPage: w.serverPage(target{}), of: pluginPlace{Plugin: "a"}}
		refused := false
		p.askURL(address, func(_ any, err error) { refused = err != nil })
		if len(p.questions) == 1 != asks || refused == asks {
			t.Errorf("%q: asks %v, refused %v", address, len(p.questions) == 1, refused)
		}
	}
}

func TestAPluginTabComesBack(t *testing.T) {
	w := &workspace{}
	p := &pluginView{serverPage: w.serverPage(target{ConnectionID: "c"}), of: pluginPlace{Plugin: "a", Contribution: "a.main", Context: map[string]any{"connectionId": "c"}}}
	p.group = &editorGroup{}
	again, ok := w.reopenPluginView(saveTab(p)).(*pluginView)
	if !ok || again.at != p.at || again.of.Plugin != "a" || again.of.Contribution != "a.main" || again.of.Context["connectionId"] != "c" {
		t.Errorf("came back as %+v", again)
	}
	if w.reopenPluginView(savedTab{Kind: pluginKind}) != nil {
		t.Error("a tab without a plugin came back")
	}
}
