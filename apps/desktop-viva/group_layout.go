package main

import (
	"encoding/json"
	"slices"
)

// connectionLayout is how the connections are arranged in groups, as the web client
// stores it. Its operations are those of sidebarLayout.ts.
type connectionLayout struct {
	Groups []connectionGroup `json:"groups"`
	Order  []layoutEntry     `json:"order"`
}

type connectionGroup struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Collapsed bool   `json:"collapsed"`
	Color     string `json:"color,omitempty"`
}

// layoutEntry is the place of a connection or a group, by its ID.
type layoutEntry struct {
	Type     string
	ID       string
	Children []layoutEntry // of a group
}

const (
	groupEntry      = "group"
	connectionEntry = "connection"
)

func (e layoutEntry) MarshalJSON() ([]byte, error) {
	if e.Type != groupEntry {
		return json.Marshal(map[string]string{"type": e.Type, "id": e.ID})
	}
	return json.Marshal(map[string]any{"type": e.Type, "id": e.ID, "children": append([]layoutEntry{}, e.Children...)})
}

func (e *layoutEntry) UnmarshalJSON(data []byte) error {
	var stored struct {
		Type          string        `json:"type"`
		ID            string        `json:"id"`
		Children      []layoutEntry `json:"children"`
		ConnectionIDs []string      `json:"connectionIds"` // from before groups could be nested
	}
	if err := json.Unmarshal(data, &stored); err != nil {
		return err
	}
	*e = layoutEntry{stored.Type, stored.ID, stored.Children}
	if stored.Children == nil {
		for _, id := range stored.ConnectionIDs {
			e.Children = append(e.Children, layoutEntry{Type: connectionEntry, ID: id})
		}
	}
	return nil
}

// layoutPlace is a side of an entry, or the end of a group.
type layoutPlace uint8

const (
	placeBefore layoutPlace = iota
	placeInside
	placeAfter
)

func (l *connectionLayout) group(id string) *connectionGroup {
	i := slices.IndexFunc(l.Groups, func(g connectionGroup) bool { return g.ID == id })
	if i < 0 {
		return nil
	}
	return &l.Groups[i]
}

// find is the list an entry is in, its index there and the group that has the list,
// which is empty at the top.
func (l *connectionLayout) find(id string) (list *[]layoutEntry, index int, group string) {
	var visit func(entries *[]layoutEntry, in string) bool
	visit = func(entries *[]layoutEntry, in string) bool {
		for i := range *entries {
			entry := &(*entries)[i]
			if entry.ID == id {
				list, index, group = entries, i, in
				return true
			}
			if visit(&entry.Children, entry.ID) {
				return true
			}
		}
		return false
	}
	visit(&l.Order, "")
	return list, index, group
}

func (l *connectionLayout) entry(id string) *layoutEntry {
	if list, i, _ := l.find(id); list != nil {
		return &(*list)[i]
	}
	return nil
}

// reconcile drops what is in the layout and does not exist or is there twice, and adds
// the connections it lacks at the end.
func (l *connectionLayout) reconcile(connections []string) {
	seen := map[string]bool{}
	var keep func(entries []layoutEntry) []layoutEntry
	keep = func(entries []layoutEntry) []layoutEntry {
		var kept []layoutEntry
		for _, entry := range entries {
			exists := entry.Type == connectionEntry && slices.Contains(connections, entry.ID) || entry.Type == groupEntry && l.group(entry.ID) != nil
			if !exists || seen[entry.ID] {
				continue
			}
			seen[entry.ID] = true
			entry.Children = keep(entry.Children)
			kept = append(kept, entry)
		}
		return kept
	}
	l.Order = keep(l.Order)
	l.Groups = slices.DeleteFunc(append([]connectionGroup{}, l.Groups...), func(g connectionGroup) bool { return !seen[g.ID] })
	for _, id := range connections {
		if !seen[id] {
			l.Order = append(l.Order, layoutEntry{Type: connectionEntry, ID: id})
		}
	}
}

func (l *connectionLayout) remove(id string) (layoutEntry, bool) {
	list, i, _ := l.find(id)
	if list == nil {
		return layoutEntry{}, false
	}
	entry := (*list)[i]
	*list = slices.Delete(*list, i, i+1)
	return entry, true
}

// create adds a group at the end of another, or of the top, and returns its ID.
func (l *connectionLayout) create(name, parent string) string {
	id := randomID()
	list := &l.Order
	if entry := l.entry(parent); entry != nil {
		list = &entry.Children
		l.group(parent).Collapsed = false
	}
	*list = append(*list, layoutEntry{Type: groupEntry, ID: id})
	l.Groups = append(l.Groups, connectionGroup{ID: id, Name: name})
	return id
}

// put moves a connection to the end of a group, or of the top.
func (l *connectionLayout) put(id, group string) {
	l.remove(id)
	entry := layoutEntry{Type: connectionEntry, ID: id}
	if into := l.entry(group); into != nil {
		into.Children = append(into.Children, entry)
		l.group(group).Collapsed = false
		return
	}
	l.Order = append(l.Order, entry)
}

// accepts reports whether an entry can go to a place at another: a group not into
// itself.
func (l *connectionLayout) accepts(id, target string, place layoutPlace) bool {
	if id == target || place == placeInside && l.group(target) == nil {
		return false
	}
	moved := l.entry(id)
	if moved == nil {
		return false
	}
	within := connectionLayout{Order: moved.Children}
	return within.entry(target) == nil
}

func (l *connectionLayout) move(id, target string, place layoutPlace) {
	if !l.accepts(id, target, place) {
		return
	}
	entry, _ := l.remove(id)
	list, i, _ := l.find(target)
	if place == placeInside {
		into := &(*list)[i].Children
		*into = append(*into, entry)
		return
	}
	if place == placeAfter {
		i++
	}
	*list = slices.Insert(*list, i, entry)
}

// dissolve deletes a group and the groups in it. Their connections take its place.
func (l *connectionLayout) dissolve(id string) {
	list, i, _ := l.find(id)
	if list == nil {
		return
	}
	var connections []layoutEntry
	for _, connection := range l.connections(id) {
		connections = append(connections, layoutEntry{Type: connectionEntry, ID: connection})
	}
	gone := append(l.within(id), id)
	*list = slices.Replace(*list, i, i+1, connections...)
	l.Groups = slices.DeleteFunc(l.Groups, func(g connectionGroup) bool { return slices.Contains(gone, g.ID) })
}

// all are the connections in the order of the sidebar.
func (l *connectionLayout) all() []string {
	top := connectionLayout{Order: []layoutEntry{{Type: groupEntry, ID: "top", Children: l.Order}}}
	return top.connections("top")
}

// connections are those in a group and the groups in it.
func (l *connectionLayout) connections(group string) []string {
	return l.entries(group, connectionEntry)
}

// within are the groups in a group, at any depth.
func (l *connectionLayout) within(group string) []string { return l.entries(group, groupEntry) }

func (l *connectionLayout) entries(group, kind string) []string {
	var ids []string
	var visit func(entries []layoutEntry)
	visit = func(entries []layoutEntry) {
		for _, entry := range entries {
			if entry.Type == kind {
				ids = append(ids, entry.ID)
			}
			visit(entry.Children)
		}
	}
	if entry := l.entry(group); entry != nil {
		visit(entry.Children)
	}
	return ids
}

// collapse folds a group and those in it, or unfolds them all.
func (l *connectionLayout) collapse(group string, collapsed bool) {
	for _, id := range append(l.within(group), group) {
		l.group(id).Collapsed = collapsed
	}
}

// reveal unfolds the groups an entry is in.
func (l *connectionLayout) reveal(id string) {
	for {
		_, _, group := l.find(id)
		if group == "" {
			return
		}
		l.group(group).Collapsed = false
		id = group
	}
}

// groupPath is a group with the names of those it is in.
type groupPath struct {
	id    string
	names []string
}

// paths are all groups in the order the sidebar shows them.
func (l *connectionLayout) paths() []groupPath {
	var paths []groupPath
	var visit func(entries []layoutEntry, names []string)
	visit = func(entries []layoutEntry, names []string) {
		for _, entry := range entries {
			if group := l.group(entry.ID); group != nil {
				path := append(slices.Clone(names), group.Name)
				paths = append(paths, groupPath{entry.ID, path})
				visit(entry.Children, path)
			}
		}
	}
	visit(l.Order, nil)
	return paths
}

// merge puts the connections of an imported layout where they are in it. A group is one
// with its name in the same place, and is created when there is none.
func (l *connectionLayout) merge(from connectionLayout) {
	var drop func(entries []layoutEntry)
	drop = func(entries []layoutEntry) {
		for _, entry := range entries {
			if entry.Type == connectionEntry {
				l.remove(entry.ID)
			}
			drop(entry.Children)
		}
	}
	drop(from.Order)
	var place func(entries []layoutEntry, parent string)
	place = func(entries []layoutEntry, parent string) {
		for _, entry := range entries {
			// The list is found again each time, as adding to it can move it.
			list := &l.Order
			if parent != "" {
				list = &l.entry(parent).Children
			}
			if entry.Type == connectionEntry {
				*list = append(*list, layoutEntry{Type: connectionEntry, ID: entry.ID})
				continue
			}
			group := from.group(entry.ID)
			if group == nil {
				continue
			}
			i := slices.IndexFunc(*list, func(e layoutEntry) bool {
				return e.Type == groupEntry && l.group(e.ID) != nil && l.group(e.ID).Name == group.Name
			})
			var id string
			if i >= 0 {
				id = (*list)[i].ID
			} else {
				created := *group
				created.ID = randomID()
				id = created.ID
				l.Groups = append(l.Groups, created)
				*list = append(*list, layoutEntry{Type: groupEntry, ID: id})
			}
			place(entry.Children, id)
		}
	}
	place(from.Order, "")
}
