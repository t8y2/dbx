package main

// What a connection to etcd has beside its keys, for who has the role root. It is what
// its node is of.
const (
	etcdUsersNote     objectKind = "etcd users"
	etcdDashboardNote objectKind = "etcd dashboard"
)

// fetchKeys lists what a server of keys has: the keys, and for an administrator of etcd its
// users and how it is doing.
func (t *sidebarTree) fetchKeys(at target, label string, etcd bool) ([]*treeNode, error) {
	nodes := []*treeNode{{kind: keysNode, label: label, at: at}}
	if err := t.call("connections.connect", connectionRef{at.ConnectionID}, new(any)); err != nil || !etcd {
		return nodes, err
	}
	var access keysAccess
	if err := t.call("etcd.access", map[string]any{"connectionId": at.ConnectionID}, &access); err == nil && access.Admin {
		nodes = append(nodes, &treeNode{kind: keysNode, label: "Access control", of: etcdUsersNote, at: at}, &treeNode{kind: keysNode, label: "Dashboard", of: etcdDashboardNote, at: at})
	}
	return nodes, nil
}

func (w *workspace) openKeysNode(n *treeNode) {
	switch n.of {
	case etcdUsersNote:
		w.openEtcdUsers(n.at.ConnectionID)
	case etcdDashboardNote:
		w.openEtcdDashboard(n.at.ConnectionID)
	default:
		w.openKeys(n.at.ConnectionID)
	}
}
