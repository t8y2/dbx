package main

import (
	"cmp"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"runtime"
	"slices"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/language"
	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// A page of a plugin is a web page, and the one thing here that the web engine of the system
// shows. It is loaded with the first page. The page has the files of its plugin and this
// bridge: PluginWorkbenchHost.vue and pluginHostBridge.ts.

const pluginKind tabKind = "plugin-workbench"

// pluginScheme serves a page its files. Each page has one of its own, and so no way to those
// of another plugin.
const (
	pluginScheme = "dbx-plugin"
	pluginShell  = pluginScheme + "://localhost/"
	pluginFiles  = "files/"
)

//go:embed plugin_view.html
var pluginShellPage string

// mostPageMessage is the longest message of a page: MAX_BRIDGE_PAYLOAD_BYTES, with room for
// what is around it.
const mostPageMessage = 2<<20 + 4<<10

// pluginPlace is which page of a plugin a tab is for.
type pluginPlace struct {
	Plugin       string         `json:"pluginId"`
	Contribution string         `json:"contributionId"`
	Context      map[string]any `json:"context"`
}

type pluginView struct {
	serverPage
	of    pluginPlace
	name  string // that the page gave the tab
	theme pageTheme

	view     *app.WebView
	loads    int
	address  string // of the document in the frame
	document []byte
	stop     context.CancelFunc // of the events
	shown    bool
	missing  bool // the system has no engine
	failure  string

	questions []pageQuestion
	denied    map[string]bool // the connections it may not read, until it is opened again
}

// pageQuestion is what the user has to agree to before a page gets it.
type pageQuestion struct {
	title, text, detail, agree string
	answer                     func(agreed bool)
}

// openPluginView shows a page of a plugin. It is given context, and there is one tab for each
// connection.
func (w *workspace) openPluginView(connectionID string, of pluginPlace) {
	for _, tab := range w.tabs {
		if p, ok := tab.(*pluginView); ok && p.at.ConnectionID == connectionID && p.of.Plugin == of.Plugin && p.of.Contribution == of.Contribution {
			w.activate(p)
			return
		}
	}
	w.insertTab(len(w.tabs), &pluginView{serverPage: w.serverPage(target{ConnectionID: connectionID}), of: of})
}

// openPluginConnection shows the page that belongs to a connection of a plugin.
func (w *workspace) openPluginConnection(connection *connection) {
	plugin := w.plugins.plugin(connection.PluginID)
	if plugin == nil {
		return
	}
	for _, provider := range plugin.Manifest.Contributions {
		if provider.ID == connection.Provider && provider.Workbench != "" {
			w.openPluginView(connection.ID, pluginPlace{connection.PluginID, provider.Workbench, map[string]any{
				"connectionId": connection.ID, "providerId": provider.ID, "workbenchId": randomID(),
				"connection": map[string]any{"id": connection.ID, "name": connection.Name, "host": connection.Host, "port": connection.Port},
			}})
		}
	}
}

func (w *workspace) reopenPluginView(saved savedTab) tabPage {
	p := &pluginView{serverPage: w.serverPage(saved.place())}
	if json.Unmarshal(saved.State, &p.of) != nil || p.of.Plugin == "" {
		return nil
	}
	p.title = saved.Title
	return p
}

func (p *pluginView) snapshot() savedTab {
	state, _ := json.Marshal(p.of)
	return savedTab{State: state}
}

func (*pluginView) kind() tabKind               { return pluginKind }
func (*pluginView) icon() (gfx.Icon, gfx.Color) { return lucide.Puzzle, violet500 }
func (p *pluginView) plugin() *plugin           { return p.workspace.plugins.plugin(p.of.Plugin) }

func (p *pluginView) baseTitle() string {
	label := p.of.Contribution
	if connection := p.workspace.connection(p.at.ConnectionID); connection != nil {
		label = connection.Name
	} else if contribution := p.contribution(); contribution != nil {
		label = contribution.Label
	}
	return cmp.Or(p.title, p.name, label)
}

func (p *pluginView) contribution() *pluginContribution {
	if plugin := p.plugin(); plugin != nil {
		for i := range plugin.Manifest.Contributions {
			if contribution := &plugin.Manifest.Contributions[i]; contribution.ID == p.of.Contribution {
				return contribution
			}
		}
	}
	return nil
}

func (p *pluginView) may(permission string) bool {
	plugin := p.plugin()
	return plugin != nil && slices.Contains(plugin.Manifest.Permissions, permission)
}

func (p *pluginView) closed() {
	if p.view != nil {
		p.view.Close()
		p.stop()
		p.view = nil
	}
}

// load reads the page and hands it to the engine.
func (p *pluginView) load() {
	p.closed()
	p.asked, p.shown, p.missing, p.failure, p.denied = true, false, false, "", map[string]bool{}
	p.loads++
	load, w := p.loads, p.workspace
	p.theme = currentPageTheme(w.look.dark)
	wanted := map[string]any{"plugin": p.of.Plugin, "base": pluginShell + pluginFiles, "theme": p.theme.message()}
	w.background.run(func() func() {
		var page struct {
			Entry string `json:"entry"`
			HTML  string `json:"html"`
		}
		err := w.core.call("plugins.page", wanted, &page)
		return func() {
			if p.loads != load {
				return
			}
			if err != nil {
				p.failure = err.Error()
				return
			}
			p.address, p.document = pluginShell+pluginFiles+(&url.URL{Path: page.Entry}).EscapedPath(), []byte(page.HTML)
			p.open()
		}
	})
}

func (p *pluginView) open() {
	w, own := p.workspace, p.loads
	view, err := w.web.Open(app.WebViewConfig{
		URL:    pluginShell,
		Scheme: &app.WebScheme{Name: pluginScheme, ServeAsync: p.serve()},
		// Nothing of it is kept, and it shares nothing with another page.
		Ephemeral:           true,
		BridgeMainFrameOnly: true,
		// It stays where it is. New windows and downloads are refused without a word.
		Navigate: func(to app.WebNavigation) bool {
			address, _, _ := strings.Cut(to.URL, "#")
			return address == pluginShell || address == p.address
		},
		OnMessage: func(text string) {
			if p.loads == own {
				p.hear(text)
			}
		},
		OnLoad: func(load app.WebLoad) {
			if load.Phase == app.WebLoadFinished && load.Code != app.WebLoadNoError {
				p.failure = cmp.Or(load.Description, tr("The page of the plugin did not load."))
			}
		},
		OnProcessFailed: func(app.WebProcessFailure) { p.failure = tr("The page of the plugin stopped.") },
	})
	if err != nil {
		p.missing, p.failure = errors.Is(err, app.ErrUnsupported), err.Error()
		return
	}
	ctx, stop := context.WithCancel(context.Background())
	p.view, p.stop = view, stop
	if !p.may("host.events") {
		return
	}
	w.background.run(func() func() {
		followTask(ctx, w.core.call, "plugins.events", map[string]string{"id": p.of.Plugin}, func(events []pluginEvent) {
			w.background.post(func() {
				for _, event := range events {
					if p.loads == own {
						p.tell(map[string]any{"type": "event", "method": event.Method, "params": event.Params})
					}
				}
			})
		})
		return func() {}
	})
}

type pluginEvent struct {
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

// serve answers the page's requests for files, of its own plugin only.
func (p *pluginView) serve() func(app.WebRequest, func(app.WebResponse)) {
	core, plugin := p.workspace.core, p.of.Plugin
	shell := strings.NewReplacer("{{background}}", cssColor(paper), "{{page}}", p.address).Replace(pluginShellPage)
	entry, document := strings.TrimPrefix(p.address, pluginShell), p.document
	const html = "text/html; charset=utf-8"
	return func(request app.WebRequest, respond func(app.WebResponse)) {
		switch request.Path {
		case "":
			respond(app.WebResponse{MIME: html, Data: []byte(shell), Headers: map[string]string{
				"Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src " + pluginScheme + ":",
			}})
			return
		case entry:
			respond(app.WebResponse{MIME: html, Data: document})
			return
		}
		path, ok := strings.CutPrefix(request.Path, pluginFiles)
		if !ok {
			respond(app.WebResponse{Status: 404})
			return
		}
		go func() {
			var file struct {
				MIME string `json:"mime"`
				Data []byte `json:"data"`
			}
			if unescaped, err := url.PathUnescape(path); err != nil || core.call("plugins.file", map[string]string{"plugin": plugin, "path": unescaped}, &file) != nil {
				respond(app.WebResponse{Status: 404})
				return
			}
			respond(app.WebResponse{MIME: file.MIME, Data: file.Data})
		}()
	}
}

// pageMessage is what a page says. It can say anything, and is believed nothing.
type pageMessage struct {
	Source   string          `json:"source"`
	Version  int             `json:"version"`
	Type     string          `json:"type"`
	ID       string          `json:"id"`
	Method   string          `json:"method"`
	Params   json.RawMessage `json:"params"`
	Shortcut string          `json:"shortcut"`
}

func (p *pluginView) tell(message map[string]any) {
	if p.view == nil {
		return
	}
	message["source"], message["version"] = "dbx-host", 1
	text, err := json.Marshal(message)
	if err == nil {
		p.view.PostMessage(string(text))
	}
}

func (p *pluginView) hear(text string) {
	var message pageMessage
	if len(text) > mostPageMessage || json.Unmarshal([]byte(text), &message) != nil || message.Source != "dbx-plugin" || message.Version != 1 {
		return
	}
	switch {
	case message.Type == "ready" && p.plugin() != nil:
		p.shown = true
		p.tell(map[string]any{
			"type": "init", "pluginId": p.of.Plugin, "contributionId": p.of.Contribution, "locale": language.Code(), "theme": p.theme.message(),
			"permissions": p.plugin().Manifest.Permissions, "context": p.of.Context,
			"capabilities": map[string]any{"openUrl": true, "clipboardWrite": true, "workbenchTitle": true, "dataApi": true},
		})
	case message.Type == "shortcut" && message.Shortcut == "closeTab":
		p.workspace.closeTabs([]tabPage{p})
	case message.Type == "request" && message.ID != "":
		p.request(message)
	}
}

// request does what the page asks for, or has the core do it.
func (p *pluginView) request(message pageMessage) {
	load := p.loads
	answer := func(result any, err error) {
		if p.loads != load {
			return
		}
		reply := map[string]any{"type": "response", "id": message.ID}
		if err != nil {
			reply["error"] = err.Error()
		} else {
			reply["result"] = result
		}
		p.tell(reply)
	}
	var params struct {
		Text         string `json:"text"`
		Title        string `json:"title"`
		URL          string `json:"url"`
		ConnectionID string `json:"connectionId"`
	}
	_ = json.Unmarshal(message.Params, &params) // the core reads what is not here
	forbidden := func(permission string) bool {
		if p.may(permission) {
			return false
		}
		answer(nil, fmt.Errorf("Plugin has not declared permission '%s'", permission))
		return true
	}
	switch message.Method {
	case "host.getContext":
		answer(p.of.Context, nil)
	case "host.getTitle":
		if !forbidden("host.workbench") {
			answer(fullTitle(p), nil)
		}
	case "host.setTitle":
		if !forbidden("host.workbench") {
			title := []rune(strings.TrimSpace(params.Title))
			p.name = string(title[:min(len(title), 256)])
			answer(nil, nil)
		}
	case "host.copy":
		if params.Text == "" {
			answer(nil, errors.New("host.copy requires text"))
			return
		}
		answer(map[string]bool{"success": true}, app.SetClipboardText(params.Text))
	case "host.openUrl":
		p.askURL(params.URL, answer)
	case "host.queryData":
		if !forbidden(readsData) {
			p.askData(params.ConnectionID, func(err error) {
				if err != nil {
					answer(nil, err)
				} else {
					p.pass(message, answer)
				}
			})
		}
	default:
		p.pass(message, answer)
	}
}

// pass has the core answer.
func (p *pluginView) pass(message pageMessage, answer func(any, error)) {
	w, params := p.workspace, message.Params
	if len(params) == 0 {
		params = json.RawMessage("null")
	}
	asked := map[string]any{"plugin": p.of.Plugin, "method": message.Method, "params": params}
	w.background.run(func() func() {
		var result json.RawMessage
		err := w.core.call("plugins.request", asked, &result)
		return func() { answer(result, err) }
	})
}

// askURL opens an address in the browser, if the plugin has declared its site and the user
// agrees: permittedPluginUrl.
func (p *pluginView) askURL(address string, answer func(any, error)) {
	parsed, err := url.Parse(address)
	if err != nil || len(address) > 4096 || parsed.Scheme != "https" && parsed.Scheme != "http" || parsed.Host == "" || parsed.User != nil ||
		strings.ContainsFunc(address, func(r rune) bool { return r <= ' ' || r == 0x7f || r == '\\' }) {
		answer(nil, errors.New("Invalid plugin URL"))
		return
	}
	if !p.may("host.openUrl:" + parsed.Scheme + "://" + strings.ToLower(parsed.Host)) {
		answer(nil, errors.New("Plugin URL origin is not declared in host.openUrl permissions"))
		return
	}
	if len(p.questions) > 0 {
		answer(nil, errors.New("A plugin request is already awaiting consent"))
		return
	}
	p.questions = append(p.questions, pageQuestion{
		title: tr("Open external URL"), text: trf("Plugin %s wants to open this URL in your browser.", p.plugin().Manifest.Name), detail: parsed.String(), agree: tr("Open URL in browser"),
		answer: func(agreed bool) {
			if agreed {
				p.workspace.openURL(parsed.String())
			}
			answer(map[string]bool{"opened": agreed}, nil)
		},
	})
}

var errNotGranted = errors.New("PLUGIN_DATA_ACCESS_NOT_GRANTED: the user has not granted this plugin access to the connection")

// askData has then go on once the page may read the data of a connection, which the user is
// asked once.
func (p *pluginView) askData(connectionID string, then func(error)) {
	w, plugin := p.workspace, p.of.Plugin
	connection := w.connection(connectionID)
	if connection == nil || p.denied[connectionID] {
		then(errNotGranted) // for one that is not there too, as that is not for the page to know
		return
	}
	name, load := connection.Name, p.loads
	w.background.run(func() func() {
		var grants []pluginGrant
		err := w.core.call("plugins.grants", map[string]string{"id": plugin}, &grants)
		return func() {
			switch {
			case p.loads != load || p.plugin() == nil:
				return
			case err != nil || p.denied[connectionID]:
				then(cmp.Or(err, errNotGranted))
				return
			case slices.ContainsFunc(grants, func(grant pluginGrant) bool { return grant.ID == connectionID }):
				then(nil)
				return
			}
			p.questions = append(p.questions, pageQuestion{
				title: tr("Data Access Request"), agree: tr("Allow"),
				text: trf("\"%s\" wants to read data from the connection \"%s\". While that connection is open, the plugin can run read-only queries on it until you revoke access in the Plugin Center. Allow?", p.plugin().Manifest.Name, name),
				answer: func(agreed bool) {
					if !agreed {
						p.denied[connectionID] = true
						then(errNotGranted)
						return
					}
					w.background.run(func() func() {
						err := w.core.call("plugins.grant", map[string]any{"id": plugin, "connection": connectionID, "granted": true}, new(any))
						return func() {
							w.plugins.access = pluginAccess{} // the Plugin Center reads it again
							then(err)
						}
					})
				},
			})
		}
	})
}

func (p *pluginView) declare() {
	if !p.asked && p.workspace.plugins.loaded {
		p.load()
	}
	if theme := currentPageTheme(p.workspace.look.dark); p.shown && theme != p.theme {
		p.theme = theme
		p.tell(map[string]any{"type": "env", "locale": language.Code(), "theme": theme.message()})
	}
	ui.KeyInt(p.id)
	ui.Column().Fill().Background(paper).Children(func() {
		switch {
		case p.missing:
			p.declareMissing()
		case p.failure != "":
			p.declareFailure()
		case p.workspace.plugins.loaded && p.plugin() == nil:
			declareNotice(trf("Plugin workbench '%s/%s' is unavailable", p.of.Plugin, p.of.Contribution), danger, false)
		case p.view == nil:
			declareNotice(trf("Loading %s", p.baseTitle()), mutedInk, true)
		default:
			ui.Slot().FillWidth().Basis(0).Grow(1).NativeView(p.view.ID())
		}
	})
	p.declareQuestion()
}

func (p *pluginView) declareFailure() {
	declareNotice(p.failure, danger, false)
	ui.Row().FillWidth().PadBottom(40).Center().Children(func() {
		if textButton(tr("Reload"), outlineButton, &lucide.RefreshCw).Clicked() {
			ui.After(p.load)
		}
	})
}

// declareMissing says what the page needs, and how to get it.
func (p *pluginView) declareMissing() {
	how := tr("Install WebKitGTK 4.1 and open the page again. The package is libwebkit2gtk-4.1-0 on Debian and Ubuntu, webkit2gtk4.1 on Fedora and webkit2gtk-4.1 on Arch Linux.")
	if runtime.GOOS == "windows" {
		how = tr("Install the WebView2 Runtime from Microsoft and open the page again.")
	}
	ui.Column().FillWidth().Basis(0).Grow(1).Center().Children(func() {
		ui.Column().Width(460).MaxWidth(ui.PageBounds().Width - 80).Gap(8).Items(ui.Center).Children(func() {
			ui.Icon(lucide.Puzzle).Size(32, 32).Color(mutedInk)
			ui.Wrap(tr("This page of the plugin needs the web engine of your system, which is not installed.")).TextCenter().FontSize(14).LineHeight(20).Color(ink).FillWidth()
			ui.Wrap(how).TextCenter().FontSize(12).LineHeight(18).Color(mutedInk).FillWidth()
			ui.Wrap(tr("Everything else of the plugin works without it.")).TextCenter().FontSize(12).LineHeight(18).Color(mutedInk).FillWidth()
			if textButton(tr("Try again"), outlineButton, &lucide.RefreshCw).Clicked() {
				ui.After(p.load)
			}
		})
	})
}

// declareQuestion asks the user what the page wants. It waits until the page is on screen.
func (p *pluginView) declareQuestion() {
	if len(p.questions) == 0 {
		return
	}
	question := p.questions[0]
	refuseID := dialogPart("plugin question", "refuse")
	refused, agreed := false, false
	dismissed, closed := dialog{title: question.title, icon: &lucide.Puzzle, calm: true, width: 460, focus: refuseID}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Wrap(question.text).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			if question.detail != "" {
				codeBox(question.detail)
			}
		})
	}, func() {
		ui.Spacer()
		refused = textButton(tr("Cancel"), outlineButton, nil).Hit(refuseID, tr("Cancel")).Clicked()
		agreed = textButton(question.agree, primaryButton, nil).Clicked()
	})
	if refused || agreed || dismissed || closed {
		p.questions = p.questions[1:]
		ui.After(func() { question.answer(agreed) })
	}
}

// pageTheme are the colors of the window for a page, which names them as the web client does.
type pageTheme struct {
	dark                                                            bool
	background, foreground, card, muted, mutedInk, border, input    gfx.Color
	primary, onPrimary, destructive, accent, ring, secondary, popup gfx.Color
}

func currentPageTheme(dark bool) pageTheme {
	return pageTheme{
		dark, paper, ink, barFill, muted, mutedInk, hairline, fieldLine,
		primaryInk, onPrimary, danger, muted, primaryInk, muted, paper,
	}
}

func (t pageTheme) message() map[string]any {
	appearance := "light"
	if t.dark {
		appearance = "dark"
	}
	tokens := map[string]string{"--radius-md": "6px", "--radius-lg": "8px"}
	for name, color := range map[string]gfx.Color{
		"background": t.background, "foreground": t.foreground, "card": t.card, "card-foreground": t.foreground, "popover": t.popup, "popover-foreground": t.foreground,
		"muted": t.muted, "muted-foreground": t.mutedInk, "border": t.border, "input": t.input, "primary": t.primary, "primary-foreground": t.onPrimary,
		"destructive": t.destructive, "accent": t.accent, "accent-foreground": t.foreground, "ring": t.ring, "secondary": t.secondary, "secondary-foreground": t.foreground,
	} {
		tokens["--color-"+name] = cssColor(color)
	}
	return map[string]any{"appearance": appearance, "tokens": tokens}
}

func cssColor(c gfx.Color) string {
	part := func(v float32) int { return int(v*255 + 0.5) }
	return fmt.Sprintf("rgb(%d %d %d / %.3g)", part(c.Red), part(c.Green), part(c.Blue), c.Alpha)
}
