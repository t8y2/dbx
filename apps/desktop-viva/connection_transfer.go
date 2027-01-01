package main

import (
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// connectionTransfer takes connections to a file and from one. The core reads and writes
// the file, so that what is secret in it does not come here.
type connectionTransfer struct {
	menu      bool
	step      transferStep
	importing bool
	path      string // of the file to import
	source    importSource

	connections []connection
	layout      connectionLayout
	chosen      map[string]bool
	folded      map[string]bool
	search      string

	passphrase, confirmed string
	remembered            string // the one of the last export in this session
	fields                fieldStates
	failure               string
	busy                  bool
}

type transferStep uint8

const (
	noTransfer     transferStep = iota
	choosing                    // connections
	askingPhrase                // to encrypt or decrypt the file
	warningPlain                // about a file that is not encrypted
	offeringGroups              // that came with the connections
)

type bundleContents struct {
	Encrypted    bool              `json:"encrypted"`
	Connections  []connection      `json:"connections"`
	Layout       *connectionLayout `json:"layout"`
	GuessedUsers bool              `json:"guessed_users"`
}

// importSource is a program that DBX can take connections from.
type importSource struct {
	id, label string
	title     string // of the file dialog
	files     app.FileFilter
	success   string
}

var importSources = []importSource{
	{id: "dbx", label: "Import DBX Config", files: configFiles[0], success: "Imported %d connection(s)"},
	{id: "navicat", label: "Import Navicat NCX", files: app.FileFilter{Name: "Navicat Connection Export", Pattern: "*.ncx;*.xml"},
		success: "Imported %d Navicat connection(s). Fill in any connection whose password is still empty before testing."},
	{id: "dbeaver", label: "Import DBeaver", files: app.FileFilter{Name: "DBeaver Data Sources", Pattern: "*.json"},
		success: "Imported %d DBeaver connection(s). Fill in any connection whose password is still empty before testing."},
	{id: "datagrip", label: "Import DataGrip", title: "Select DataGrip configuration files", files: app.FileFilter{Name: "DataGrip configuration files", Pattern: "*.xml"},
		success: "Imported %d DataGrip connection(s), filled 0 password(s) from macOS Keychain."},
}

// begin starts over, with the passphrase of the last export at hand.
func (t *connectionTransfer) begin(importing bool) {
	*t = connectionTransfer{importing: importing, remembered: t.remembered, fields: newFieldStates()}
}

func (t *connectionTransfer) choose(connections []connection, layout connectionLayout) {
	t.step, t.connections, t.layout, t.busy, t.failure = choosing, connections, layout, false, ""
	t.chosen, t.folded = map[string]bool{}, map[string]bool{}
	ids := make([]string, len(connections))
	for i, c := range connections {
		ids[i] = c.ID
		t.chosen[c.ID] = true
	}
	t.layout.reconcile(ids)
}

func (t *connectionTransfer) ids() []string {
	var ids []string
	for _, c := range t.connections {
		if t.chosen[c.ID] {
			ids = append(ids, c.ID)
		}
	}
	return ids
}

func (w *workspace) exportConnections() {
	t := &w.transfer
	t.begin(false)
	saved := w.sidebar.groups.layout
	t.choose(slices.Clone(w.connections), connectionLayout{Groups: slices.Clone(saved.Groups), Order: cloneEntries(saved.Order)})
}

var configFiles = []app.FileFilter{{Name: "JSON", Pattern: "*.json"}}

func (w *workspace) importConnections() { w.importFrom(importSources[0]) }

func (w *workspace) importFrom(source importSource) {
	paths, err := app.OpenFiles(app.OpenFileOptions{Title: source.title, Filters: []app.FileFilter{source.files}})
	if errors.Is(err, app.ErrCanceled) || err == nil && len(paths) == 0 {
		return
	}
	if err != nil {
		w.report(err)
		return
	}
	w.transfer.begin(true)
	w.transfer.path, w.transfer.source = paths[0], source
	w.openBundle()
}

// openBundle looks into the file. One that is encrypted asks for its passphrase.
func (w *workspace) openBundle() {
	t := &w.transfer
	request := map[string]any{"path": t.path, "source": t.source.id}
	if t.step == askingPhrase {
		request["passphrase"] = t.passphrase
	}
	t.busy = true
	w.background.run(func() func() {
		var contents bundleContents
		err := w.core.call("bundles.open", request, &contents)
		return func() {
			t.busy = false
			switch {
			case err != nil && t.step == askingPhrase:
				t.failure = err.Error()
			case err != nil && strings.HasPrefix(err.Error(), "Please select dataSources.xml"):
				w.toaster.Show(tr("Please select dataSources.xml (required), and optionally dataSources.local.xml / db-forest-config.xml"), "", ui.ToastError)
			case err != nil:
				w.report(err)
			case contents.Encrypted:
				t.step = askingPhrase
			case len(contents.Connections) == 0:
				t.step = noTransfer
				w.toaster.Show(tr("No new connections to import"), "", ui.ToastInfo)
			default:
				layout := connectionLayout{}
				if contents.Layout != nil {
					layout = *contents.Layout
				}
				t.choose(contents.Connections, layout)
			}
		}
	})
}

func (w *workspace) takeBundle() {
	t := &w.transfer
	request := map[string]any{"path": t.path, "source": t.source.id, "ids": t.ids()}
	if t.passphrase != "" {
		request["passphrase"] = t.passphrase
	}
	t.busy = true
	w.background.run(func() func() {
		var imported bundleContents
		err := w.core.call("bundles.import", request, &imported)
		return func() {
			t.busy = false
			if err != nil {
				w.report(err)
				return
			}
			for _, c := range imported.Connections {
				w.putConnection(c)
			}
			w.sidebar.arranged()
			message := "No new connections to import"
			if n := len(imported.Connections); n > 0 {
				message = trf(t.source.success, n)
			}
			w.toaster.Show(tr(message), "", ui.ToastSuccess)
			if imported.GuessedUsers {
				w.toaster.Show(tr("Some DataGrip connections could not determine usernames and used default database usernames. Please verify and update connection credentials."), "", ui.ToastWarning)
			}
			w.transfer.begin(true)
			if imported.Layout != nil && len(imported.Layout.Order) > 0 {
				t.layout, t.step = *imported.Layout, offeringGroups
			}
		}
	})
}

// writeBundle asks where to save the file and writes it.
func (w *workspace) writeBundle(encrypted bool) {
	t := &w.transfer
	path, err := app.SaveFile(app.SaveFileOptions{SuggestedName: "dbx-connections.json", DefaultExtension: "json", Filters: configFiles})
	if errors.Is(err, app.ErrCanceled) {
		return
	}
	request := map[string]any{"path": path, "ids": t.ids()}
	if encrypted {
		request["passphrase"] = t.passphrase
	}
	t.busy = true
	w.background.run(func() func() {
		if err == nil {
			err = w.core.call("bundles.export", request, new(any))
		}
		return func() {
			t.busy = false
			if err != nil {
				t.step, t.failure = askingPhrase, trf("Failed to export connections: %s", err.Error())
				return
			}
			if encrypted {
				t.remembered = t.passphrase
			}
			t.begin(false)
			w.toaster.Show(tr("Connections exported successfully"), "", ui.ToastSuccess)
		}
	})
}

// declareTransferMenu is the button of the sidebar with the ways in and out.
func (w *workspace) declareTransferMenu() {
	t := &w.transfer
	button := ui.ButtonBase(tr("Import / Export")).Height(24).PadX(5).Gap(5).Items(ui.Center).Radius(6).Hover(ui.Look{}.Background(accent)).Focus(focusLook())
	button.Children(func() {
		ui.Icon(lucide.ArrowDownUp).Size(12, 12).Shrink(0).Color(mutedInk)
		ui.Text(tr("Import / Export")).FontSize(12).Color(mutedInk)
		ui.Icon(lucide.ChevronDown).Size(12, 12).Shrink(0).Color(mutedInk.WithAlpha(0.6))
	})
	if button.Clicked() {
		t.menu = !t.menu
	}
	ui.Menu(button, &t.menu, func(menu *ui.MenuItems) {
		menu.RowHeight(28)
		menu.FontSize(13)
		for _, source := range importSources {
			if menu.Item(tr(source.label)).Icon(lucide.Download).Clicked() {
				ui.After(func() { w.importFrom(source) })
			}
		}
		menu.Separator()
		if menu.Item(tr("Export Connections")).Icon(lucide.Upload).Clicked() {
			ui.After(w.exportConnections)
		}
	})
}

func (w *workspace) declareTransfer() {
	t := &w.transfer
	ui.Key("transfer of connections")
	switch t.step {
	case choosing:
		w.declareTransferChoice()
	case askingPhrase:
		w.declareTransferPassphrase()
	case warningPlain:
		w.declareTransferWarning()
	case offeringGroups:
		w.declareTransferGroups()
	}
}

func (w *workspace) declareTransferChoice() {
	t := &w.transfer
	title := "Select connections to export"
	if t.importing {
		title = "Select connections to import"
	}
	ids := t.ids()
	next := false
	dismissed, closed := dialog{title: tr(title), width: 520}.declare(func() {
		ui.Text(fmt.Sprintf("%d / %d", len(ids), len(t.connections))).FontSize(14).Color(mutedInk).Absolute().Top(-37).Right(48)
		ui.Row().FillWidth().Gap(8).Items(ui.Center).MarginTop(8).Children(func() {
			for _, all := range []bool{true, false} {
				label := "Deselect all"
				if all {
					label = "Select all"
				}
				ui.Key(label)
				if enabled(compactButton(label, nil), !t.busy).Clicked() {
					for _, c := range t.connections {
						t.chosen[c.ID] = all
					}
				}
			}
			ui.Spacer()
			ui.TextField(&t.search, tr("Search groups or connections"), tr("Search groups or connections")).Icon(lucide.Search).Width(208).Height(32).FontSize(12)
		})
		ui.Scroll().FillWidth().Height(288).MarginSides(12, 0, 6, 0).Radius(6).Border(1, hairline).Children(func() {
			ui.Column().FillWidth().Children(func() {
				if !t.declareEntries(t.layout.Order, 0, strings.TrimSpace(t.search) == "") {
					ui.Row().FillWidth().Justify(ui.Center).PadY(32).Children(func() {
						ui.Text(tr("No matching groups or connections")).FontSize(14).Color(mutedInk)
					})
				}
			})
		})
	}, func() {
		label := "Next"
		if t.importing {
			label = trf("Import %d", len(ids))
		}
		ui.Spacer()
		next = enabled(textButton(label, primaryButton, nil), len(ids) > 0 && !t.busy).Clicked()
	})
	switch {
	case next && t.importing:
		ui.After(w.takeBundle)
	case next:
		t.passphrase, t.confirmed, t.failure, t.step = t.remembered, t.remembered, "", askingPhrase
	case (dismissed || closed) && !t.busy:
		t.begin(t.importing)
	}
}

func (t *connectionTransfer) finds(name string) bool {
	return strings.Contains(strings.ToLower(name), strings.ToLower(strings.TrimSpace(t.search)))
}

// shows reports whether an entry or something in it matches the search.
func (t *connectionTransfer) shows(entry layoutEntry) bool {
	if group := t.layout.group(entry.ID); group != nil {
		return t.finds(group.Name) && len(t.layout.connections(entry.ID)) > 0 || slices.ContainsFunc(entry.Children, t.shows)
	}
	c := t.connection(entry.ID)
	return c != nil && t.finds(c.Name)
}

func (t *connectionTransfer) connection(id string) *connection {
	i := slices.IndexFunc(t.connections, func(c connection) bool { return c.ID == id })
	if i < 0 {
		return nil
	}
	return &t.connections[i]
}

// declareEntries lists what is in a group, all of it or what the search finds. It
// reports whether that is anything.
func (t *connectionTransfer) declareEntries(entries []layoutEntry, depth int, all bool) (any bool) {
	for _, entry := range entries {
		if !all && !t.shows(entry) {
			continue
		}
		ui.Key(entry.ID)
		group := t.layout.group(entry.ID)
		if group == nil {
			t.declareConnection(t.connection(entry.ID), depth)
			any = true
			continue
		}
		inside := t.layout.connections(entry.ID)
		if len(inside) == 0 {
			continue
		}
		any = true
		searching := strings.TrimSpace(t.search) != ""
		t.declareTransferGroup(group, inside, depth, searching)
		if searching || !t.folded[entry.ID] {
			t.declareEntries(entry.Children, depth+1, all || t.finds(group.Name))
		}
	}
	return any
}

func (t *connectionTransfer) declareTransferGroup(group *connectionGroup, inside []string, depth int, searching bool) {
	count := 0
	for _, id := range inside {
		if t.chosen[id] {
			count++
		}
	}
	ui.Row().FillWidth().Height(37).Shrink(0).PadLeft(12 + 20*float32(depth)).PadRight(12).Gap(8).Items(ui.Center).
		Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.5))).Children(func() {
		icon := lucide.ChevronDown
		if t.folded[group.ID] && !searching {
			icon = lucide.ChevronRight
		}
		fold := ui.ButtonBase(group.Name).Size(16, 16).Shrink(0).Items(ui.Center).Disabled(searching).Children(func() { ui.Icon(icon).Size(14, 14).Color(mutedInk) })
		if fold.Clicked() {
			t.folded[group.ID] = !t.folded[group.ID]
		}
		ui.Key("all of the group")
		all := count == len(inside)
		box := ui.Checkbox(&all, trf("Select %s", group.Name)).Size(14, 14).Shrink(0).Disabled(t.busy)
		if count > 0 && count < len(inside) {
			box.DrawOver(func(d *ui.DrawContext) {
				r := d.Rect
				d.Canvas.Rounded(r, 3, primaryInk)
				d.Canvas.Fill(gfx.Rect{X: r.X + 3, Y: r.Y + r.Height/2 - 1, Width: r.Width - 6, Height: 2}, onPrimary)
			})
		}
		if box.Changed() {
			for _, id := range inside {
				t.chosen[id] = all
			}
		}
		ui.Icon(lucide.FolderClosed).Size(16, 16).Shrink(0).Color(mutedInk)
		ui.Text(group.Name).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis().Basis(0).Grow(1).LabelFor(box.N().ID)
	})
	ui.Slot().FillWidth().Height(1).Shrink(0).Background(hairline)
}

func (t *connectionTransfer) declareConnection(c *connection, depth int) {
	ui.Row().FillWidth().Height(52).Shrink(0).PadLeft(48 + 20*float32(depth)).PadRight(12).PadTop(8).Gap(12).Items(ui.Start).
		Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.5))).Children(func() {
		chosen := t.chosen[c.ID]
		box := ui.Checkbox(&chosen, trf("Select %s", c.Name)).Size(14, 14).Shrink(0).MarginTop(4).Disabled(t.busy)
		if box.Changed() {
			t.chosen[c.ID] = chosen
		}
		ui.Row().MarginTop(2).Shrink(0).Children(func() {
			kindLogo(&connectionKind{databaseType: c.DatabaseType, profile: c.DriverProfile}, 16)
		})
		ui.Column().Basis(0).Grow(1).MinWidth(0).LabelFor(box.N().ID).Children(func() {
			ui.Text(c.Name).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
			ui.Text(c.about()).FontSize(12).LineHeight(16).Color(mutedInk).Ellipsis()
		})
	})
	ui.Slot().FillWidth().Height(1).Shrink(0).Background(hairline)
}

// about is what a connection is and where it goes.
func (c *connection) about() string {
	parts := []string{c.typeLabel(), c.endpoint(), c.Database}
	return strings.Join(slices.DeleteFunc(parts, func(part string) bool { return strings.TrimSpace(part) == "" }), " · ")
}

func (w *workspace) declareTransferPassphrase() {
	t := &w.transfer
	title, about, label := "Encrypt & Export", "To include connection passwords in the export, set a passphrase for encryption. You will need the same passphrase to import.", "Export encrypted"
	if t.importing {
		title, about, label = "Decrypt File", "This file is encrypted. Enter the passphrase to decrypt it, then choose which connections to import.", "Decrypt"
	}
	confirmed, plain := false, false
	dismissed, closed := dialog{title: tr(title), icon: &lucide.Lock, calm: true, width: 440}.declare(func() {
		ui.Column().FillWidth().Gap(16).MarginTop(14).Children(func() {
			paragraph(about)
			field := func(value *string, label, placeholder string) ui.Box {
				var box ui.Box
				ui.Column().FillWidth().Gap(8).Children(func() {
					ui.Text(tr(label)).FontSize(14).LineHeight(14).Weight(gfx.WeightMedium).Color(ink)
					box = t.fields.secret(value, label, placeholder).Disabled(t.busy)
				})
				return box
			}
			first := field(&t.passphrase, "Passphrase", "Enter passphrase").AutoFocus()
			confirmed = t.importing && first.Submitted()
			if !t.importing {
				confirmed = field(&t.confirmed, "Confirm Passphrase", "Re-enter passphrase").Submitted()
			}
			if t.failure != "" {
				ui.Wrap(t.failure).FontSize(14).LineHeight(20).Color(danger).FillWidth()
			}
		})
	}, func() {
		ui.Spacer()
		if !t.importing {
			plain = enabled(textButton("Export without encryption", outlineButton, nil), !t.busy).Clicked()
		}
		confirmed = enabled(textButton(label, primaryButton, nil), !t.busy).Clicked() || confirmed
	})
	switch {
	case confirmed && !t.busy:
		if t.failure = tr(t.refused()); t.failure == "" && t.importing {
			ui.After(w.openBundle)
		} else if t.failure == "" {
			ui.After(func() { w.writeBundle(true) })
		}
	case plain:
		t.step, t.failure = warningPlain, ""
	case (dismissed || closed) && !t.busy:
		t.begin(t.importing)
	}
}

// refused is why a passphrase cannot be used, or nothing.
func (t *connectionTransfer) refused() string {
	switch {
	case t.passphrase == "":
		return "Passphrase is required"
	case !t.importing && t.passphrase != t.confirmed:
		return "Passphrases do not match"
	case !t.importing && len([]rune(t.passphrase)) < 4:
		return "Passphrase must be at least 4 characters"
	}
	return ""
}

func (w *workspace) declareTransferWarning() {
	t := &w.transfer
	ui.Part("cancel")
	cancelID := ui.ID()
	cancel, confirmed := false, false
	dismissed, closed := dialog{title: tr("Export without encryption?"), width: 440, focus: cancelID}.declare(func() {
		paragraph("An unencrypted configuration file may contain database passwords, SSH Tunnel credentials, and other sensitive information. Anyone who can access the file may read these credentials. Use this only for temporary migration in a trusted environment.")
	}, func() {
		ui.Spacer()
		cancel = enabled(textButton("Cancel", outlineButton, nil).Hit(cancelID, tr("Cancel")), !t.busy).Clicked()
		confirmed = enabled(textButton("Export without encryption", dangerButton, nil), !t.busy).Clicked()
	})
	if confirmed {
		ui.After(func() { w.writeBundle(false) })
	} else if (cancel || dismissed || closed) && !t.busy {
		t.step = askingPhrase
	}
}

func (w *workspace) declareTransferGroups() {
	t := &w.transfer
	cancel, apply := false, false
	dismissed, closed := dialog{title: tr("Import Groups"), width: 400}.declare(func() {
		paragraph("The imported file contains connection groups. Apply them?")
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Clicked()
		apply = textButton("Apply", primaryButton, nil).Clicked()
	})
	if apply {
		w.sidebar.groups.layout.merge(t.layout)
		w.sidebar.arranged()
	}
	if apply || cancel || dismissed || closed {
		t.begin(true)
	}
}
