package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// productionScope is a connection with production safeguards, for all of it or for the
// databases with these names.
type productionScope struct {
	id, path  string
	kind      string
	databases []string
	whole     bool
}

func (w *workspace) productionScopes() []productionScope {
	layout := &w.sidebar.groups.layout
	groups := map[string][]string{}
	for _, group := range layout.paths() {
		groups[group.id] = group.names
	}
	var scopes []productionScope
	for i := range w.connections {
		c := &w.connections[i]
		scope := productionScope{id: c.ID, kind: c.DatabaseType, whole: c.Production}
		if !scope.whole {
			scope.databases = slices.DeleteFunc(strings.Split(c.ProductionDatabases, "\n"), func(name string) bool { return name == "" })
		}
		if !scope.whole && len(scope.databases) == 0 {
			continue
		}
		_, _, group := layout.find(c.ID)
		scope.path = strings.Join(append(slices.Clone(groups[group]), c.Name), " / ")
		scopes = append(scopes, scope)
	}
	return scopes
}

// matches reports whether a search shows a scope. One of a whole connection always shows,
// for what is looked for can be in it.
func (s *productionScope) matches(term string) bool {
	has := func(text string) bool { return strings.Contains(strings.ToLower(text), term) }
	return s.whole || has(s.path) || slices.ContainsFunc(s.databases, has)
}

func (w *workspace) declareProductionScopes() {
	scopes, search := w.productionScopes(), &w.settings.productionSearch
	term := strings.ToLower(strings.TrimSpace(*search))
	shown := slices.DeleteFunc(slices.Clone(scopes), func(s productionScope) bool { return !s.matches(term) })
	ui.Column().FillWidth().Shrink(0).Pad(12).Gap(8).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
		ui.Flow().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			ui.Text(trf("Production environment · Protection scope (%d)", len(scopes))).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink)
			ui.Spacer()
			if len(scopes) > 0 {
				const label = "Search connections or databases..."
				ui.TextField(search, tr(label), tr(label)).Icon(lucide.Search).Width(230).Height(28).FontSize(12)
			}
		})
		hint(tr("Production protection: writes, DDL, imports, exports, and other changes on production databases require an extra confirmation before they run. Ordinary queries are unaffected. It does not make the connection read-only."))
		if term != "" && slices.ContainsFunc(shown, func(s productionScope) bool { return s.whole }) {
			hint(tr("Fully protected connections stay visible. They cover all databases or namespaces on that connection. This list does not check which ones exist."))
		}
		if len(shown) == 0 {
			text := "No databases selected"
			if term != "" {
				text = "No matching options"
			}
			hint(tr(text))
			return
		}
		ui.Scroll().FillWidth().MaxHeight(192).Radius(6).Border(1, hairline).Background(paper).Children(func() {
			for i := range shown {
				scope := &shown[i]
				ui.Key(scope.id)
				if i > 0 {
					rule()
				}
				ui.Row().FillWidth().PadX(12).PadY(8).Gap(12).Items(ui.Start).Children(func() {
					words := productionWordsOf(scope.kind)
					about := tr(words.all)
					if !scope.whole {
						about = trf(words.chosen+" (%d) · %s", len(scope.databases), strings.Join(scope.databases, ", "))
					}
					ui.Wrap(scope.path).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink).Basis(0).Grow(1)
					ui.Wrap(about).FontSize(12).LineHeight(16).Color(ink).Basis(0).Grow(1)
				})
			}
		})
	})
}
