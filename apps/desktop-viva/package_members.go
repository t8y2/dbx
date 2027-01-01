package main

import "regexp"

type packageMember struct {
	Name      string     `json:"name"`
	Kind      objectKind `json:"kind"` // procedureKind or functionKind
	Signature string     `json:"signature"`
}

// packageMemberNodes are the procedures and functions of a package of Oracle.
func packageMemberNodes(parent *treeNode, members []packageMember) []*treeNode {
	nodes := make([]*treeNode, len(members))
	for i, member := range members {
		label := member.Name
		if member.Signature != "" {
			label += "(" + member.Signature + ")"
		}
		object := treeObject{Name: member.Name, Kind: member.Kind, Schema: parent.object.Schema, ParentName: parent.object.Name, Signature: member.Signature}
		nodes[i] = &treeNode{kind: memberNode, of: member.Kind, label: label, at: parent.at, object: object}
	}
	return nodes
}

// openPackageMember shows the body of a package at a procedure or function of it.
func (w *workspace) openPackageMember(n *treeNode) {
	body := objectRequest{target: n.at, Name: n.object.ParentName, Kind: packageBodyKind}
	w.openSourceThen(body, n.object.ParentName, func(tab *queryTab) {
		at := declarationAt(tab.editor.text(), n.object.Name)
		tab.editor.selectBytes(at, at)
		tab.editor.view.Code.Reveal(at)
	})
}

// declarationAt is where a source declares the procedure or function of a name, or its
// start when it does not.
func declarationAt(source, name string) int {
	// What ends a name is spelled out, as \b knows only the letters of ASCII.
	declaration := regexp.MustCompile(`(?i)\b(?:procedure|function)\s+"?` + regexp.QuoteMeta(name) + `(?:[\s"(;]|$)`)
	if found := declaration.FindStringIndex(source); found != nil {
		return found[0]
	}
	return 0
}
