package main

import (
	"slices"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// pickedObjects are the tables and other objects in the tree that are chosen for an action
// on several.
type pickedObjects struct {
	nodes  map[*treeNode]bool
	anchor *treeNode // where a range starts
}

func (p *pickedObjects) clear() { *p = pickedObjects{} }

// pickObject chooses objects with the keys that select several, and reports whether the
// click was for that.
func (s *sidebar) pickObject(keys gfx.Modifiers, n *treeNode) bool {
	p := &s.objects
	if n.kind != objectNode || keys&(ui.Primary|gfx.ModifierShift) == 0 {
		return false
	}
	if len(p.nodes) == 0 {
		p.nodes = map[*treeNode]bool{}
		if s.selected != nil && s.selected.kind == objectNode {
			p.anchor = s.selected
			p.nodes[p.anchor] = true
		}
	}
	if keys&gfx.ModifierShift == 0 {
		if p.nodes[n] {
			delete(p.nodes, n)
		} else {
			p.nodes[n] = true
		}
		p.anchor = n
		return true
	}
	from, to := s.rowOf(p.anchor), s.rowOf(n)
	if from < 0 {
		from = to
	}
	clear(p.nodes)
	for _, row := range s.rows[min(from, to) : max(from, to)+1] {
		if row.node.kind == objectNode {
			p.nodes[row.node] = true
		}
	}
	return true
}

// several are the objects an action on n is for, in the order of the tree: all that are
// chosen in its database when it is one of them, and else n alone.
func (s *sidebar) several(n *treeNode, fits func(*treeNode) bool) []*treeNode {
	if !s.objects.nodes[n] {
		return []*treeNode{n}
	}
	var nodes []*treeNode
	for _, row := range s.rows {
		if other := row.node; s.objects.nodes[other] && other.at.within(target{ConnectionID: n.at.ConnectionID, Database: n.at.Database}) && fits(other) {
			nodes = append(nodes, other)
		}
	}
	if len(nodes) == 0 {
		return []*treeNode{n}
	}
	return nodes
}

// sameKind is several for an action that is for nothing but what is chosen: with something
// else among it, n stands alone.
func (s *sidebar) sameKind(n *treeNode, fits func(*treeNode) bool) []*treeNode {
	nodes := s.several(n, func(*treeNode) bool { return true })
	if slices.ContainsFunc(nodes, func(other *treeNode) bool { return !fits(other) }) {
		return []*treeNode{n}
	}
	return nodes
}

func isTable(n *treeNode) bool { return n.kind == objectNode && n.of == tableKind }

func hasRows(n *treeNode) bool { return n.kind == objectNode && n.of.opensData() }
