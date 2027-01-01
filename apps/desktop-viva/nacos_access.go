package main

import (
	"cmp"
	"encoding/json"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const nacosAccessKind tabKind = "nacos-access-control"

// nacosAccess shows who may use a server, and changes it (NacosAccessControlConsole.vue).
// Servers that tell everything about their roles have the pages of nacos_roles.go, and the
// others those of nacos_users.go.
type nacosAccess struct {
	serverPage
	info    *nacosInfo
	loading bool
	failure string
	loads   int
	byRole  bool // the roles show and not the users
	captcha nacosCaptcha
	users   nacosUsers
	roles   nacosRoles
}

func (w *workspace) openNacosAccess(connectionID string) {
	at := target{ConnectionID: connectionID}
	showPage(w, at, func() *nacosAccess { return newNacosAccess(w, at) })
}

func newNacosAccess(w *workspace, at target) *nacosAccess {
	p := &nacosAccess{serverPage: w.serverPage(at)}
	p.captcha = nacosCaptcha{workspace: w, connection: at.ConnectionID, probed: func() {}}
	p.users.init(p)
	p.roles.page = p
	return p
}

func (w *workspace) reopenNacosAccess(saved savedTab) tabPage {
	p := newNacosAccess(w, saved.place())
	var state struct {
		Tab string `json:"activeTab"`
	}
	_ = json.Unmarshal(saved.State, &state) // a tab without a choice is as good
	p.title, p.byRole = saved.Title, state.Tab == "roles"
	return p
}

func (p *nacosAccess) snapshot() savedTab {
	state, _ := json.Marshal(map[string]string{"activeTab": map[bool]string{false: "users", true: "roles"}[p.byRole]})
	return savedTab{State: state}
}

func (*nacosAccess) kind() tabKind               { return nacosAccessKind }
func (*nacosAccess) icon() (gfx.Icon, gfx.Color) { return lucide.ShieldCheck, sky }
func (p *nacosAccess) closed()                   { p.loads++ }
func (p *nacosAccess) baseTitle() string {
	return cmp.Or(p.title, p.workspace.connectionName(p.at.ConnectionID)+":"+tr("Users & Roles"))
}

func (p *nacosAccess) focusSearch() { p.users.seeking, p.roles.seeking = true, true }

// can is what the server lets be done.
func (p *nacosAccess) can() *nacosAccessing {
	if p.info == nil {
		return &nacosAccessing{}
	}
	return &p.info.Capabilities.Access
}

func (p *nacosAccess) readOnly() bool { return p.workspace.readOnlyNow(p.at.ConnectionID) }

func (p *nacosAccess) hasUsers() bool { return p.can().ListUsers.Supported }
func (p *nacosAccess) hasRoles() bool {
	return p.can().Mode == "roleBindings" && p.can().ListRoles.Supported
}

func (p *nacosAccess) load() { p.probe(false) }

// probe asks what the server can do, and then for its users. again asks the server even if
// it is known.
func (p *nacosAccess) probe(again bool) {
	p.asked, p.loading, p.failure = true, true, ""
	p.loads++
	load := p.loads
	askNacos(p.workspace, "info", p.at.ConnectionID, again, func(info nacosInfo, err error) {
		if p.loads != load {
			return
		}
		if p.loading = false; err != nil {
			p.info, p.failure = nil, err.Error()
			return
		}
		if p.info = &info; !p.hasUsers() && p.hasRoles() {
			p.byRole = true
		} else if p.byRole && !p.hasRoles() {
			p.byRole = false
		}
		p.read()
	})
}

// read asks for what shows.
func (p *nacosAccess) read() {
	switch {
	case p.can().Enhanced:
		p.roles.load()
	case p.byRole:
		p.users.loadBindings(1)
	case p.hasUsers():
		p.users.load(1)
	}
}

// guard calls proceed once the user has agreed to what there is to agree to. about says
// what happens, for the question about production.
func (p *nacosAccess) guard(about string, proceed func()) {
	p.workspace.gate.ask(p.workspace, p.at, "Database administration", about, proceed)
}

// ownPassword keeps a new password for the connection when it is that of the user it
// connects as. then gets what became of it, or "" for another user.
func (p *nacosAccess) ownPassword(username, password string, then func(note string)) {
	askNacos(p.workspace, "ownPassword", p.at.ConnectionID, map[string]string{"username": username, "password": password}, func(kept string, err error) {
		switch {
		case err != nil || kept == "lost":
			then(tr("This connection does not save passwords. Enter the new password when reconnecting."))
		case kept == "saved":
			then(tr("The saved connection credential was updated and the connection will use the new password."))
		case kept == "session":
			then(tr("The in-memory connection credential was updated for this session and was not saved to disk."))
		default:
			then("")
		}
	})
}

func (p *nacosAccess) declare() {
	if !p.asked {
		p.load()
	}
	ui.Key("nacos access")
	ui.Column().Fill().Background(paper).Children(func() {
		if ui.Shortcut(0, "f5") {
			ui.After(func() { p.probe(true) })
		}
		p.declareHead()
		can := p.can()
		if can.Mode == "roleBindings" && !can.ListPermissions.Supported && can.ListPermissions.Reason != "versionUnsupported" {
			ui.Row().FillWidth().Shrink(0).PadX(16).PadY(8).Background(amber500.WithAlpha(0.08)).DrawOver(drawLowerEdge).Children(func() {
				ui.Wrap(tr("Namespace permissions are unavailable to the current account. User and role bindings remain visible in compatibility mode.")).FontSize(12).Color(amberStrong).FillWidth()
			})
		}
		switch {
		case p.failure != "":
			nacosFailure(p.failure)
		case p.info == nil:
			declareNotice(tr("Loading..."), mutedInk, true)
		case !p.hasUsers() && !p.hasRoles():
			ui.Wrap(tr("User and role management is unavailable for this connection.")).FontSize(14).Color(mutedInk).Margin(16)
		case can.Enhanced:
			p.roles.declare()
		case p.byRole:
			p.users.declareBindings()
		default:
			p.users.declare()
		}
	})
	p.users.declareDialogs()
	p.roles.declareDialogs()
	p.captcha.declare()
}

func (p *nacosAccess) declareHead() {
	ui.Row().FillWidth().Height(56).Shrink(0).PadX(16).PadBottom(1).Gap(12).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Row().Shrink(0).Pad(2).Gap(2).Radius(6).Border(1, hairline).Children(func() {
			for _, tab := range []struct {
				name   string
				icon   gfx.Icon
				byRole bool
				on     bool
			}{{"Users", lucide.Users, false, p.hasUsers()}, {"Roles", lucide.KeyRound, true, p.hasRoles()}} {
				if tab.byRole && !tab.on {
					continue
				}
				button := ui.ButtonBase(tr(tab.name)).Height(28).PadX(12).Gap(6).Radius(4).Items(ui.Center).Focus(focusLook())
				if p.byRole == tab.byRole {
					button.Background(muted)
				} else {
					button.Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.6)))
				}
				button.Children(func() {
					ui.Icon(tab.icon).Size(16, 16).Color(ink)
					ui.Text(tr(tab.name)).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
				})
				if enabled(button, tab.on).Clicked() {
					ui.After(func() { p.turn(tab.byRole) })
				}
			}
		})
		ui.Slot().Size(1, 20).Shrink(0).Background(hairline)
		ui.Icon(lucide.ShieldCheck).Size(14, 14).Shrink(0).Color(sky)
		ui.Text(tr("Access control")).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Shrink(0)
		ui.Text(tr("Manage Nacos users and role assignments")).FontSize(12).Color(mutedInk).Ellipsis()
		if p.info != nil && p.info.Version != "" {
			nacosBadge(p.info.Version, ink, muted).Background(muted)
		}
		ui.Spacer()
		if p.readOnly() {
			nacosBadge(tr("Read only"), ink, hairline)
		}
		if enabled(pageButton("Refresh", &lucide.RefreshCw, outlineButton).Height(32), !p.loading).Clicked() {
			ui.After(func() { p.probe(true) })
		}
	})
}

// turn shows the roles or the users.
func (p *nacosAccess) turn(byRole bool) {
	if p.byRole == byRole {
		return
	}
	p.byRole = byRole
	p.roles.turned()
	if !p.can().Enhanced {
		p.read()
	}
}

// writes reports whether something can be done, and disables a button of which it cannot,
// with the reason.
func (p *nacosAccess) writes(button ui.Box, capability nacosCapability) ui.Box {
	if p.readOnly() {
		capability = nacosCapability{Reason: "connectionReadOnly"}
	}
	if !capability.Supported {
		button.Tooltip(capability.why())
	}
	return enabled(button, capability.Supported)
}

// confirmField is a field in which the user has to type a name before something is done that
// cannot be undone.
func confirmField(typed *string, label, about, hint, name string) ui.Box {
	var field ui.Box
	ui.Column().FillWidth().Gap(6).Children(func() {
		ui.Text(tr(label)).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		ui.Flow().FillWidth().Gap(4).Items(ui.Center).Children(func() {
			ui.Text(tr(about)).FontSize(12).Color(mutedInk)
			ui.Row().PadX(6).PadY(2).Radius(4).Background(muted).Children(func() { ui.Text(name).FontSize(12).Mono().Color(ink) })
		})
		field = ui.TextField(typed, tr(label), tr(hint)).FillWidth()
	})
	return field
}

// dangerNote is what a dialog says about what it takes away.
func dangerNote(text string) {
	ui.Wrap(text).FontSize(14).LineHeight(20).Color(danger).FillWidth().Pad(12).Radius(4).Border(1, danger.WithAlpha(0.3)).Background(danger.WithAlpha(0.05))
}
