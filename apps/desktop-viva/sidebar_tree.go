package main

import (
	"errors"
	"slices"
	"sync"
)

// sidebarTree is what the sidebar knows of the connections, and how it asks for more.
type sidebarTree struct {
	call  treeCaller
	run   func(work func() func()) // background.run
	roots []*treeNode
	// profiles are those of the connections opened so far, by their ID.
	profiles map[string]treeProfile
	asked    map[string]bool   // the connections whose profile was asked for without opening them
	types    map[string]string // the database type of each connection
	nextID   int
	// loads counts the loads under way, to tell when a search has seen everything.
	loads int
	// settled is called when a load has changed the tree.
	settled func()
	// reached is called when a connection was opened or closed.
	reached func()
	// failed is told why what the user opened is not shown, or is nil.
	failed func(n *treeNode, err error)
	known  []connection // those the roots were made for
	looks  sync.Map     // the same by their ID, as connection
	// below has the rows in a node as the user arranged them, or is nil.
	below func(n *treeNode) []*treeNode
	// filter is the filter for the names a group lists, or nil.
	filter func(group *treeNode) *objectFilter
}

func newSidebarTree(call treeCaller, run func(func() func()), settled, reached func()) *sidebarTree {
	return &sidebarTree{call: call, run: run, settled: settled, reached: reached, profiles: map[string]treeProfile{}, types: map[string]string{}}
}

// follow takes up the connections as they are now and reports whether that changed
// anything. What was read of a connection that goes elsewhere is forgotten.
func (t *sidebarTree) follow(connections []connection) bool {
	if slices.Equal(connections, t.known) {
		return false
	}
	roots := make([]*treeNode, len(connections))
	for i, connection := range connections {
		id := connection.ID
		j := slices.IndexFunc(t.roots, func(root *treeNode) bool { return root.at.ConnectionID == id })
		if j < 0 {
			roots[i] = &treeNode{kind: connectionNode, at: target{ConnectionID: id}}
		} else {
			roots[i] = t.roots[j]
			before := t.known[j]
			before.connectionLook, before.Name = connection.connectionLook, connection.Name
			if before != connection {
				roots[i].reset()
				delete(t.profiles, id)
			}
		}
		roots[i].label = connection.Name
		t.types[id] = connection.DatabaseType
		t.looks.Store(id, connection)
	}
	t.roots, t.known = roots, slices.Clone(connections)
	t.number(t.roots)
	return true
}

// accept takes up a change of a connection after which what was read of it is still so.
func (t *sidebarTree) accept(changed connection) {
	for i := range t.known {
		if t.known[i].ID == changed.ID {
			t.known[i] = changed
			t.looks.Store(changed.ID, changed)
		}
	}
}

func (t *sidebarTree) number(nodes []*treeNode) {
	for _, node := range nodes {
		if node.id == 0 {
			t.nextID++
			node.id = t.nextID
		}
		t.number(node.children)
	}
}

// load asks for the children of a node and calls then, if it is not nil, once they are
// there. A load that is replaced or whose connection was closed changes nothing.
func (t *sidebarTree) load(n *treeNode, then func()) {
	n.loads++
	load := n.loads
	n.loading, n.failure = true, ""
	t.loads++
	at := *n // what the work reads, as the node is only for the UI thread
	if t.filter != nil {
		at.filter = t.filter(n)
	}
	profile, known := t.profiles[n.at.ConnectionID]
	databaseType := t.types[n.at.ConnectionID]
	t.run(func() func() {
		var err error
		if !known {
			err = t.call("tree.profile", at.at, &profile)
		}
		var children []*treeNode
		if err == nil {
			children, err = t.fetch(&at, profile, databaseType)
		}
		return func() {
			t.loads--
			if n.loads == load {
				n.loading = false
				if err != nil {
					n.expanded = false
					if !isCancelled(err) {
						n.failure = err.Error()
						if t.failed != nil {
							t.failed(n, err)
						}
					}
				} else {
					t.profiles[n.at.ConnectionID] = profile
					n.adopt(t.showNacos(n, children))
					t.labelRedis(n)
					n.loaded = true
					t.number(n.children)
					if then != nil {
						then()
					}
					if n.of == columnDetail && databaseType != "mongodb" && slices.Contains(profile.TableGroups, objectIndexKind) {
						t.markColumns(n)
					}
				}
			}
			if n.kind == connectionNode {
				t.reached()
			}
			t.settled()
		}
	})
}

// tableGroups are the groups below a table of a connection. A tab from the last run can ask
// for them before the connection is opened in the tree.
func (t *sidebarTree) tableGroups(connection string) []objectKind {
	profile, known := t.profiles[connection]
	if known || t.asked[connection] {
		return profile.TableGroups
	}
	if t.asked == nil {
		t.asked = map[string]bool{}
	}
	t.asked[connection] = true
	t.run(func() func() {
		var profile treeProfile
		err := t.call("tree.profile", target{ConnectionID: connection}, &profile)
		return func() {
			if err == nil {
				t.profiles[connection] = profile
			}
		}
	})
	return nil
}

// fetch reads what is in a node. It runs off the UI thread, on a copy of the node.
func (t *sidebarTree) fetch(n *treeNode, profile treeProfile, databaseType string) ([]*treeNode, error) {
	switch n.kind {
	case connectionNode:
		if databaseType == "consul" {
			return []*treeNode{{kind: keysNode, label: "Consul", at: n.at}, {kind: overviewNode, label: "Cluster overview", at: n.at}}, t.call("connections.connect", connectionRef{n.at.ConnectionID}, new(any))
		}
		if databaseType == "etcd" || databaseType == "zookeeper" {
			label := "Keys"
			if databaseType == "zookeeper" {
				label = "/"
			}
			return t.fetchKeys(n.at, label, databaseType == "etcd")
		}
		if databaseType == "redis" {
			var databases []redisDatabase
			err := t.call("redis.databases", n.at, &databases)
			return redisNodes(n.at, databases), err
		}
		if databaseType == "nacos" {
			return t.fetchNacos(n.at)
		}
		if speaksElastic(databaseType) {
			indices := *n
			indices.at.Database = elasticPlace
			return t.fetchObjects(&indices, 0)
		}
		if profile.Place != "" {
			collections := *n
			collections.at.Database = profile.Place
			nodes, err := t.fetchObjects(&collections, 0)
			if databaseType == meiliStore && err == nil {
				nodes = append(nodes, &treeNode{kind: systemNode, label: "System management", at: n.at})
			}
			return nodes, err
		}
		if databaseType == pluginDatabase { // what it has is on the pages of the plugin
			return nil, t.call("connections.connect", connectionRef{n.at.ConnectionID}, new(any))
		}
		if databaseType == "mq" {
			return t.fetchMq(n.at)
		}
		if databaseType == "mqtt" { // its page has everything, as in the web client
			return nil, t.call("mqtt.open", connectionRef{n.at.ConnectionID}, new(any))
		}
		if profile.RootSchemas {
			var schemas []treeSchema
			err := t.call("tree.schemas", n.at, &schemas)
			nodes := schemaNodes(n.at, schemas, true)
			if hasLinks(databaseType) && !t.look(n).HidesLinks {
				nodes = append(nodes, &treeNode{kind: linksNode, label: "Database Links", at: n.at})
			}
			if hasUserEntry(databaseType) && !t.look(n).HidesUsers {
				nodes = append(nodes, &treeNode{kind: usersNode, label: "Users & Privileges", at: n.at})
			}
			return nodes, err
		}
		var databases []treeDatabase
		err := t.call("tree.databases", n.at, &databases)
		if databaseType == "duckdb" && err == nil {
			return t.fetchDuckDB(n.at, databases)
		}
		nodes := databaseNodes(n.at, databases)
		for _, node := range nodes {
			node.vectors = databaseType == "milvus"
		}
		if databaseType == "sqlserver" {
			linked := &treeNode{kind: linkedNode, label: "Linked Servers", at: target{ConnectionID: n.at.ConnectionID, Database: "master"}}
			for _, database := range databases { // queries on a linked server go through it
				if database.Default {
					linked.at.Database = database.Name
				}
			}
			nodes = append(nodes, linked)
		}
		if look := t.look(n); hasUserEntry(effectiveType(databaseType, look.DriverProfile)) && !look.HidesUsers {
			nodes = append(nodes, &treeNode{kind: usersNode, label: "Users & Privileges", at: n.at})
		}
		return nodes, err
	case databaseNode:
		if databaseType == "milvus" {
			return t.fetchObjects(n, 0)
		}
		if databaseType == "mongodb" {
			nodes, err := t.fetchObjects(n, 0)
			return slices.Insert(nodes, 0, &treeNode{kind: gridFSNode, label: "GridFS", at: n.at}), err
		}
		var nodes []*treeNode
		if profile.Schemas {
			var schemas []treeSchema
			if err := t.call("tree.schemas", n.at, &schemas); err != nil {
				return nil, err
			}
			nodes = schemaNodes(n.at, schemas, false)
		} else {
			nodes = groupNodes(n.at, profile.Groups)
		}
		if profile.Extensions {
			nodes = append(nodes, &treeNode{kind: extensionsNode, label: "Extensions", at: n.at},
				&treeNode{kind: eventTriggersNode, label: "Event Triggers", at: n.at})
		}
		return append(nodes, &treeNode{kind: queriesNode, label: "Queries", at: n.at}), nil
	case linkedNode:
		return t.fetchLinked(n)
	case queriesNode:
		return t.fetchQueries(n)
	case linksNode:
		return t.fetchLinks(n)
	case schemaNode:
		return groupNodes(n.at, profile.Groups), nil
	case groupNode:
		nodes, err := t.fetchObjects(n, 0)
		for n.of == tableKind && t.look(n).LoadsAll && err == nil && len(nodes) > 0 && nodes[len(nodes)-1].kind == moreNode {
			last := len(nodes) - 1
			var more []*treeNode
			more, err = t.fetchObjects(n, nodes[last].offset)
			nodes = append(nodes[:last], more...)
		}
		return nodes, err
	case objectNode:
		if n.of == packageKind {
			var members []packageMember
			err := t.call("tree.members", n.request(), &members)
			return packageMemberNodes(n, members), err
		}
		if n.of == typeObjectKind {
			var details treeType
			err := t.call("tree.type", n.request(), &details)
			return memberNodes(n, details), err
		}
		return detailGroups(n, profile.TableGroups), nil
	case partitionsNode: // they came with their table
		return n.children, nil
	case detailGroupNode:
		return t.fetchDetails(n, databaseType)
	case extensionsNode, eventTriggersNode:
		method, kind := "tree.extensions", extensionNode
		if n.kind == eventTriggersNode {
			method, kind = "tree.eventTriggers", eventTriggerNode
		}
		var entries []treeSchema
		err := t.call(method, n.at, &entries)
		return namedNodes(kind, n.at, entries), err
	}
	return nil, errors.New("nothing to load")
}

// fetchDuckDB lists the schemas of the file of a DuckDB connection, which its driver calls
// main, and then the attached files, as buildDuckDbConnectionTreeNodes of the web client.
func (t *sidebarTree) fetchDuckDB(at target, databases []treeDatabase) ([]*treeNode, error) {
	isMain := func(database treeDatabase) bool { return database.Name == "main" }
	var schemas []treeSchema
	var err error
	if slices.ContainsFunc(databases, isMain) { // it is not among the visible ones otherwise
		of := at
		of.Database = "main"
		err = t.call("tree.schemas", of, &schemas)
		at.Database = "main"
	}
	nodes := schemaNodes(at, schemas, false)
	return append(nodes, databaseNodes(at, slices.DeleteFunc(databases, isMain))...), err
}

// look is what the tree shows of the connection a node is in. It is asked in the background.
func (t *sidebarTree) look(n *treeNode) connection {
	if look, ok := t.looks.Load(n.at.ConnectionID); ok {
		return look.(connection)
	}
	return connection{}
}

func (t *sidebarTree) fetchObjects(group *treeNode, offset int) ([]*treeNode, error) {
	var page objectPage
	err := t.call("tree.objects", struct {
		target
		Kinds  []objectKind  `json:"kinds"`
		Offset int           `json:"offset"`
		Filter *objectFilter `json:"filter,omitempty"`
	}{group.at, []objectKind{group.of}, offset, group.filter}, &page)
	nodes := objectNodes(group.at, page.Objects)
	if page.Next != nil {
		nodes = append(nodes, &treeNode{kind: moreNode, label: "Load more...", at: group.at, offset: *page.Next})
	}
	return nodes, err
}

func (t *sidebarTree) fetchDetails(group *treeNode, databaseType string) ([]*treeNode, error) {
	table := group.request()
	switch group.of {
	case columnDetail:
		var columns []treeColumn
		err := t.call("tree.columns", table, &columns)
		return columnNodes(group, columns, databaseType), err
	case objectIndexKind:
		var indexes []treeIndex
		err := t.call("tree.indexes", table, &indexes)
		return indexNodes(group, indexes), err
	case foreignKeyDetail:
		var keys []treeForeignKey
		err := t.call("tree.foreignKeys", table, &keys)
		return foreignKeyNodes(group, keys), err
	case constraintDetail:
		var constraints []treeConstraint
		err := t.call("tree.constraints", table, &constraints)
		return constraintNodes(group, constraints), err
	case partitionDetail, subpartitionDetail:
		method := "tree.partitions"
		if group.of == subpartitionDetail {
			method = "tree.subpartitions"
		}
		var partitions []treePartition
		err := t.call(method, table, &partitions)
		return partitionNodes(group, partitions), err
	default:
		var triggers []treeTrigger
		err := t.call("tree.triggers", table, &triggers)
		return triggerNodes(group, triggers), err
	}
}

// markColumns colours the columns that are indexed. They show before this is known,
// and stay as they are when the server does not tell.
func (t *sidebarTree) markColumns(group *treeNode) {
	load, table := group.loads, group.request()
	t.run(func() func() {
		var indexes []treeIndex
		err := t.call("tree.indexes", table, &indexes)
		return func() {
			if err == nil && group.loads == load {
				markIndexed(group.children, indexes)
			}
		}
	})
}

// loadMore adds the next page to the group a moreNode ends.
func (t *sidebarTree) loadMore(more *treeNode) {
	if more.loading {
		return
	}
	group := more.parent
	load, at := group.loads, *group
	offset := more.offset
	if t.filter != nil {
		at.filter = t.filter(group)
	}
	more.loading, more.failure = true, ""
	t.loads++
	t.run(func() func() {
		nodes, err := t.fetchObjects(&at, offset)
		return func() {
			t.loads--
			more.loading = false
			if err != nil {
				more.failure = err.Error()
			} else if group.loads == load && slices.Contains(group.children, more) {
				rest := slices.DeleteFunc(group.children, func(node *treeNode) bool { return node == more })
				for _, node := range nodes {
					node.parent = group
				}
				group.children = append(rest, nodes...)
				// The server has an order of its own, in which a later page can begin before the
				// end of this one.
				slices.SortStableFunc(group.children, func(a, b *treeNode) int {
					if more := a.kind == moreNode; more != (b.kind == moreNode) {
						return map[bool]int{true: 1, false: -1}[more]
					}
					return compareNatural(a.object.Name, b.object.Name)
				})
				t.number(group.children)
				if group.whole {
					t.loadRest(group)
				}
			}
			t.settled()
		}
	})
}

// loadAll opens a group with all pages of it.
func (t *sidebarTree) loadAll(group *treeNode) {
	t.open(group, func() { t.loadRest(group) })
}

func (t *sidebarTree) loadRest(group *treeNode) {
	i := slices.IndexFunc(group.children, func(child *treeNode) bool { return child.kind == moreNode })
	if group.whole = i >= 0; group.whole {
		t.loadMore(group.children[i])
	}
}

// toggle opens or closes a branch, and loads it the first time.
func (t *sidebarTree) toggle(n *treeNode) {
	switch {
	case n.loading:
		// A second press takes the first one back. What was asked for still comes.
		n.expanded = !n.expanded
	case n.expanded:
		n.close()
	case n.loaded:
		n.expanded, n.counted = true, true
	default:
		t.open(n, nil)
	}
}

// open shows what is in a branch, loading it when it is not there, and calls then.
func (t *sidebarTree) open(n *treeNode, then func()) {
	n.expanded, n.counted = true, true
	if n.loaded {
		if then != nil {
			then()
		}
		return
	}
	t.load(n, then)
}

// refresh loads a node again, and the open branches in it, each when the one around it
// is there. What was read before in closed branches is forgotten.
func (t *sidebarTree) refresh(n *treeNode) {
	if n.kind == connectionNode && !n.loaded {
		return
	}
	if !n.loaded && !n.expanded {
		return
	}
	t.load(n, func() {
		for _, child := range n.children {
			switch {
			case child.expanded:
				t.refresh(child)
			case child.kind != partitionsNode && child.loaded:
				child.forget()
			}
		}
	})
}

// forget drops what was loaded into a closed node, so that opening it asks again.
func (n *treeNode) forget() {
	n.loads++
	n.loading, n.loaded, n.counted = false, false, false
	partitions := n.partitions()
	n.children = nil
	if partitions != nil {
		n.children = []*treeNode{partitions}
	}
}

// reset makes a connection as it was before it was opened.
func (n *treeNode) reset() {
	n.close()
	n.forget()
	n.failure = ""
}

// disconnect closes a connection and forgets what was in it.
func (t *sidebarTree) disconnect(root *treeNode) {
	root.reset()
	at := root.at
	t.run(func() func() {
		var nothing any
		err := t.call("tree.disconnect", at, &nothing)
		return func() {
			if err != nil {
				root.failure = err.Error()
			}
			t.reached()
		}
	})
}

// find is the child of a node that is of a kind and has a name.
func (n *treeNode) find(kind nodeKind, name string) *treeNode {
	for _, child := range n.children {
		if child.kind == kind && child.identity().name == name {
			return child
		}
	}
	return nil
}
