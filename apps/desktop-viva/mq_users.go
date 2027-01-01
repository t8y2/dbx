package main

import (
	"fmt"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

type rabbitUser struct {
	Name string   `json:"name"`
	Tags []string `json:"tags"`
}

type rabbitGrant struct {
	User      string `json:"user"`
	Host      string `json:"vhost"`
	Configure string `json:"configure"`
	Write     string `json:"write"`
	Read      string `json:"read"`
}

// rabbitUsers lists the users of a server and what each may do in the virtual hosts
// (RabbitMqPermissionsPanel.vue).
type rabbitUsers struct {
	page    *mqPage
	request mqRequest
	search  string
	all     []rabbitUser
	shown   []int
	chosen  string // whose permissions are shown, or empty for all
	table   mqTable
	split   ui.SplitterState

	asking   mqRequest
	grants   []rabbitGrant
	narrowed []int
	rules    mqTable

	create rabbitUserForm
	grant  rabbitGrantForm
}

func newRabbitUsers(p *mqPage) *rabbitUsers {
	return &rabbitUsers{page: p, table: mqTable{name: "rabbit users"}, rules: mqTable{name: "rabbit permissions"}}
}

func (u *rabbitUsers) load() {
	u.loadUsers()
	u.loadGrants()
}

func (u *rabbitUsers) loadUsers() {
	mqRead(u.page, &u.request, "mq.users", nil, func(all []rabbitUser) {
		u.all = all
		found := false
		for i := range all {
			found = found || all[i].Name == u.chosen
		}
		if !found {
			u.chosen = ""
		}
		u.arrange()
	})
}

func (u *rabbitUsers) loadGrants() {
	mqRead(u.page, &u.asking, "mq.userPermissions", map[string]any{"ns": u.page.where()}, func(grants []rabbitGrant) {
		u.grants = grants
		u.arrange()
	})
}

func (u *rabbitUsers) arrange() {
	word := strings.ToLower(strings.TrimSpace(u.search))
	u.shown, u.narrowed = u.shown[:0], u.narrowed[:0]
	for i := range u.all {
		if strings.Contains(strings.ToLower(u.all[i].Name), word) {
			u.shown = append(u.shown, i)
		}
	}
	for i := range u.grants {
		if u.chosen == "" || u.grants[i].User == u.chosen {
			u.narrowed = append(u.narrowed, i)
		}
	}
}

func (u *rabbitUsers) declare() {
	mqPanes(&u.split, 0.45, u.declareUsers, u.declareGrants)
	u.create.declare(u)
	u.grant.declare(u)
}

func (u *rabbitUsers) declareUsers() {
	p := u.page
	mqBar("Users", func() {
		if mqSearch(&u.search, "Search users").Changed() {
			u.arrange()
			ui.Canvas().RequestFrame()
		}
		if len(u.all) > 0 {
			ui.Text(fmt.Sprintf("%d / %d", len(u.shown), len(u.all))).FontSize(13).Color(mutedInk)
		}
		ui.Spacer()
		if pageButton("Create User", nil, outlineButton).Clicked() {
			u.create.show()
		}
		mqRefresh(&u.request, u.loadUsers)
	})
	switch {
	case u.request.failure != "":
		mqFailure(u.request.failure)
		return
	case u.request.busy && len(u.all) == 0:
		mqNotice(tr("Loading..."))
		return
	case len(u.all) == 0:
		mqNotice(tr("No users"))
		return
	case len(u.shown) == 0:
		mqNotice(tr("No matching users"))
		return
	}
	u.table.columns = []mqColumn{{name: "Name", width: 240, least: 120, grows: 1}, {name: "Tags", width: 260, least: 100, grows: 1}, {name: "Actions", width: 120, least: 80}}
	u.table.declare(p.workspace, tr("Users"), len(u.shown), 42, func(i int, row ui.ListRow) {
		name := u.all[u.shown[i]].Name
		row.Element.Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4)))
		if name == u.chosen {
			row.Element.Background(primaryInk.WithAlpha(0.08))
		}
		if row.Element.Clicked() {
			ui.After(func() { u.narrow(name) })
		}
	}, func(i, column int) {
		user := u.all[u.shown[i]]
		switch column {
		case 0:
			mqCellText(user.Name).Weight(gfx.WeightMedium)
		case 1:
			if len(user.Tags) == 0 {
				mqQuietText("-")
			}
			for _, tag := range user.Tags {
				ui.Key(tag)
				mqBadge(tag, blue500)
			}
		case 2:
			if mqAction("Delete", dangerButton).Clicked() {
				ui.After(func() {
					p.ask("Delete", trf("Delete user \"%s\"? This action cannot be undone.", user.Name), mqOperation("Delete user", "user", user.Name),
						"mq.deleteUser", map[string]any{"name": user.Name}, u.load)
				})
			}
		}
	})
}

// narrow shows only the permissions of a user, or those of all again.
func (u *rabbitUsers) narrow(name string) {
	if u.chosen == name {
		name = ""
	}
	u.chosen = name
	u.arrange()
}

func (u *rabbitUsers) declareGrants() {
	p := u.page
	mqBar("Permissions", func() {
		if u.chosen != "" {
			chip := ui.ButtonBase(tr("Clear") + ": " + u.chosen).Height(24).PadX(8).Gap(6).Radius(12).Items(ui.Center).Background(primaryInk.WithAlpha(0.1)).Focus(focusLook())
			chip.Children(func() {
				ui.Text(u.chosen).FontSize(12).Color(primaryInk)
				ui.Text("×").FontSize(13).Color(primaryInk)
			})
			if chip.Clicked() {
				ui.After(func() { u.narrow("") })
			}
		}
		ui.Spacer()
		if pageButton("Grant Permission", nil, outlineButton).Clicked() {
			u.grant.show(u)
		}
		mqRefresh(&u.asking, u.loadGrants)
	})
	switch {
	case u.asking.failure != "":
		mqFailure(u.asking.failure)
		return
	case u.asking.busy && len(u.grants) == 0:
		mqNotice(tr("Loading..."))
		return
	case len(u.narrowed) == 0:
		mqNotice(tr("No permissions"))
		return
	}
	u.rules.columns = []mqColumn{{name: "User", width: 180, least: 90, grows: 1}, {name: "Virtual host", width: 160, least: 80, grows: 1}, {name: "Configure", width: 140, least: 70}, {name: "Write", width: 140, least: 70}, {name: "Read", width: 140, least: 70}, {name: "Actions", width: 120, least: 80}}
	u.rules.declare(p.workspace, tr("Permissions"), len(u.narrowed), 42, nil, func(i, column int) {
		grant := u.grants[u.narrowed[i]]
		switch column {
		case 0:
			mqCellText(grant.User).Weight(gfx.WeightMedium)
		case 1:
			mqCellText(grant.Host)
		case 2, 3, 4:
			mqCellText([]string{grant.Configure, grant.Write, grant.Read}[column-2]).Mono().FontSize(12)
		case 5:
			if mqAction("Revoke", dangerButton).Clicked() {
				ui.After(func() {
					p.ask("Revoke", trf("Revoke the permission of user \"%s\" on virtual host \"%s\"?", grant.User, grant.Host),
						mqOperation("Revoke permission", "user", grant.User, "virtual host", grant.Host),
						"mq.revokeUser", map[string]any{"ns": mqPlace{rabbitTenant, grant.Host}, "user": grant.User}, u.loadGrants)
				})
			}
		}
	})
}

type rabbitUserForm struct {
	mqDialog
	name, password, tags string
}

func (f *rabbitUserForm) show() {
	f.name, f.password, f.tags = "", "", ""
	f.mqDialog.show()
}

func (f *rabbitUserForm) submit(u *rabbitUsers) {
	name := strings.TrimSpace(f.name)
	tags := []string{}
	for tag := range strings.SplitSeq(f.tags, ",") {
		if tag = strings.TrimSpace(tag); tag != "" {
			tags = append(tags, tag)
		}
	}
	switch {
	case name == "":
		f.problem = tr("User name is required")
		return
	case f.password == "":
		f.problem = tr("Password is required")
		return
	}
	f.send(u.page, mqOperation("Create user", "user", name, "tags", strings.Join(tags, ", ")), "mq.createUser",
		map[string]any{"name": name, "password": f.password, "tags": tags}, func() {
			f.password = ""
			u.loadUsers()
		})
}

func (f *rabbitUserForm) declare(u *rabbitUsers) {
	f.mqDialog.declare("new user", tr("Create User"), "Create", func(agree func()) {
		mqField(tr("Name"), func() { ui.TextField(&f.name, tr("Name"), "").FillWidth().AutoFocus() })
		mqField(tr("Password"), func() { ui.TextField(&f.password, tr("Password"), "").FillWidth().Secure() })
		mqField(tr("Tags"), func() {
			if ui.TextField(&f.tags, tr("Tags"), tr("Comma-separated, e.g. administrator, monitoring")).FillWidth().Submitted() {
				agree()
			}
		})
	}, func() { f.submit(u) })
}

type rabbitGrantForm struct {
	mqDialog
	grant rabbitGrant
}

// hostToChange is the virtual host a form begins with: the one of the page, or any.
func (p *mqPage) hostToChange() string {
	if !p.allHosts() {
		return p.namespace
	}
	if len(p.hosts) > 0 {
		return p.hosts[0]
	}
	return ""
}

func (f *rabbitGrantForm) show(u *rabbitUsers) {
	user := u.chosen
	if user == "" && len(u.all) > 0 {
		user = u.all[0].Name
	}
	f.grant = rabbitGrant{User: user, Host: u.page.hostToChange(), Configure: ".*", Write: ".*", Read: ".*"}
	f.mqDialog.show()
}

func (f *rabbitGrantForm) submit(u *rabbitUsers) {
	grant := f.grant
	switch {
	case grant.User == "":
		f.problem = tr("Select a user")
		return
	case grant.Host == "" || grant.Host == rabbitAllHosts:
		f.problem = tr("Select a virtual host")
		return
	}
	for _, pattern := range []*string{&grant.Configure, &grant.Write, &grant.Read} {
		*pattern = firstText(strings.TrimSpace(*pattern), ".*")
	}
	f.send(u.page, mqOperation("Grant permission", "user", grant.User, "virtual host", grant.Host, "configure", grant.Configure, "write", grant.Write, "read", grant.Read),
		"mq.grantUser", map[string]any{"ns": mqPlace{rabbitTenant, grant.Host}, "user": grant.User, "configure": grant.Configure, "write": grant.Write, "read": grant.Read}, u.loadGrants)
}

func (f *rabbitGrantForm) declare(u *rabbitUsers) {
	f.mqDialog.declare("grant", tr("Grant Permission"), "Grant", func(func()) {
		names := make([]string, len(u.all))
		for i := range u.all {
			names[i] = u.all[i].Name
		}
		itself := func(name string) string { return name }
		mqField(tr("User"), func() {
			ui.Select(&f.grant.User, names, itself).Label(tr("User")).Placeholder(tr("Select a user")).FillWidth()
		})
		mqField(tr("Virtual host"), func() {
			ui.Select(&f.grant.Host, u.page.hosts, itself).Label(tr("Virtual host")).Placeholder(tr("Select a virtual host")).FillWidth()
		})
		mqField(tr("Configure"), func() { ui.TextField(&f.grant.Configure, tr("Configure"), ".*").FillWidth() })
		mqField(tr("Write"), func() { ui.TextField(&f.grant.Write, tr("Write"), ".*").FillWidth() })
		mqField(tr("Read"), func() { ui.TextField(&f.grant.Read, tr("Read"), ".*").FillWidth() })
		mqHint(tr("Regular expression matched against resource names; empty defaults to .* (all)."))
	}, func() { f.submit(u) })
}
