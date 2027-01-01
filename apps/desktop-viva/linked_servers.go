package main

import (
	"net/url"
	"strings"
)

// linkedPlace is how far a node is down in the servers that a SQL Server reaches: none of
// them yet, in one, or in a database of one.
type linkedPlace struct {
	Server  string `json:"server"`
	Catalog string `json:"catalog"`
}

// linkedEntry is a linked server, a database of one or a schema of that. Place is what the
// core takes as the schema of the tables in it.
type linkedEntry struct {
	Name    string `json:"name"`
	Comment string `json:"comment"`
	Place   string `json:"place"`
}

const linkedPrefix = "__dbx_sqlserver_linked__:"

// isLinked reports whether the place is on a server that is linked to that of the
// connection, where only data and columns can be read.
func (at target) isLinked() bool { return strings.HasPrefix(at.Schema, linkedPrefix) }

// shownSchema is the schema as it is written: with its server and database where it is on
// a linked one.
func (at target) shownSchema() string {
	place, linked := strings.CutPrefix(at.Schema, linkedPrefix)
	if !linked {
		return at.Schema
	}
	parts := strings.Split(place, "|")
	for i, part := range parts {
		if name, err := url.PathUnescape(part); err == nil {
			parts[i] = name
		}
	}
	return strings.Join(parts, ".")
}

// fetchLinked reads what is in the linked servers, or in one of their databases or schemas.
func (t *sidebarTree) fetchLinked(n *treeNode) ([]*treeNode, error) {
	if n.at.isLinked() {
		return groupNodes(n.at, []objectKind{tableKind, viewKind}), nil
	}
	var entries []linkedEntry
	err := t.call("tree.linked", struct {
		target
		linkedPlace
	}{n.at, n.linked}, &entries)
	nodes := make([]*treeNode, len(entries))
	for i, entry := range entries {
		node := &treeNode{kind: linkedNode, label: entry.Name, comment: entry.Comment, at: n.at, linked: n.linked}
		switch {
		case entry.Place != "":
			node.at.Schema = entry.Place
		case n.linked.Server == "":
			node.linked.Server = entry.Name
		default:
			node.linked.Catalog = entry.Name
		}
		nodes[i] = node
	}
	return nodes, err
}
