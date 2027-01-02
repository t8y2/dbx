package main

import (
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// databaseChoice is a database of a server, to be shown or to be protected.
type databaseChoice struct {
	Name   string `json:"name"`
	System bool   `json:"system"` // hidden unless it is chosen
}

// databasePicker chooses databases of a connection: those the sidebar shows, or those
// that are in production.
type databasePicker struct {
	applied    bool // the user has chosen, and not gone back
	open       bool
	production bool
	schemas    bool   // they are the schemas of the only database there is
	database   string // or of this one
	names      []databaseChoice
	rules      []string // wildcard patterns, which show what they match too
	edits      bool     // the patterns can be typed, in the sidebar's choice
	typed      string   // them, as they are typed
	failure    string
	selected   map[string]bool
	showSystem bool
	search     [2]string
	checked    [2]map[string]bool
	// A choice of schemas in the sidebar can be applied to the other databases too.
	offersOthers, others bool
	saved                bool // with Save, not with Show all
}

const (
	availableSide = 0
	selectedSide  = 1
)

// filterObjects chooses what of a saved connection the sidebar shows.
func (w *workspace) filterObjects(id string) {
	w.fillDialogThen(id, func() {
		w.dialog.filtering = true
		w.pickVisibleDatabases()
	})
}

// reread shows what is in a connection as it is now, if it was open.
func (s *sidebar) reread(id string) {
	tree := s.contents
	i := slices.IndexFunc(tree.roots, func(root *treeNode) bool { return root.at.ConnectionID == id })
	if i < 0 || !tree.roots[i].expanded {
		return
	}
	s.stale = true
	tree.follow(s.workspace.connections)
	if root := tree.roots[i]; !root.expanded {
		tree.toggle(root)
	}
}

// declareFilter is that choice without the form of the connection.
func (w *workspace) declareFilter() {
	d := &w.dialog
	d.databases.declare(d)
	switch {
	case d.databases.open || d.busy != noWork:
	case d.databases.applied:
		d.databases.applied = false
		ui.After(w.saveConnection)
	case d.failed:
		ui.After(func() { w.toaster.Show(d.outcome, "", ui.ToastError); w.closeDialog() })
	default:
		ui.After(w.closeDialog)
	}
}

func (w *workspace) pickVisibleDatabases()    { w.pickDatabases(false) }
func (w *workspace) pickProductionDatabases() { w.pickDatabases(true) }

func (w *workspace) pickDatabases(production bool) {
	d := &w.dialog
	draft, err := d.ready()
	if err != nil {
		d.said(err.Error(), true)
		return
	}
	d.forget()
	d.busy = databaseWork
	task := d.task
	w.background.run(func() func() {
		names, err := w.core.draftDatabases(draft)
		return func() {
			if d.task != task {
				return
			}
			d.busy = noWork
			if err != nil {
				names = nil
			}
			d.databases.begin(production, &d.config, names)
			if err != nil {
				d.databases.failure = err.Error()
			}
			if d.filtering && !d.databases.schemas {
				d.databases.editRules(&d.config)
			}
		}
	})
}

func (p *databasePicker) begin(production bool, config *connectionConfig, names []databaseChoice) {
	slices.SortFunc(names, func(a, b databaseChoice) int { return strings.Compare(a.Name, b.Name) })
	*p = databasePicker{open: true, production: production, names: names, selected: map[string]bool{}, checked: [2]map[string]bool{{}, {}}}
	kind := kindOf(config.DatabaseType, config.DriverProfile)
	p.schemas = !production && kind != nil && kind.startsWithSchemas()
	chosen := config.VisibleDatabases
	if own, ok := config.VisibleSchemas[""]; ok && p.schemas {
		chosen = own
	}
	if !production && !p.schemas && !slices.Equal(config.VisiblePatterns, everyDatabase) {
		p.rules = config.VisiblePatterns
	}
	for _, choice := range names {
		switch {
		case production:
			p.selected[choice.Name] = len(config.ProductionDatabases) == 0 ||
				slices.ContainsFunc(config.ProductionDatabases, func(name string) bool { return strings.EqualFold(name, choice.Name) })
		case len(config.VisiblePatterns) > 0 && p.rules == nil && !p.schemas:
			p.selected[choice.Name] = true
		case chosen != nil || p.rules != nil:
			p.selected[choice.Name] = slices.Contains(chosen, choice.Name)
		default:
			p.selected[choice.Name] = !choice.System
		}
		if p.selected[choice.Name] && choice.System {
			p.showSystem = true
		}
	}
	maps.DeleteFunc(p.selected, func(_ string, on bool) bool { return !on })
}

// editRules lets the patterns be typed, as VisibleDatabasesDialog.vue does. The form of a
// connection only shows them.
func (p *databasePicker) editRules(config *connectionConfig) {
	p.edits, p.typed = true, strings.Join(config.VisiblePatterns, ", ")
	p.rules = rulesOf(p.typed)
}

// patternsOf are the patterns in a text: parseVisibleDatabasePatternsInput of visibleDatabases.ts.
func wildcardsOf(text string) []string {
	var patterns []string
	for _, part := range strings.FieldsFunc(text, func(r rune) bool { return strings.ContainsRune("\n,，;；", r) }) {
		if pattern := strings.TrimSpace(part); pattern != "" && !slices.Contains(patterns, pattern) {
			patterns = append(patterns, pattern)
		}
	}
	return patterns
}

// rulesOf are the typed patterns but for the one of all databases, which follows from what is
// selected and whether the system's are shown.
func rulesOf(text string) []string {
	rules := slices.DeleteFunc(wildcardsOf(text), func(pattern string) bool { return pattern == everyDatabase[0] })
	if len(rules) == 0 {
		return nil
	}
	return rules
}

func (p *databasePicker) matched(name string) bool { return matchesAny(p.rules, name) }

// matchedOnly counts what shows because of a pattern alone.
func (p *databasePicker) matchedOnly() (only int, some bool) {
	for _, choice := range p.names {
		if p.matched(choice.Name) {
			some = true
			if !p.selected[choice.Name] {
				only++
			}
		}
	}
	return only, some
}

// canSave reports whether anything would be chosen.
func (p *databasePicker) canSave() bool {
	return len(p.selected) > 0 || p.rules != nil || p.edits && len(wildcardsOf(p.typed)) > 0
}

// everyDatabase is the pattern that shows all databases, also those of the server.
var everyDatabase = []string{"%"}

func matchesAny(patterns []string, name string) bool {
	return slices.ContainsFunc(patterns, func(pattern string) bool {
		quoted := strings.NewReplacer("%", ".*", "_", ".").Replace(regexp.QuoteMeta(strings.TrimSpace(pattern)))
		matched, err := regexp.MatchString("(?s)^"+quoted+"$", name)
		return err == nil && matched && pattern != ""
	})
}

// matchesSearch looks for text in a name. With a % the text is a pattern for all of it.
func matchesSearch(name, query string) bool {
	name, query = strings.ToLower(name), strings.ToLower(strings.TrimSpace(query))
	if !strings.Contains(query, "%") {
		return strings.Contains(name, query)
	}
	parts := strings.Split(query, "%")
	last := len(parts) - 1
	if !strings.HasPrefix(name, parts[0]) {
		return false
	}
	name = name[len(parts[0]):]
	for _, part := range parts[1:last] {
		i := strings.Index(name, part)
		if i < 0 {
			return false
		}
		name = name[i+len(part):]
	}
	return strings.HasSuffix(name, parts[last])
}

// pickerWords are the texts of the picker, which has databases or schemas.
type pickerWords struct{ title, about, failed, empty, system, wildcard string }

func (p *databasePicker) words() pickerWords {
	if p.schemas {
		return pickerWords{
			title: "Schema Filter", about: "Choose which schemas are shown under \"%s\".", failed: "Failed to load schemas: %s",
			empty: "Select at least one schema, or use Show all to clear the filter.", system: "Show system schemas",
			wildcard: "Search supports the % wildcard: app_% shows only schemas starting with app_",
		}
	}
	return pickerWords{
		title: "Visible Databases", about: "Choose which databases are shown under \"%s\".", failed: "Failed to load databases: %s",
		empty: "Select at least one database, or use Show all to clear the filter.", system: "Show system databases",
		wildcard: "Search supports the % wildcard: app_% shows only databases starting with app_",
	}
}

// chosen are the selected names in their order.
func (p *databasePicker) chosen() []string {
	names := []string{}
	for _, choice := range p.names {
		if p.selected[choice.Name] {
			names = append(names, choice.Name)
		}
	}
	return names
}

func (p *databasePicker) save(config *connectionConfig) {
	names := p.chosen()
	if p.production {
		config.Production, config.ProductionDatabases = false, names
		return
	}
	if p.schemas {
		if p.database == "" {
			config.VisibleDatabases, config.VisiblePatterns = nil, nil
		}
		config.VisibleSchemas = maps.Clone(config.VisibleSchemas)
		if config.VisibleSchemas == nil {
			config.VisibleSchemas = map[string][]string{}
		}
		config.VisibleSchemas[p.database] = names
		return
	}
	// To select all that would show anyway is no filter: new databases have to show too.
	filters := slices.ContainsFunc(p.names, func(c databaseChoice) bool { return p.selected[c.Name] == c.System })
	every := len(names) == len(p.names)
	if len(names) == 0 {
		names = nil // an empty list would show nothing
	}
	switch {
	case p.rules != nil && !(every && filters):
		config.VisibleDatabases, config.VisiblePatterns = names, p.rules
	case !filters:
		config.VisibleDatabases, config.VisiblePatterns = nil, nil
	case every:
		config.VisibleDatabases, config.VisiblePatterns = nil, everyDatabase
	default:
		config.VisibleDatabases, config.VisiblePatterns = names, nil
	}
}

// visibleSummary is what the button says that chooses the databases to show.
func (c *connectionConfig) visibleSummary(names []databaseChoice) string {
	if kind := kindOf(c.DatabaseType, c.DriverProfile); kind != nil && kind.startsWithSchemas() {
		chosen, ok := c.VisibleSchemas[""]
		if !ok && c.VisibleDatabases == nil {
			return "Visible Object Filter"
		}
		return selectedOf(max(len(chosen), len(c.VisibleDatabases)), len(names))
	}
	if c.VisibleDatabases == nil && (len(c.VisiblePatterns) == 0 || slices.Equal(c.VisiblePatterns, everyDatabase)) {
		return "Select Visible Databases"
	}
	return selectedOf(len(c.VisibleDatabases), len(names))
}

// selectedOf leaves out all there are while that is not known.
func selectedOf(count, all int) string {
	if all == 0 {
		return trf("%d selected", count)
	}
	return trf("%d/%d selected", count, all)
}

func (p *databasePicker) declare(d *connectionDialog) {
	if !p.open {
		return
	}
	name := firstText(p.database, strings.TrimSpace(d.config.Name), d.kind.label)
	if p.production {
		ui.Key("production databases")
		p.declareProduction(d, name)
		return
	}
	ui.Key("visible databases")
	cancel := false
	words := p.words()
	dismissed, closed := dialog{title: tr(words.title), width: 720}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Wrap(trf(words.about, name)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			if p.failure != "" {
				failureBox(trf(words.failed, p.failure))
				return
			}
			p.declareRules(words)
			if slices.ContainsFunc(p.names, func(c databaseChoice) bool { return c.System }) {
				ui.Row().Gap(8).Items(ui.Center).Children(func() {
					box := ui.Checkbox(&p.showSystem, tr(words.system)).Size(14, 14)
					ui.Text(tr(words.system)).FontSize(12).Color(mutedInk).LabelFor(box.N().ID)
				})
			}
			p.declareTransfer()
			if p.offersOthers {
				p.declareOthers()
			}
		})
	}, func() {
		filtered := !p.edits || d.config.VisibleDatabases != nil || len(wildcardsOf(p.typed)) > 0
		if enabled(textButton("Show all", ghostButton, nil), filtered).Clicked() {
			if p.database == "" {
				d.config.VisibleDatabases, d.config.VisiblePatterns = nil, nil
			}
			if p.schemas {
				d.config.VisibleSchemas = maps.Clone(d.config.VisibleSchemas)
				delete(d.config.VisibleSchemas, p.database)
			} else if p.showSystem {
				d.config.VisiblePatterns = everyDatabase
			}
			p.open, p.applied = false, true
		}
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Clicked()
		if enabled(textButton("Save", primaryButton, nil), p.failure == "" && p.canSave()).Clicked() {
			p.save(&d.config)
			p.saved = true
			p.open, p.applied = false, true
		}
	})
	if cancel || dismissed || closed {
		p.open = false
	}
}

// declareRules is the field of the patterns, or what they are, and what is wrong with the choice.
func (p *databasePicker) declareRules(words pickerWords) {
	if p.edits {
		ui.Column().FillWidth().Gap(4).Children(func() {
			ui.TextField(&p.typed, tr("Wildcards, e.g. %n1%, comma separated"), tr("Wildcards, e.g. %n1%, comma separated")).
				Icon(lucide.Asterisk).FillWidth().Height(34).FontSize(14)
			p.rules = rulesOf(p.typed)
			hint := tr("Both pattern matches and manually selected databases are shown. To show only matches, move all manually selected databases from right to left (% matches any number of characters, _ matches one).")
			if all := wildcardsOf(p.typed); len(all) > 0 {
				matching := 0
				for _, choice := range p.names {
					if matchesAny(all, choice.Name) {
						matching++
					}
				}
				hint += " · " + trf("%d matching", matching)
			}
			ui.Wrap(hint).FontSize(12).LineHeight(16).Color(mutedInk).PadX(4).FillWidth()
		})
	} else if p.rules != nil {
		matching := 0
		for _, choice := range p.names {
			if p.matched(choice.Name) {
				matching++
			}
		}
		ui.Text(strings.Join(p.rules, ", ") + " · " + trf("%d matching", matching)).FontSize(12).Color(mutedInk).Ellipsis()
	}
	_, some := p.matchedOnly()
	switch {
	case !p.canSave():
		ui.Text(tr(words.empty)).FontSize(12).Color(danger)
	case p.edits && len(p.selected) == 0 && p.rules != nil && !some:
		ui.Wrap(tr("No database matches the patterns yet. After saving, this connection shows no databases until one matches.")).
			FontSize(12).LineHeight(16).Color(warning).FillWidth()
	}
}

func failureBox(text string) {
	ui.Scroll().FillWidth().Height(288).Pad(12).Radius(6).Border(1, hairline).Children(func() {
		ui.Wrap(text).FontSize(14).LineHeight(20).Color(danger).FillWidth()
	})
}

// listed are the names of a side that its search finds.
func (p *databasePicker) listed(side int) (names []string, all int) {
	for _, choice := range p.names {
		shown := p.selected[choice.Name] || p.matched(choice.Name)
		if shown != (side == selectedSide) || choice.System && !p.showSystem {
			continue
		}
		all++
		if matchesSearch(choice.Name, p.search[side]) {
			names = append(names, choice.Name)
		}
	}
	return names, all
}

func (p *databasePicker) move(side int, names []string) {
	for _, name := range names {
		if side == availableSide {
			p.selected[name] = true
		} else {
			delete(p.selected, name)
		}
		delete(p.checked[side], name)
	}
}

// declareOthers is the choice to apply that of the schemas to the other databases.
func (p *databasePicker) declareOthers() {
	const label = "Apply to other visible databases"
	ui.Column().FillWidth().Gap(4).Children(func() {
		ui.Row().Gap(8).Items(ui.Center).Children(func() {
			box := ui.Checkbox(&p.others, tr(label)).Size(14, 14)
			ui.Text(tr(label)).FontSize(14).Color(ink).LabelFor(box.N().ID)
		})
		ui.Wrap(tr("Replace filters in visible databases on this connection that contain any selected schema.")).
			FontSize(12).LineHeight(16).Color(mutedInk).FillWidth().MarginLeft(22)
	})
}

func (p *databasePicker) declareTransfer() {
	ui.Row().FillWidth().Gap(12).Children(func() {
		p.declareSide(availableSide, "Available")
		ui.Column().Shrink(0).Height(336).Gap(8).Justify(ui.Center).Children(func() {
			for side, button := range []struct {
				name string
				icon gfx.Icon
			}{{"Add checked objects", lucide.ArrowRight}, {"Remove checked objects", lucide.ArrowLeft}} {
				ui.Key(button.name)
				names, _ := p.listed(side)
				names = slices.DeleteFunc(names, func(name string) bool { return !p.checked[side][name] })
				if enabled(squareButton(tr(button.name), button.icon).Size(28, 28), len(names) > 0).Clicked() {
					ui.After(func() { p.move(side, names) })
				}
			}
		})
		p.declareSide(selectedSide, "Selected")
	})
	only, some := p.matchedOnly()
	ui.Row().Gap(12).Items(ui.Center).Children(func() {
		ui.Text(trf("Manually selected: %d", len(p.selected))).FontSize(12).Color(mutedInk)
		if some {
			ui.Row().Gap(4).Items(ui.Center).Children(func() {
				ui.Icon(lucide.Asterisk).Size(14, 14).Color(mutedInk)
				ui.Text(trf("Additional rule matches: %d", only)).FontSize(12).Color(mutedInk)
			})
		}
		ui.Text(trf("Visible: %d", len(p.selected)+only)).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
	})
}

func (p *databasePicker) declareSide(side int, title string) {
	names, all := p.listed(side)
	checked := p.checked[side]
	ui.Key(title)
	ui.Column().Basis(0).Grow(1).MinWidth(0).Height(336).Radius(6).Border(1, hairline).Children(func() {
		ui.Column().FillWidth().Shrink(0).Pad(8).Gap(8).Children(func() {
			count := fmt.Sprint(all)
			if strings.TrimSpace(p.search[side]) != "" {
				count = fmt.Sprintf("%d/%d", len(names), all)
			}
			ui.Text(fmt.Sprintf("%s (%s)", tr(title), count)).FontSize(12).Bold().Color(ink)
			label := trf("Search %s...", strings.ToLower(tr(title)))
			ui.TextField(&p.search[side], label, label).Icon(lucide.Search).FillWidth().Height(34).
				Tooltip(tr(p.words().wildcard))
			movable := slices.DeleteFunc(slices.Clone(names), func(name string) bool { return side == selectedSide && !p.selected[name] })
			ui.Row().Height(28).Gap(8).Items(ui.Center).Children(func() {
				marked := 0
				for _, name := range movable {
					if checked[name] {
						marked++
					}
				}
				every := marked > 0 && marked == len(movable)
				box := ui.Checkbox(&every, tr("Select search results")).Size(14, 14).Mixed(marked > 0 && marked < len(movable)).Disabled(len(movable) == 0)
				ui.Text(tr("Select search results")).FontSize(12).Color(ink).LabelFor(box.N().ID)
				if box.Changed() {
					for _, name := range movable {
						checked[name] = every
					}
				}
			})
		})
		ui.Slot().FillWidth().Height(1).Shrink(0).Background(hairline)
		if len(names) == 0 {
			ui.Text(trIn("grid.noSearchResults", "No matches")).FontSize(12).Color(mutedInk).Margin(12)
			return
		}
		ui.Scroll().Lazy().FillWidth().Basis(0).Grow(1).Pad(4).Children(func() {
			for _, name := range names {
				ui.Key(name)
				held := side == selectedSide && !p.selected[name] // by a pattern
				row := ui.ButtonBase(name).FillWidth().Height(32).Shrink(0).PadX(8).Gap(8).Items(ui.Center).Radius(4).Hover(ui.Look{}.Background(accent))
				row.Children(func() {
					if held {
						ui.Slot().Size(14, 14).Shrink(0).Radius(3).Border(1, mutedInk.WithAlpha(0.4))
					} else {
						checkMark(checked[name])
					}
					ui.Text(name).FontSize(14).Color(ink).Ellipsis().Basis(0).Grow(1)
					if side == selectedSide && p.matched(name) {
						ui.Icon(lucide.Asterisk).Size(16, 16).Shrink(0).Color(mutedInk)
					}
				})
				if row.Clicked() && !held {
					if row.DoubleClicked() {
						ui.After(func() { p.move(side, []string{name}) })
					} else {
						checked[name] = !checked[name]
					}
				}
			}
		})
	})
}

// checkMark is a check box that a row around it works.
func checkMark(on bool) {
	ui.Slot().Size(14, 14).Shrink(0).Draw(func(d *ui.DrawContext) {
		if !on {
			d.Canvas.RoundedBorder(d.Rect, 3, 1, mutedInk, raised)
			return
		}
		d.Canvas.Rounded(d.Rect, 3, primaryInk)
		r := d.Rect
		d.Canvas.DrawIcon(lucide.Check, gfx.Rect{X: r.X + 1, Y: r.Y + 1, Width: 12, Height: 12}, onPrimary)
	})
}

func (p *databasePicker) declareProduction(d *connectionDialog, name string) {
	cancel := false
	words := productionWordsOf(d.config.DatabaseType)
	dismissed, closed := dialog{title: tr(words.title), width: 460}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Wrap(trf(words.about, name)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			ui.TextField(&p.search[availableSide], tr(words.search), tr(words.search)).Icon(lucide.Search).FillWidth()
			if p.failure != "" {
				failureBox(trf(words.failed, p.failure))
				return
			}
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				ui.Text(trf("%d/%d selected", len(p.selected), len(p.names))).FontSize(12).Color(mutedInk)
				ui.Spacer()
				if linkButton("Select all") {
					for _, choice := range p.names {
						p.selected[choice.Name] = true
					}
				}
				if linkButton("Clear") {
					clear(p.selected)
				}
			})
			if len(p.names) == 0 {
				ui.Text(tr(words.empty)).FontSize(12).Color(mutedInk)
				return
			}
			if len(p.selected) == 0 {
				ui.Text(tr(words.none)).FontSize(12).Color(danger)
			}
			ui.Scroll().Lazy().FillWidth().Height(288).Pad(4).Radius(6).Border(1, hairline).Children(func() {
				for _, choice := range p.names {
					if !matchesSearch(choice.Name, p.search[availableSide]) {
						continue
					}
					ui.Key(choice.Name)
					row := ui.ButtonBase(choice.Name).Justify(ui.Start).FillWidth().Height(32).Shrink(0).PadX(8).Gap(8).Items(ui.Center).Radius(4).Hover(ui.Look{}.Background(accent))
					row.Children(func() {
						checkMark(p.selected[choice.Name])
						ui.Text(choice.Name).FontSize(14).Color(ink).Ellipsis()
					})
					if row.Clicked() {
						if p.selected[choice.Name] {
							delete(p.selected, choice.Name)
						} else {
							p.selected[choice.Name] = true
						}
					}
				}
			})
		})
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Clicked()
		if enabled(textButton("Save", primaryButton, nil), p.failure == "" && len(p.selected) > 0).Clicked() {
			p.save(&d.config)
			p.open = false
		}
	})
	if cancel || dismissed || closed {
		p.open = false
	}
}

func linkButton(label string) bool {
	button := ui.ButtonBase(tr(label)).Focus(focusLook()).Radius(4)
	tint := mutedInk
	if button.State().Hovered {
		tint = ink
	}
	return button.Children(func() { ui.Text(tr(label)).FontSize(12).Color(tint) }).Clicked()
}
