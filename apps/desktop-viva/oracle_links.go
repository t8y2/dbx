package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The database links of Oracle and the dialog that manages them, which follows
// OracleDatabaseLinksDialog.vue. The statements are written by the web client's code; see
// oracle.rs.

type databaseLink struct {
	Name     string `json:"name"`
	Owner    string `json:"owner"`
	Username string `json:"username"`
	Host     string `json:"host"`
	Created  string `json:"created"`
}

func (l databaseLink) comment() string { return l.Owner + " · " + l.Username + " · " + l.Host }

// linkForm is what a link is created or changed from.
type linkForm struct {
	Name     string `json:"name"`
	Username string `json:"username"`
	Password string `json:"password"`
	Host     string `json:"host"`
	Public   bool   `json:"public"`
}

type linkDialog struct {
	open   bool
	at     target
	loads  int // tells the reply of the last read from one it replaced
	read   bool
	links  []databaseLink
	user   string // the session user, whom the links belong to
	search string
	picked *databaseLink
	mode   string // create, alter or drop while a form is open
	form   linkForm
	busy   bool
	done   string
	failed string
}

type linkList struct {
	Links []databaseLink `json:"links"`
	User  string         `json:"user"`
}

// askOracle asks the web client's code for Oracle about a connection; see oracle.rs.
func (core *coreSession) askOracle(at target, action string, more map[string]any, reply any) error {
	request := map[string]any{"action": action}
	for name, value := range more {
		request[name] = value
	}
	return core.call("oracle.ask", struct {
		target
		Request map[string]any `json:"request"`
	}{at, request}, reply)
}

// openLinks shows the dialog, with the link of a name and owner picked.
func (w *workspace) openLinks(at target, name, owner string) {
	w.links = linkDialog{open: true, at: at, loads: w.links.loads}
	if name != "" {
		w.links.picked = &databaseLink{Name: name, Owner: owner}
	}
	w.links.reload(w)
}

func (d *linkDialog) reload(w *workspace) {
	d.loads++
	d.busy, d.failed = true, ""
	load, at := d.loads, d.at
	w.background.run(func() func() {
		var list linkList
		err := w.core.askOracle(at, "links", nil, &list)
		return func() {
			if d.loads != load {
				return
			}
			d.busy = false
			if err != nil {
				d.failed = err.Error()
				return
			}
			d.links, d.user, d.read = list.Links, list.User, true
			picked := d.picked
			d.picked = nil
			for i := range d.links {
				if picked != nil && d.links[i].Name == picked.Name && d.links[i].Owner == picked.Owner {
					d.picked = &d.links[i]
				}
			}
		}
	})
}

// shadowed reports whether a private link of the same name is used instead of the picked
// public one.
func (d *linkDialog) shadowed() bool {
	return d.picked != nil && d.picked.Owner == "PUBLIC" && slices.ContainsFunc(d.links, func(link databaseLink) bool {
		return link.Owner != "PUBLIC" && strings.EqualFold(link.Name, d.picked.Name)
	})
}

func (d *linkDialog) begin(mode string) {
	d.mode, d.failed, d.done = mode, "", ""
	d.form.Password = ""
	if mode == "create" {
		d.form = linkForm{}
	}
}

// copyLink starts a new link with the user and connect string of the picked one.
func (d *linkDialog) copyLink() {
	picked := *d.picked
	d.begin("create")
	d.form.Username, d.form.Host = picked.Username, picked.Host
	// The form writes a bare name in capitals, so a name that is not in them is quoted.
	if user := picked.Username; user != "" && user != strings.ToUpper(user) {
		d.form.Username = `"` + strings.ReplaceAll(user, `"`, `""`) + `"`
	}
}

// run writes the statement of the form, or the test of the picked link, and runs it as
// the session user.
func (d *linkDialog) run(w *workspace, mode string) {
	if d.busy || d.user == "" {
		return
	}
	d.busy, d.failed, d.done = true, "", ""
	load, at, form := d.loads, d.at, d.form
	at.Schema = d.user
	request := map[string]any{"mode": mode, "form": form}
	if d.picked != nil {
		request["link"] = *d.picked
	}
	fail := func(message string) func() {
		return func() {
			if d.loads == load {
				d.busy, d.failed = false, message
			}
		}
	}
	w.background.run(func() func() {
		var sql string
		if err := w.core.askOracle(at, "linkSql", request, &sql); err != nil {
			return fail(err.Error())
		}
		return func() {
			if d.loads != load {
				return
			}
			w.guardChange(at, "Database Links", sql, func() { d.execute(w, mode, sql, form.Password) })
		}
	})
}

func (d *linkDialog) execute(w *workspace, mode, sql, secret string) {
	load, at := d.loads, d.at
	at.Schema = d.user
	w.background.run(func() func() {
		// Without a subject it is not kept in the history, where a password would be.
		err := w.core.runStatement(at, sql, "")
		message := ""
		if err != nil {
			message = err.Error()
			if secret != "" { // a server can repeat the statement
				var redacted string
				if w.core.askOracle(at, "linkError", map[string]any{"error": message, "secret": secret}, &redacted) == nil {
					message = redacted
				} else {
					message = tr("The statement failed")
				}
			}
		}
		return func() {
			if d.loads != load {
				return
			}
			d.busy = false
			switch {
			case err != nil:
				d.failed = message
			case mode == "test":
				d.done = tr("Database link query succeeded.")
			default:
				d.mode, d.form.Password, d.done = "", "", tr("Database link updated.")
				w.sidebar.refreshLinks(d.at.ConnectionID)
				d.reload(w)
			}
		}
	})
	// The user may have said no to the question, which leaves nothing to wait for.
}

func (d *linkDialog) declare(w *workspace) {
	if !d.open {
		return
	}
	// A question about a production database that was not agreed to leaves nothing running.
	dismissed, closed := dialog{title: tr("Database Links"), width: 896, fills: true, stays: d.mode != "", asks: d.mode != ""}.declare(func() {
		ui.Column().FillWidth().PadBottom(16).Gap(16).Children(func() {
			d.declareBar(w)
			d.declareList()
			if d.picked != nil && d.mode == "" {
				d.declarePicked(w)
			}
			if d.mode != "" {
				d.declareForm(w)
			}
			if d.busy {
				ui.Text(tr("Loading...")).FontSize(14).LineHeight(20).Color(mutedInk)
			}
			if d.failed != "" {
				ui.Wrap(d.failed).FillWidth().FontSize(14).LineHeight(20).Color(danger)
			}
			if d.done != "" {
				ui.Wrap(d.done).FillWidth().FontSize(14).LineHeight(20).Color(ink)
			}
		})
	}, nil)
	if dismissed || closed {
		d.open = false
		d.loads++
		d.form.Password = ""
	}
}

func (d *linkDialog) declareBar(w *workspace) {
	idle := !d.busy && d.mode == ""
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		ui.TextField(&d.search, tr("Search database links"), tr("Search database links")).Basis(0).Grow(1).Height(32)
		if enabled(textButton(tr("Refresh"), outlineButton, nil), idle).Clicked() {
			ui.After(func() { d.reload(w) })
		}
		if enabled(textButton(tr("Create link"), primaryButton, nil), idle && d.user != "").Clicked() {
			ui.After(func() { d.begin("create") })
		}
	})
}

// linkColumns are the shares of the columns of the table.
var linkColumns = [4]float32{166, 149, 190, 355}

func (d *linkDialog) declareList() {
	query := strings.ToLower(d.search)
	shown := 0
	row := func(cells [4]string, height float32, color gfx.Color, weight float32) ui.Box {
		line := ui.Row().FillWidth().MinHeight(height).Items(ui.Center)
		line.Children(func() {
			for i, cell := range cells {
				ui.KeyInt(i)
				ui.Row().Basis(0).Grow(linkColumns[i]).PadX(8).Children(func() {
					ui.Wrap(cell).FillWidth().FontSize(14).LineHeight(20).Color(color).Weight(weight)
				})
			}
		})
		return line
	}
	ui.Column().FillWidth().Radius(8).Border(1, hairline).Clip().Children(func() {
		row([4]string{tr("Link name"), tr("Owner"), tr("Remote user"), tr("Connect string")}, 36, ink, gfx.WeightBold).Background(muted)
		ui.Scroll().FillWidth().MaxHeight(220).Children(func() {
			ui.Column().FillWidth().Children(func() {
				for i := range d.links {
					link := &d.links[i]
					if !strings.Contains(strings.ToLower(link.Name+" "+link.Owner+" "+link.Username+" "+link.Host), query) {
						continue
					}
					shown++
					ui.Key(link.Owner + "\x00" + link.Name)
					chosen := d.picked == link
					color, weight := ink, float32(0)
					if chosen {
						color, weight = primaryInk, gfx.WeightSemibold
					}
					username := link.Username
					if username == "" {
						username = "—"
					}
					button := ui.ButtonBase(link.Name).FillWidth().Focus(focusLook()).Disabled(d.busy || d.mode != "")
					if chosen {
						button.Background(primaryInk.WithAlpha(0.15))
					} else if d.mode == "" && !d.busy {
						button.Hover(ui.Look{}.Background(primaryInk.WithAlpha(0.1)))
					}
					button.Children(func() { row([4]string{link.Name, link.Owner, username, link.Host}, 37, color, weight) })
					if button.Clicked() {
						d.picked, d.failed, d.done = link, "", ""
					}
				}
			})
		})
		if d.read && !d.busy && shown == 0 {
			ui.Wrap(tr("No accessible database links.")).FillWidth().Pad(16).FontSize(14).Color(mutedInk)
		}
	})
}

func (d *linkDialog) declarePicked(w *workspace) {
	picked, shadowed := d.picked, d.shadowed()
	ui.Wrap(picked.Name + " · " + picked.Owner + " · " + picked.Created).FillWidth().FontSize(14).LineHeight(20).Color(ink)
	if shadowed {
		ui.Wrap(tr("A private link with the same name takes precedence in this session. Test the public link from a user without that private link.")).FillWidth().FontSize(14).LineHeight(20).Color(mutedInk)
	}
	ui.Row().Gap(8).Items(ui.Center).Children(func() {
		if enabled(textButton(tr("Test link"), outlineButton, nil), !d.busy && !shadowed).Clicked() {
			ui.After(func() { d.run(w, "test") })
		}
		if enabled(textButton(tr("Update credentials"), outlineButton, nil), !d.busy && picked.Username != "").Clicked() {
			ui.After(func() { d.begin("alter") })
		}
		if enabled(textButton(tr("Copy as new link"), outlineButton, nil), !d.busy && d.user != "").Clicked() {
			ui.After(d.copyLink)
		}
		if enabled(textButton(tr("Delete"), dangerButton, nil), !d.busy).Clicked() {
			ui.After(func() { d.begin("drop") })
		}
	})
}

func (d *linkDialog) declareForm(w *workspace) {
	field := func(label string, value *string, placeholder string, password bool) {
		ui.Column().FillWidth().Gap(4).Children(func() {
			ui.Text(tr(label)).FontSize(14).LineHeight(20).Color(ink)
			box := ui.TextField(value, tr(label), placeholder)
			if password {
				box.Secure()
			}
			box.FillWidth().Height(32).Disabled(d.busy)
		})
	}
	rule()
	ui.Column().FillWidth().Gap(12).Children(func() {
		switch d.mode {
		case "create":
			field("Link name", &d.form.Name, "", false)
			field("Remote user", &d.form.Username, "", false)
			field("Connect string", &d.form.Host, "//host:1521/service", false)
			ui.Checkbox(&d.form.Public, tr("Public link (requires CREATE PUBLIC DATABASE LINK)")).FontSize(14).Gap(8).Disabled(d.busy)
		case "alter":
			ui.Wrap(trf("Update the stored remote password for %s. To change the user or connect string, create a new link.", d.picked.Name)).FillWidth().FontSize(14).LineHeight(20)
		}
		if d.mode != "drop" {
			field("Remote password", &d.form.Password, "", true)
		} else {
			ui.Wrap(trf("Delete database link %s / %s? This does not delete remote data.", d.picked.Owner, d.picked.Name)).FillWidth().FontSize(14).LineHeight(20)
		}
	})
	ui.Row().FillWidth().Gap(8).Justify(ui.End).Items(ui.Center).Children(func() {
		if enabled(textButton(tr("Cancel"), outlineButton, nil), !d.busy).Clicked() {
			ui.After(func() { d.mode, d.form.Password = "", "" })
		}
		label, kind := "Save", primaryButton
		if d.mode == "drop" {
			label, kind = "Delete", dangerButton
		}
		// The web client's form does not send what is not filled in.
		filled := d.mode == "drop" || d.form.Password != "" && (d.mode == "alter" || d.form.Name != "" && d.form.Username != "" && d.form.Host != "")
		if enabled(textButton(tr(label), kind, nil), !d.busy && filled).Clicked() {
			ui.After(func() { d.run(w, d.mode) })
		}
	})
}

// fetchLinks reads the database links of a connection.
func (t *sidebarTree) fetchLinks(n *treeNode) ([]*treeNode, error) {
	var list linkList
	err := t.call("oracle.ask", struct {
		target
		Request map[string]string `json:"request"`
	}{n.at, map[string]string{"action": "links"}}, &list)
	nodes := make([]*treeNode, len(list.Links))
	for i, link := range list.Links {
		nodes[i] = &treeNode{kind: linkNode, label: link.Name, comment: link.comment(), at: n.at, object: treeObject{Schema: link.Owner}}
	}
	return nodes, err
}

// refreshLinks reads the links of a connection again where the tree has them.
func (s *sidebar) refreshLinks(connection string) {
	for _, root := range s.contents.roots {
		if root.at.ConnectionID != connection {
			continue
		}
		for _, child := range root.children {
			if child.kind == linksNode && child.loaded {
				s.refresh(child)
			}
		}
	}
}

// declareManageLinks is the button at the end of the row of the links.
func (s *sidebar) declareManageLinks(n *treeNode) {
	ui.Spacer()
	button := ui.ButtonBase(tr("Manage database links")).Size(18, 18).Shrink(0).Radius(4).Center().Hover(ui.Look{}.Background(muted)).Tooltip(tr("Manage database links"))
	button.Children(func() { ui.Icon(lucide.TableProperties).Size(14, 14).Color(mutedInk) })
	if button.Clicked() {
		ui.After(func() { s.workspace.openLinks(n.at, "", "") })
	}
}

func (s *sidebar) declareLinksMenu(row ui.Box, n *treeNode) {
	ui.ContextMenu(row, func(menu *ui.MenuItems) {
		if s.selected != n {
			s.selected = n
			ui.Canvas().RequestFrame()
		}
		menu.RowHeight(24)
		menu.FontSize(13)
		if menu.Item(tr("Manage database links")).Icon(lucide.TableProperties).Clicked() {
			name, owner := "", ""
			if n.kind == linkNode {
				name, owner = n.label, n.object.Schema
			}
			ui.After(func() { s.workspace.openLinks(n.at, name, owner) })
		}
		if menu.Item(tr("Refresh")).Icon(lucide.RefreshCw).Clicked() {
			ui.After(func() { s.refresh(n) })
		}
	})
}
