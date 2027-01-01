package main

import (
	"cmp"
	"slices"
	"strings"
)

// kvNode is a row of the tree of keys: a key, what the names of several have in common, or
// both.
type kvNode struct {
	path     string // the key, or the part that its keys begin with
	label    string
	key      *keySummary // nil when there is no such key, or nobody knows yet
	children []*kvNode
	branch   bool
	loaded   bool   // the children are all that were asked for
	more     string // where the rest of the children begins
	loading  bool

	keys, marked int // at this node and below, and those of them that are marked; see tally
}

func (n *kvNode) identity() string {
	if n.key != nil {
		return n.key.identity()
	}
	return n.path
}

// keyPathOf is a path of ZooKeeper without what is written for nothing.
func keyPathOf(text string) string {
	return "/" + strings.Join(strings.FieldsFunc(strings.TrimSpace(text), func(r rune) bool { return r == '/' }), "/")
}

func parentPath(path string) string { return keyPathOf(path[:strings.LastIndex(path, "/")+1]) }

// kvTree groups the keys of etcd by the parts of their names between slashes.
func kvTree(keys []keySummary) []*kvNode {
	var roots []*kvNode
	groups := map[string]*kvNode{}
	for i := range keys {
		key := &keys[i]
		parts := strings.FieldsFunc(key.Key, func(r rune) bool { return r == '/' })
		at, path := &roots, ""
		if strings.HasPrefix(key.Key, "/") {
			path = "/"
		}
		for depth, part := range parts {
			label := part
			if depth == 0 {
				label = path + part
				path = label
			} else {
				path += "/" + part
			}
			last := depth == len(parts)-1
			node := groups[path]
			if node == nil || last && node.key != nil { // a/b and a/b/ are two keys
				node = &kvNode{path: path, label: label}
				if groups[path] == nil {
					groups[path] = node
				}
				*at = append(*at, node)
			}
			if last {
				node.key = key
				break
			}
			node.branch, node.loaded = true, true
			at = &node.children
		}
		if len(parts) == 0 {
			roots = append(roots, &kvNode{path: key.Key, label: cmp.Or(key.Key, "/"), key: key})
		}
	}
	sortKeys(roots)
	return roots
}

func sortKeys(nodes []*kvNode) {
	slices.SortStableFunc(nodes, func(a, b *kvNode) int {
		if a.branch != b.branch {
			if a.branch {
				return -1
			}
			return 1
		}
		return cmp.Or(cmp.Compare(strings.ToLower(a.label), strings.ToLower(b.label)), cmp.Compare(a.label, b.label))
	})
	for _, node := range nodes {
		sortKeys(node.children)
	}
}

// znodes are the children of a node of ZooKeeper, whose own children are read when it opens.
func znodes(listing keyListing) []*kvNode {
	nodes := make([]*kvNode, len(listing.Keys))
	for i := range listing.Keys {
		key := &listing.Keys[i]
		nodes[i] = &kvNode{path: key.Key, label: key.Key[strings.LastIndex(key.Key, "/")+1:], key: key}
		nodes[i].branch = key.ChildrenNum != nil && *key.ChildrenNum > 0
	}
	slices.SortStableFunc(nodes, func(a, b *kvNode) int { return cmp.Compare(a.label, b.label) })
	return nodes
}

// folderNodes are the keys and the folders of a level of Consul. Whether a folder is a key
// too is only known once it was read.
func folderNodes(listing keyListing) []*kvNode {
	nodes := make([]*kvNode, len(listing.Keys))
	for i := range listing.Keys {
		key := &listing.Keys[i]
		name := strings.TrimRight(key.Key, "/")
		node := &kvNode{path: key.Key, label: cmp.Or(name[strings.LastIndex(name, "/")+1:], key.Key)}
		if node.branch = strings.HasSuffix(key.Key, "/"); !node.branch {
			node.key = key
		}
		nodes[i] = node
	}
	sortKeys(nodes)
	return nodes
}

// kvRow is a row on screen. Without a node it loads more of what is in parent, or at the top.
type kvRow struct {
	node, parent *kvNode
	depth        int
}

func kvRows(nodes []*kvNode, open map[string]bool, depth int) []kvRow {
	var rows []kvRow
	for _, node := range nodes {
		rows = append(rows, kvRow{node: node, depth: depth})
		if node.branch && open[node.path] {
			rows = append(rows, kvRows(node.children, open, depth+1)...)
			if node.more != "" {
				rows = append(rows, kvRow{parent: node, depth: depth + 1})
			}
		}
	}
	return rows
}

func findKey(nodes []*kvNode, match func(n *kvNode) bool) *kvNode {
	for _, node := range nodes {
		if match(node) {
			return node
		}
		if found := findKey(node.children, match); found != nil {
			return found
		}
	}
	return nil
}
