package main

import (
	"cmp"
	"encoding/json"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const nacosKind tabKind = "nacos"

// nacosConsole is the tab of a namespace: its configurations and its services. What it
// shows and how it behaves follows NacosAdminConsole.vue.
type nacosConsole struct {
	serverPage
	name    string // of the namespace
	info    *nacosInfo
	failure string // why there is no info
	asking  bool

	side     nacosSide
	split    ui.SplitterState
	room     float32
	configs  nacosConfigs
	editor   nacosEditor
	services nacosServices

	history  nacosHistory
	search   nacosSearch
	replace  nacosReplace
	transfer nacosTransfer
	captcha  nacosCaptcha
	diff     diffDialog
}

type nacosSide string

const (
	nacosConfigSide  nacosSide = "configs"
	nacosServiceSide nacosSide = "services"
)

const (
	nacosListShare           = 0.42
	nacosListLeast, nacosMin = 0.28, 0.2
)

// openNacos shows the tab of a namespace.
func (w *workspace) openNacos(at target, name string) *nacosConsole {
	page := showPage(w, at, func() *nacosConsole { return newNacosConsole(w, at, name) })
	page.name = cmp.Or(name, page.name)
	return page
}

func newNacosConsole(w *workspace, at target, name string) *nacosConsole {
	p := &nacosConsole{serverPage: w.serverPage(at), name: name, side: nacosConfigSide}
	p.split.Ratio = nacosListShare
	if share := w.panes.layout.NacosListShare; share >= nacosListLeast && share <= 1-nacosMin {
		p.split.Ratio = share
	}
	p.configs.init(p)
	p.editor.init(p)
	p.services.init(p)
	p.history.page, p.search.page, p.replace.page, p.transfer.page = p, p, p, p
	p.captcha = nacosCaptcha{workspace: w, connection: at.ConnectionID, probed: func() { p.probe(func() {}) }}
	return p
}

func (*nacosConsole) kind() tabKind { return nacosKind }

func (*nacosConsole) icon() (gfx.Icon, gfx.Color) { return lucide.Network, sky }

func (p *nacosConsole) baseTitle() string {
	return cmp.Or(p.title, p.workspace.connectionName(p.at.ConnectionID)+":"+p.label())
}

func (p *nacosConsole) facts() [][2]string {
	return [][2]string{{"Connection:", p.workspace.connectionName(p.at.ConnectionID)}, {"Namespace", p.label()}}
}

// label is what the namespace is called.
func (p *nacosConsole) label() string { return cmp.Or(p.name, p.at.Database, "public") }

func (p *nacosConsole) readOnly() bool { return p.workspace.readOnlyNow(p.at.ConnectionID) }

func (p *nacosConsole) look() nacosLook {
	if c := p.workspace.connection(p.at.ConnectionID); c != nil {
		return c.nacosLook()
	}
	return nacosLook{}
}

func (p *nacosConsole) focusSearch() {
	if p.side == nacosConfigSide && p.editor.code.focused {
		p.editor.code.find.openFind()
		return
	}
	p.configs.seeking, p.services.seeking = p.side == nacosConfigSide, p.side == nacosServiceSide
}

func (p *nacosConsole) load() {
	p.asked = true
	p.probe(func() {
		p.configs.load(p.configs.page)
		p.services.load(p.services.page)
		p.editor.reopen()
	})
}

// probe asks what the server can do and then goes on, also when it does not tell.
func (p *nacosConsole) probe(then func()) {
	p.asking, p.failure = true, ""
	askNacos(p.workspace, "info", p.at.ConnectionID, nil, func(info nacosInfo, err error) {
		if p.asking = false; err != nil {
			p.failure = err.Error()
		} else {
			p.info = &info
			p.workspace.noteQueried(p.at.ConnectionID)
		}
		then()
	})
}

// A configuration that was changed here is a draft for the server.
func (p *nacosConsole) drafted() bool              { return p.editor.changed() }
func (p *nacosConsole) unsaved() bool              { return p.drafted() }
func (p *nacosConsole) save(done func(bool))       { p.editor.publish(done) }
func (p *nacosConsole) saveDrafts(done func(bool)) { p.editor.publish(done) }
func (p *nacosConsole) discardDrafts()             { p.editor.discard() }
func (p *nacosConsole) closed()                    { p.search.stop() }

// nacosState is what comes back with the tab: what was looked for and the configuration
// that was open, but no content.
type nacosState struct {
	Name     string          `json:"namespaceName,omitempty"`
	Side     nacosSide       `json:"activeTab,omitempty"`
	DataID   string          `json:"configDataId,omitempty"`
	Group    *string         `json:"configGroup,omitempty"`
	AppName  string          `json:"configAppName,omitempty"`
	Page     int             `json:"configPageNo,omitempty"`
	Services string          `json:"serviceName,omitempty"`
	Groups   string          `json:"serviceGroup,omitempty"`
	Open     *nacosConfigKey `json:"config,omitempty"`
}

func (p *nacosConsole) snapshot() savedTab {
	c, s := &p.configs, &p.services
	group := c.group.Text()
	state := nacosState{p.name, p.side, c.dataID.Text(), &group, c.application.Text(), c.page, s.name.Text(), s.group.Text(), p.editor.openKey()}
	data, _ := json.Marshal(state)
	return savedTab{State: data}
}

func (w *workspace) reopenNacos(saved savedTab) tabPage {
	var state nacosState
	_ = json.Unmarshal(saved.State, &state) // a tab without a search is as good
	p := newNacosConsole(w, saved.place(), state.Name)
	p.title = saved.Title
	if state.Side == nacosServiceSide {
		p.side = state.Side
	}
	p.configs.dataID.SetText(state.DataID)
	if state.Group != nil {
		p.configs.group.SetText(*state.Group)
	}
	p.configs.application.SetText(state.AppName)
	p.configs.page = max(state.Page, 1)
	p.services.name.SetText(state.Services)
	p.services.group.SetText(state.Groups)
	p.editor.last = state.Open
	return p
}

func (p *nacosConsole) declare() {
	if !p.asked {
		p.load()
	}
	ui.Key("nacos")
	ui.Column().Fill().Background(paper).Children(func() {
		p.declareHead()
		p.declareSides()
		ui.Row().FillWidth().Basis(0).Grow(1).MinHeight(0).Draw(func(d *ui.DrawContext) {
			if p.room != d.Rect.Width {
				p.room = d.Rect.Width
				d.Canvas.RequestFrame()
			}
		}).Children(func() {
			list, detail := p.configs.declare, p.editor.declare
			if p.side == nacosServiceSide {
				list, detail = p.services.declareList, p.services.declareDetail
			}
			ui.Key(string(p.side))
			ui.Column().Width(p.room * p.split.Ratio).Shrink(0).FillHeight().Children(list)
			before := p.split.Ratio
			ui.SplitterBase(&p.split).Mins(p.room*nacosListLeast, p.room*nacosMin).Label(tr("Resize panel")).SplitterThickness(4).Draw(func(d *ui.DrawContext) {
				if d.State.Hovered || d.State.Pressed {
					d.Canvas.Fill(d.Rect, blue500)
				}
				d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: 1, Height: d.Rect.Height}, hairline)
			})
			if before != p.split.Ratio && p.room > 0 && !p.split.Dragging() {
				p.workspace.keepLayout(func(l *layout) { l.NacosListShare = p.split.Ratio })
			}
			ui.Column().Basis(0).Grow(1).MinWidth(0).FillHeight().Children(detail)
		})
	})
	p.editor.declareDialogs()
	p.services.declareDialogs()
	p.history.declare()
	p.search.declare()
	p.replace.declare()
	p.transfer.declare()
	p.captcha.declare()
	p.diff.declare(p.workspace)
}

// nacosBadge is a word in a frame.
func nacosBadge(text string, tint, line gfx.Color) ui.Box {
	return ui.Row().Height(20).PadX(8).Radius(10).Border(1, line).Shrink(0).Items(ui.Center).Children(func() {
		ui.Text(text).FontSize(12).Weight(gfx.WeightMedium).Color(tint).Ellipsis()
	})
}

// declareHead says what server and namespace this is, with what can be done with all of it.
func (p *nacosConsole) declareHead() {
	w := p.workspace
	ui.Flow().FillWidth().Shrink(0).PadX(12).PadY(8).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Row().Height(32).Gap(8).Items(ui.Center).MinWidth(0).Children(func() {
			ui.Icon(lucide.Network).Size(16, 16).Shrink(0).Color(sky)
			address := tr("Nacos")
			if p.info != nil {
				address = cmp.Or(p.info.Shown, p.info.Address, address)
			}
			ui.Text(address).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
			if p.info != nil && p.info.Version != "" {
				nacosBadge(p.info.Version, ink, muted).Background(muted)
			}
			nacosBadge(p.label(), ink, hairline)
			if id := p.at.Database; id != "" && id != p.label() {
				nacosBadge(id, ink, hairline).MaxWidth(288)
			}
			if c := w.connection(p.at.ConnectionID); c != nil {
				if production, _ := c.production(publicNamespace(p.at.Database)); production {
					nacosBadge(tr("Production"), danger, danger.WithAlpha(0.4)).Background(danger.WithAlpha(0.1))
				}
			}
			if p.readOnly() {
				nacosBadge(tr("Read only"), ink, hairline)
			}
		})
		if p.failure != "" {
			ui.Row().Height(32).Gap(8).Items(ui.Center).MaxWidth(420).Children(func() {
				ui.Text(p.failure).FontSize(12).Color(danger).Ellipsis()
				if enabled(squareButton("Retry connection info probe", lucide.RefreshCw), !p.asking).Clicked() {
					ui.After(func() { p.probe(func() {}) })
				}
			})
		}
		look := p.look()
		console := look.console()
		open := enabled(nacosButton("Open Console", &lucide.ExternalLink), console != "")
		if console == "" {
			open.Tooltip(tr("Configure a Nacos Web Console URL to open it in the browser."))
		}
		if open.Clicked() {
			w.openURL(console)
		}
		if w.panes.layout.SidebarHidden {
			if nacosButton("Exit expanded workspace", &lucide.Minimize2).Clicked() {
				ui.After(func() { w.showSidebar(true) })
			}
		} else if nacosButton("Expand workspace", &lucide.Maximize2).Clicked() {
			ui.After(func() { w.showSidebar(false) })
		}
		p.search.declareButton()
		writes := !p.readOnly()
		if enabled(nacosButton("Global replace", &lucide.PencilLine), writes).Clicked() {
			ui.After(p.replace.show)
		}
		if nacosButton("Batch export", &lucide.Archive).Clicked() {
			ui.After(func() { p.transfer.show(exportTransfer) })
		}
		if enabled(nacosButton("Batch import", &lucide.FolderInput), writes).Clicked() {
			ui.After(func() { p.transfer.show(importTransfer) })
		}
		if enabled(nacosButton("Config sync", &lucide.ArrowLeftRight), writes).Clicked() {
			ui.After(func() { p.transfer.show(copyTransfer) })
		}
		if count := len(p.configs.picked); p.side == nacosConfigSide && count > 0 {
			button := pageButton(trf("Batch delete (%d)", count), &lucide.Trash2, dangerButton).Height(32)
			if enabled(button, writes && !p.editor.busy()).Clicked() {
				ui.After(p.configs.deletePicked)
			}
		}
	})
}

// nacosButton is a button of the head.
func nacosButton(label string, icon *gfx.Icon) ui.Box {
	return pageButton(label, icon, outlineButton).Height(32)
}

// declareSides chooses between the configurations and the services.
func (p *nacosConsole) declareSides() {
	ui.Row().FillWidth().Height(45).Shrink(0).PadX(12).PadBottom(1).Gap(4).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		for _, side := range []struct {
			side nacosSide
			name string
			on   bool
		}{{nacosConfigSide, "Configs", true}, {nacosServiceSide, "Services", p.services.can().List.Supported}} {
			button := ui.ButtonBase(tr(side.name)).Height(32).PadX(12).Radius(4).Items(ui.Center).Focus(focusLook())
			tint, weight := mutedInk, gfx.WeightRegular
			if p.side == side.side {
				button.Background(accent)
				tint, weight = ink, gfx.WeightMedium
			} else {
				button.Hover(ui.Look{}.Background(accent.WithAlpha(accent.Alpha * 0.6)))
			}
			button.Children(func() { ui.Text(tr(side.name)).FontSize(14).Weight(weight).Color(tint) })
			if enabled(button, side.on).Clicked() {
				p.side = side.side
				ui.Canvas().RequestFrame()
			}
		}
	})
}

// failed shows an error where the user is, or asks for the code an r-nacos console wants
// and then does the work again.
func (p *nacosConsole) failed(err error, show func(message string), again func()) {
	p.captcha.failed(err, show, again)
}

// after calls then in a moment, as long as the tab is there.
func (p *nacosConsole) after(delay time.Duration, then func()) {
	p.workspace.background.run(func() func() {
		time.Sleep(delay)
		return then
	})
}
