package main

import (
	"encoding/base64"
	"fmt"
	"slices"
	"strings"
	"time"
)

// redisKey is a key that was listed.
type redisKey struct {
	Display string // the name, with escapes where it is not text
	Raw     string // the bytes of the name in Base64
	Type    string // or "" when it is not known yet
	TTL     int64  // seconds left at seen, noExpiry or unknownTTL
	seen    time.Time
}

const (
	noExpiry   = -1
	unknownTTL = -2
)

func (k *redisKey) incomplete() bool { return k.Type == "" || k.TTL == unknownTTL }

// left is how many seconds a key has, counted down since it was read.
func (k *redisKey) left(now time.Time) int64 {
	if k.TTL <= 0 {
		return k.TTL
	}
	return max(k.TTL-int64(now.Sub(k.seen)/time.Second), 0)
}

// name is the name as the server has it.
func (k *redisKey) name() string {
	if !strings.Contains(k.Display, `\`) {
		return k.Display
	}
	data, _ := base64.StdEncoding.DecodeString(k.Raw) // the core wrote it
	return string(data)
}

// keyNode is a key, or a folder of keys whose names start in the same way.
type keyNode struct {
	key      *redisKey // nil for a folder
	id       string    // of a folder: its path
	label    string
	path     []string
	parent   *keyNode
	children []*keyNode
	count    int // of the keys in it
	chosen   int // how many of them are
	unsorted bool
}

// keyTree is the keys by the parts of their names. An empty separator makes a plain list
// in the order the keys came.
type keyTree struct {
	separator string
	root      keyNode
	folders   map[string]*keyNode
	leaves    map[string]*keyNode // by the raw name
	groups    *keyGroups          // what the folders at the top are, when the user made some
}

func newKeyTree(separator string) *keyTree {
	return &keyTree{separator: separator, folders: map[string]*keyNode{}, leaves: map[string]*keyNode{}}
}

// group puts the keys into groups instead of the folders at the top.
func (t *keyTree) group(groups *keyGroups) {
	t.groups = groups
	for i, name := range append(slices.Clone(groups.names), unmatchedGroup) {
		id := "\x00unmatched"
		if i < len(groups.rules) {
			id = "\x00" + groups.rules[i].id
		}
		folder := &keyNode{id: id, label: name, parent: &t.root}
		t.folders[id] = folder
		t.root.children = append(t.root.children, folder)
	}
}

func (t *keyTree) with(keys []*redisKey) *keyTree {
	for _, key := range keys {
		t.add(key)
	}
	return t
}

func (t *keyTree) add(key *redisKey) {
	if t.leaves[key.Raw] != nil {
		return
	}
	path := []string{key.Display}
	if t.separator != "" {
		path = strings.Split(key.Display, t.separator)
	}
	at := &t.root
	at.count++
	within := ""
	if t.groups != nil {
		at = at.children[t.groups.of(key.name())]
		at.count++
		within = at.id + "\x00"
	}
	for i := range len(path) - 1 {
		id := within + strings.Join(path[:i+1], t.separator) + t.separator
		folder := t.folders[id]
		if folder == nil {
			folder = &keyNode{id: id, label: path[i], path: path[:i+1], parent: at}
			t.folders[id] = folder
			at.children, at.unsorted = append(at.children, folder), true
		}
		folder.count++
		at = folder
	}
	leaf := &keyNode{key: key, label: path[len(path)-1], path: path, parent: at, count: 1}
	at.children, at.unsorted = append(at.children, leaf), t.separator != ""
	t.leaves[key.Raw] = leaf
}

// choose marks a key as chosen in the folders it is in.
func (t *keyTree) choose(raw string, on bool) {
	leaf := t.leaves[raw]
	if leaf == nil || on == (leaf.chosen == 1) {
		return
	}
	change := 1
	if !on {
		change = -1
	}
	for n := leaf; n != nil; n = n.parent {
		n.chosen += change
	}
}

// sort puts the keys of a folder in order. In a group they stay as they came, before the
// folders.
func (t *keyTree) sort(n *keyNode) {
	if !n.unsorted {
		return
	}
	n.unsorted = false
	slices.SortStableFunc(n.children, func(a, b *keyNode) int {
		if (a.key == nil) != (b.key == nil) {
			if (a.key == nil) == (t.groups == nil) {
				return -1
			}
			return 1
		}
		if t.groups != nil {
			return 0
		}
		return compareLocale(a.label, b.label)
	})
}

// each calls visit for every key in the node.
func (n *keyNode) each(visit func(key *redisKey)) {
	if n.key != nil {
		visit(n.key)
		return
	}
	for _, child := range n.children {
		child.each(visit)
	}
}

// keyRow is a line of the list.
type keyRow struct {
	node  *keyNode
	depth int
	label string
}

// rows are the lines of the tree. compact puts folders that have only one thing in them on
// one line with it.
func (t *keyTree) rows(expanded map[string]bool, compact bool) []keyRow {
	var rows []keyRow
	var list func(n *keyNode, depth int)
	list = func(n *keyNode, depth int) {
		t.sort(n)
		for _, child := range n.children {
			if t.groups != nil && child.count == 0 && child == t.root.children[len(t.groups.rules)] {
				continue
			}
			row := keyRow{child, depth, child.label}
			for compact && t.groups == nil && row.node.key == nil && len(row.node.children) == 1 {
				row.node = row.node.children[0]
				row.label += t.separator + row.node.label
			}
			rows = append(rows, row)
			if row.node.key == nil && expanded[row.node.id] {
				list(row.node, depth+1)
			}
		}
	}
	list(&t.root, 0)
	return rows
}

// ttlText is how long a key has, in its two largest units.
func ttlText(seconds int64) string {
	var parts []string
	for _, unit := range []struct {
		name    string
		seconds int64
	}{{"d", 86400}, {"h", 3600}, {"m", 60}, {"s", 1}} {
		if n := seconds / unit.seconds; n > 0 && len(parts) < 2 {
			parts = append(parts, fmt.Sprintf("%d%s", n, unit.name))
		}
		seconds %= unit.seconds
	}
	return strings.Join(parts, " ")
}

// matchesType reports whether a key is of a type the user filters by. Modules give their
// types names of their own.
func matchesType(kind, filter string) bool {
	kind = strings.ToLower(kind)
	switch filter {
	case "":
		return true
	case "json":
		return kind == "json" || kind == "rejson-rl"
	case "timeseries":
		return kind == "timeseries" || kind == "tsdb-type" || kind == "tdis-type"
	}
	return kind == filter
}
