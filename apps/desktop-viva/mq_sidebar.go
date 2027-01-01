package main

import "slices"

// fetchMq reads what a connection to a message queue has in the tree: the tenants of
// Pulsar, or one entry for a system that has none. Either opens the page of the connection.
func (t *sidebarTree) fetchMq(at target) ([]*treeNode, error) {
	look := mqLook{System: pulsarQueue}
	for i := range t.known {
		if t.known[i].ID == at.ConnectionID {
			look = t.known[i].mqLook()
		}
	}
	if look.System != pulsarQueue {
		err := t.call("mq.open", connectionRef{at.ConnectionID}, new(any))
		return []*treeNode{{kind: mqNode, label: "Topics", at: at}}, err
	}
	var tenants []struct {
		Name string `json:"name"`
	}
	err := t.call("mq.tenants", target{ConnectionID: at.ConnectionID}, &tenants)
	var nodes []*treeNode
	for _, tenant := range tenants {
		at.Database = tenant.Name
		nodes = append(nodes, &treeNode{kind: mqNode, label: tenant.Name, at: at})
	}
	slices.SortFunc(nodes, func(a, b *treeNode) int { return compareLocale(a.label, b.label) })
	return nodes, err
}

// openMqNode shows the page of a connection on the tenant of a node.
func (w *workspace) openMqNode(n *treeNode) {
	w.openMq(target{ConnectionID: n.at.ConnectionID}, n.at.Database)
}

// isQueue reports whether a connection is to a message queue, which has no databases.
func (w *workspace) isQueue(at target) bool {
	kind := w.databaseType(at)
	return kind == "mq" || kind == "mqtt"
}

// queryable reports whether something can be asked of a connection in an editor.
func (w *workspace) queryable(at target) bool {
	connection := w.connection(at.ConnectionID)
	return connection == nil || connection.takesQueries()
}

// isMqtt reports whether a node is a connection to an MQTT broker, which has nothing in the
// tree: a click opens its page.
func (n *treeNode) isMqtt(w *workspace) bool {
	return n.kind == connectionNode && w.databaseType(n.at) == "mqtt"
}
