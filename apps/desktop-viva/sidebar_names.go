package main

import (
	"encoding/json"
	"maps"
	"net/url"
	"slices"
	"strings"

	"github.com/vivaui/viva/ui"
)

// objectFilter chooses the objects a group of the tree lists by their names.
type objectFilter struct {
	Include []string `json:"includePatterns"`
	Exclude []string `json:"excludePatterns"`
}

// filteredKinds are the kinds of objects with a filter of their own, as the web client names
// their groups in the keys of the filters.
var filteredKinds = map[objectKind]string{
	tableKind: "group-tables", viewKind: "group-views", materializedViewKind: "group-materialized-views",
	procedureKind: "group-procedures", functionKind: "group-functions",
}

// filterKey is what the filter of a database or of a group is stored under, or "" when the
// node has none. It is the key of the web client.
func (n *treeNode) filterKey() string {
	kind, schema := "database", ""
	if n.kind == groupNode {
		kind, schema = filteredKinds[n.of], n.at.Schema
	}
	if n.kind != databaseNode && n.kind != groupNode || kind == "" {
		return ""
	}
	parts := []string{n.at.ConnectionID, "", n.at.Database, schema, kind}
	for i := range parts {
		parts[i] = strings.ReplaceAll(url.QueryEscape(parts[i]), "+", "%20") // PathEscape leaves colons
	}
	return strings.Join(parts, ":")
}

// filterOf is the filter for what a group lists: its own, or for tables that of their database.
func (s *sidebar) filterOf(n *treeNode) *objectFilter {
	filters := s.workspace.panes.layout.NameFilters
	if len(filters) == 0 || n.kind != groupNode {
		return nil
	}
	keys := []string{n.filterKey()}
	if n.of == tableKind {
		keys = append(keys, (&treeNode{kind: databaseNode, at: n.at}).filterKey())
	}
	for _, key := range keys {
		if filter, ok := filters[key]; ok {
			return &filter
		}
	}
	return nil
}

// filterForm edits the filter of a node.
type filterForm struct {
	node             *treeNode
	include, exclude string // a pattern on a line
}

func (s *sidebar) editFilter(n *treeNode) {
	filter := s.workspace.panes.layout.NameFilters[n.filterKey()]
	s.filter = filterForm{n, strings.Join(filter.Include, "\n"), strings.Join(filter.Exclude, "\n")}
}

func patternsOf(text string) []string {
	patterns := []string{}
	for line := range strings.Lines(text) {
		if line = strings.TrimSpace(line); line != "" {
			patterns = append(patterns, line)
		}
	}
	return patterns
}

func (s *sidebar) declareFilter() {
	f := &s.filter
	if f.node == nil {
		return
	}
	ui.Key("name filter")
	cancel, save := false, false
	dismissed, closed := dialog{title: tr("Filters..."), width: 576, fills: true}.declare(func() {
		ui.Column().FillWidth().Gap(16).Children(func() {
			ui.Wrap(tr("Show only object names that match the include list, then hide names that match the exclude list. One SQL LIKE pattern per line.")).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			f.declareCopy(s)
			for _, side := range []struct {
				patterns    *string
				label, hint string
			}{{&f.include, "Include object name patterns", "Example:\nads_%\nuser_%"}, {&f.exclude, "Exclude object name patterns", "Example:\n%_bak\ntmp_%"}} {
				ui.Key(side.label)
				ui.Column().FillWidth().Gap(6).Children(func() {
					formLabel(side.label)
					ui.TextArea(side.patterns, tr(side.label), tr(side.hint)).FillWidth().Height(112).FontSize(12).Radius(6)
				})
			}
			ui.Wrap(tr("Use SQL LIKE syntax: % matches any characters, _ matches one character. Matching is case-insensitive.")).
				FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
		})
	}, func() {
		if textButton(tr("Clear"), quietButton, nil).Clicked() {
			f.include, f.exclude = "", ""
		}
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		save = textButton(tr("Save"), primaryButton, nil).Clicked()
	})
	if save {
		n, filter := f.node, objectFilter{patternsOf(f.include), patternsOf(f.exclude)}
		ui.After(func() { s.setFilter(n, filter) })
	}
	if save || cancel || dismissed || closed {
		f.node = nil
	}
}

// declareCopy offers the filters of other places for the same kind of objects.
func (f *filterForm) declareCopy(s *sidebar) {
	filters, own := s.workspace.panes.layout.NameFilters, f.node.filterKey()
	kind := own[strings.LastIndexByte(own, ':'):]
	keys := []string{""}
	for _, key := range slices.Sorted(maps.Keys(filters)) {
		if key != own && strings.HasSuffix(key, kind) && s.filterPlace(key) != "" {
			keys = append(keys, key)
		}
	}
	if len(keys) == 1 {
		return
	}
	chosen := ""
	hint := tr("Copy filters from")
	if ui.Select(&chosen, keys, func(key string) string {
		if key == "" {
			return hint
		}
		return s.filterPlace(key)
	}).Label(hint).FillWidth().Height(36).Changed() && chosen != "" {
		f.include, f.exclude = strings.Join(filters[chosen].Include, "\n"), strings.Join(filters[chosen].Exclude, "\n")
	}
}

// filterPlace says where a filter is set, or "" when its connection is gone.
func (s *sidebar) filterPlace(key string) string {
	parts := strings.Split(key, ":")
	if len(parts) != 5 {
		return ""
	}
	for i := range parts {
		parts[i], _ = url.PathUnescape(parts[i])
	}
	c := s.workspace.connection(parts[0])
	if c == nil {
		return ""
	}
	names := []string{c.Name, parts[1], parts[2], parts[3]}
	return strings.Join(slices.DeleteFunc(names, func(name string) bool { return name == "" }), " / ")
}

func (s *sidebar) setFilter(n *treeNode, filter objectFilter) {
	s.workspace.keepLayout(func(l *layout) {
		filters := maps.Clone(l.NameFilters)
		if filters == nil {
			filters = map[string]objectFilter{}
		}
		if delete(filters, n.filterKey()); len(filter.Include)+len(filter.Exclude) > 0 {
			filters[n.filterKey()] = filter
		}
		l.NameFilters = filters
	})
	s.contents.refresh(n)
	s.stale = true
}

// aliasKey is what the other name of a database or schema is stored under, the web client's key, or "".
func (n *treeNode) aliasKey() string {
	if n.kind != databaseNode && n.kind != schemaNode {
		return ""
	}
	var schema any
	if n.kind == schemaNode {
		schema = n.at.Schema
	}
	key, _ := json.Marshal([]any{n.at.ConnectionID, "", n.at.Database, schema})
	return string(key)
}

// alias is the name the user gave a database or schema in the tree, or "".
func (s *sidebar) alias(n *treeNode) string {
	aliases := s.workspace.panes.layout.Aliases
	if len(aliases) == 0 {
		return ""
	}
	return aliases[n.aliasKey()]
}

func (s *sidebar) editAlias(n *treeNode) {
	form := &s.workspace.admin.name
	*form = nameForm{open: true, title: "Set sidebar alias", subject: n.label, hint: "Set sidebar alias", action: "Save", width: 448, value: s.alias(n), optional: true}
	form.about = "Saved locally for sidebar display and search. Leave blank and save to remove the alias."
	form.submit = func(value string) {
		form.open = false
		s.workspace.keepLayout(func(l *layout) {
			aliases := maps.Clone(l.Aliases)
			if aliases == nil {
				aliases = map[string]string{}
			}
			if aliases[n.aliasKey()] = value; value == "" {
				delete(aliases, n.aliasKey())
			}
			l.Aliases = aliases
		})
		s.stale = true
	}
}

// filters reports whether the menu of a node can filter what it lists.
func (s *sidebar) filters(n *treeNode) bool {
	return n.filterKey() != "" && (n.kind == groupNode || s.offers(n, "filter"))
}
