package main

import (
	"cmp"
	"fmt"
	"slices"
	"strings"
)

type nodeKind uint8

const (
	connectionNode nodeKind = iota
	databaseNode
	schemaNode
	groupNode       // the objects of one kind
	objectNode      // a table, a routine, a type
	partitionsNode  // the partitions of a table
	detailGroupNode // the columns of a table, its indexes and so on
	detailNode
	memberNode // of a type or a package
	extensionsNode
	extensionNode
	eventTriggersNode
	eventTriggerNode
	moreNode    // loads the next page of a group
	queriesNode // the saved queries of a database
	queryNode
	usersNode           // the users of a server
	connectionGroupNode // connections the user put together
	redisNode           // a database of Redis
	keysNode            // the keys of Consul, etcd or ZooKeeper
	overviewNode        // how a cluster of Consul is
	gridFSNode          // the buckets of a database of MongoDB
	namespaceNode       // of Nacos
	nacosAccessNode     // the users and roles of Nacos
	mqNode              // a tenant of a message queue, or all of its topics
	databaseGroupNode   // databases the user put together
	systemNode          // the page of a Meilisearch server
	linkedNode          // the linked servers of a SQL Server, or one, or a database or schema of one
	indexFilterNode     // the field that narrows the indices of an Elasticsearch server
	linksNode           // the database links of an Oracle connection
	linkNode
)

// treeNode is one entry of the tree. The branches that hold what the server lists are
// empty until they are first opened.
type treeNode struct {
	id       int // names its row while the rows around it change
	kind     nodeKind
	of       objectKind // what a group holds, or an object or a detail is
	label    string
	comment  string
	at       target
	object   treeObject // of an object, and of the table details are for
	parent   *treeNode
	children []*treeNode

	expanded bool
	loaded   bool
	ended    bool // a connection that was lost since, whose rows are still shown
	loading  bool
	failure  string // why the last load failed
	loads    int    // tells the reply of the last load from one it replaced
	counted  bool   // the user has seen the children, so their number shows

	note     string    // the type of a member, the kind of a type
	index    indexKind // of a column
	nullable bool      // of a column
	standard bool      // the database the connection opens by default
	offset   int       // where the page starts that a moreNode loads
	savedID  string    // of a queryNode
	group    string    // the ID of a connectionGroupNode or a databaseGroupNode
	keys     *uint64   // how many a redisNode has
	about    string    // the description of a namespaceNode
	vectors  bool      // a databaseNode of Milvus
	linked   linkedPlace
	enabled  *bool         // of a trigger, when the server tells
	whole    bool          // a group of which all pages are being loaded
	filter   *objectFilter // what a group lists, in the copy that is loaded
}

// branch reports whether the node can hold others. One that turned out to be empty
// cannot be opened.
func (n *treeNode) branch() bool {
	if n.loaded && len(n.children) == 0 {
		return false
	}
	switch n.kind {
	case detailNode, memberNode, extensionNode, eventTriggerNode, moreNode, queryNode, usersNode, gridFSNode, mqNode, overviewNode, systemNode, namespaceNode, nacosAccessNode, indexFilterNode, linkNode:
		return false
	case objectNode:
		return n.of.opensData() && !n.object.isSearchIndex() && !n.object.holdsVectors() && !n.object.isItems() || (n.of == typeObjectKind || n.of == packageKind) && n.object.HasMembers
	}
	return true
}

func (n *treeNode) connection() *treeNode {
	for n.parent != nil {
		n = n.parent
	}
	return n
}

// identity is what a node keeps when its parent is loaded again.
type identity struct {
	kind            nodeKind
	of              objectKind
	name, signature string
	savedID         string
}

func (n *treeNode) identity() identity {
	name := n.label
	if n.kind == redisNode || n.kind == namespaceNode {
		name = n.at.Database
	}
	if n.kind == objectNode {
		name = n.object.Name
	}
	return identity{n.kind, n.of, name, n.object.Signature, n.savedID}
}

// adopt gives the node the children a load returned. A child that was there before
// stays the same node, so it keeps its row, its state and what is in it.
func (n *treeNode) adopt(children []*treeNode) {
	before := map[identity]*treeNode{}
	for _, child := range n.children {
		before[child.identity()] = child
	}
	for i, child := range children {
		if old := before[child.identity()]; old != nil {
			old.label, old.comment, old.note, old.object = child.label, child.comment, child.note, child.object
			old.index, old.nullable, old.standard, old.keys, old.enabled = child.index, child.nullable, child.standard, child.keys, child.enabled
			old.about = child.about
			old.adoptPartitions(child)
			children[i] = old
		}
		children[i].parent = n
	}
	n.children = children
}

// partitions is the group of a table's partitions, or nil. It comes with the table and
// not with what is loaded into it.
func (n *treeNode) partitions() *treeNode {
	if len(n.children) > 0 && n.children[0].kind == partitionsNode {
		return n.children[0]
	}
	return nil
}

// adoptPartitions gives a table the partitions of the same table as loaded again.
func (n *treeNode) adoptPartitions(from *treeNode) {
	before, now := n.partitions(), from.partitions()
	switch {
	case before != nil && now != nil:
		before.adopt(now.children)
	case before != nil:
		n.children = n.children[1:]
	case now != nil:
		now.parent = n
		n.children = append([]*treeNode{now}, n.children...)
	}
}

// close folds the node and all that is in it.
func (n *treeNode) close() {
	n.expanded = false
	for _, child := range n.children {
		child.close()
	}
}

// shown is the label as it is written: the tree keeps the English one, as the language can
// change while it is open.
func (n *treeNode) shown() string {
	switch n.kind {
	case groupNode, detailGroupNode, partitionsNode, usersNode, systemNode, extensionsNode, eventTriggersNode, queriesNode, moreNode, nacosAccessNode, linksNode:
		return tr(n.label)
	case linkedNode:
		if n.linked.Server == "" {
			return tr(n.label)
		}
	case keysNode:
		if n.of != "" {
			return tr(n.label)
		}
	}
	return n.label
}

func (n *treeNode) request() objectRequest {
	return objectRequest{target: n.at, Name: n.object.Name, Kind: n.object.Kind, TableType: n.object.TableType, Signature: n.object.Signature}
}

var groupLabels = map[objectKind]string{
	tableKind: "Tables", viewKind: "Views", materializedViewKind: "Materialized Views", procedureKind: "Procedures",
	functionKind: "Functions", triggerKind: "Triggers", eventKind: "Events", sequenceKind: "Sequences",
	objectIndexKind: "Indexes", synonymKind: "Synonyms", packageKind: "Packages", packageBodyKind: "Package bodies",
	typeObjectKind: "Types", columnDetail: "Columns", foreignKeyDetail: "Foreign Keys", constraintDetail: "Constraints",
	collectionKind: "Collections", partitionDetail: "Partitions", subpartitionDetail: "Subpartitions",
}

func databaseNodes(at target, databases []treeDatabase) []*treeNode {
	nodes := make([]*treeNode, 0, len(databases))
	for _, pinned := range []bool{true, false} {
		for _, database := range databases {
			if database.Pinned == pinned {
				at.Database = database.Name
				nodes = append(nodes, &treeNode{kind: databaseNode, label: database.Name, at: at, standard: database.Default})
			}
		}
	}
	return nodes
}

// schemaNodes are the schemas of a database, or of a connection that has none.
func schemaNodes(at target, schemas []treeSchema, inRoot bool) []*treeNode {
	nodes := make([]*treeNode, len(schemas))
	for i, schema := range schemas {
		at.Schema = schema.Name
		if inRoot {
			at.Database = schema.Name
		}
		nodes[i] = &treeNode{kind: schemaNode, label: schema.Name, comment: schema.Comment, at: at}
	}
	return nodes
}

func groupNodes(at target, kinds []objectKind) []*treeNode {
	nodes := make([]*treeNode, len(kinds))
	for i, kind := range kinds {
		nodes[i] = &treeNode{kind: groupNode, of: kind, label: groupLabels[kind], at: at}
	}
	return nodes
}

// objectNodes are the objects of a group. A partition goes below its table when the
// table is among them.
func objectNodes(at target, objects []treeObject) []*treeNode {
	tables := map[string]*treeNode{}
	var nodes []*treeNode
	for _, object := range objects {
		label := object.Name
		if object.Signature != "" && (object.Kind == functionKind || object.Kind == procedureKind) {
			label += "(" + object.Signature + ")"
		} else if object.ParentName != "" && object.Kind != tableKind {
			label += " (" + object.ParentName + ")"
		}
		node := &treeNode{kind: objectNode, of: object.Kind, label: label, comment: object.Comment, at: at, object: object}
		if object.Kind == typeObjectKind {
			node.note = typeKindLabel(object.TypeKind)
		}
		if object.Kind == tableKind {
			tables[object.Name] = node
		}
		nodes = append(nodes, node)
	}
	return slices.DeleteFunc(nodes, func(node *treeNode) bool {
		table := tables[node.object.ParentName]
		if node.of != tableKind || table == nil || table == node {
			return false
		}
		if table.partitions() == nil {
			group := &treeNode{kind: partitionsNode, label: "Partitions", at: at, object: table.object, parent: table}
			group.loaded, group.counted = true, true
			table.children = []*treeNode{group}
		}
		partitions := table.partitions()
		node.parent = partitions
		partitions.children = append(partitions.children, node)
		return true
	})
}

func typeKindLabel(kind string) string {
	if kind == "" {
		return ""
	}
	return strings.ToUpper(kind[:1]) + kind[1:]
}

// detailGroups are the groups below a table. Views have only columns.
func detailGroups(table *treeNode, kinds []objectKind) []*treeNode {
	var nodes []*treeNode
	if partitions := table.partitions(); partitions != nil {
		nodes = append(nodes, partitions)
	}
	if table.at.isLinked() {
		kinds = []objectKind{columnDetail}
	}
	for _, kind := range kinds {
		if kind == columnDetail || table.of == tableKind || table.of == collectionKind && !table.object.isMongoView() {
			nodes = append(nodes, &treeNode{kind: detailGroupNode, of: kind, label: groupLabels[kind], at: table.at, object: table.object})
		}
	}
	return nodes
}

func (n *treeNode) details(count int, describe func(i int, detail *treeNode)) []*treeNode {
	nodes := make([]*treeNode, count)
	for i := range nodes {
		nodes[i] = &treeNode{kind: detailNode, of: n.of, at: n.at, object: n.object}
		describe(i, nodes[i])
	}
	return nodes
}

func columnNodes(group *treeNode, columns []treeColumn, databaseType string) []*treeNode {
	return group.details(len(columns), func(i int, node *treeNode) {
		column := &columns[i]
		typeName := column.DataType
		if showsShortTypes(databaseType) {
			typeName = postgresTypeName(typeName)
		}
		node.label = column.Name + " (" + typeName + ")"
		node.comment, node.nullable = column.Comment, column.Nullable
		if column.PrimaryKey {
			node.index = primaryIndex
		}
	})
}

// showsShortTypes reports whether columns show int4 for what the catalog calls
// integer.
func showsShortTypes(databaseType string) bool {
	switch databaseType {
	case "postgres", "opengauss", "kingbase", "highgo", "uxdb", "vastbase", "gbase8c":
		return true
	}
	return false
}

// markIndexed colours the columns that are in an index.
func markIndexed(columns []*treeNode, indexes []treeIndex) {
	for _, index := range indexes {
		kind := plainIndex
		if index.Primary {
			kind = primaryIndex
		} else if index.Unique {
			kind = uniqueIndex
		}
		for _, name := range index.Columns {
			for _, column := range columns {
				if strings.EqualFold(column.columnName(), strings.TrimSpace(name)) {
					column.index = max(column.index, kind)
				}
			}
		}
	}
}

func (n *treeNode) columnName() string {
	name, _, _ := strings.Cut(n.label, " (")
	return name
}

func indexNodes(group *treeNode, indexes []treeIndex) []*treeNode {
	return group.details(len(indexes), func(i int, node *treeNode) {
		columns := slices.Clone(indexes[i].Columns)
		for at := range columns {
			if at < len(indexes[i].Directions) && strings.EqualFold(indexes[i].Directions[at], "DESC") {
				columns[at] += " DESC"
			}
		}
		node.label = indexes[i].Name + " (" + strings.Join(columns, ", ") + ")"
	})
}

func foreignKeyNodes(group *treeNode, keys []treeForeignKey) []*treeNode {
	return group.details(len(keys), func(i int, node *treeNode) {
		node.label = keys[i].Column + " → " + keys[i].RefTable + "." + keys[i].RefColumn
	})
}

func constraintNodes(group *treeNode, constraints []treeConstraint) []*treeNode {
	return group.details(len(constraints), func(i int, node *treeNode) {
		node.label = constraints[i].Name + " (" + constraints[i].Type + ")"
		if valid := constraints[i].Valid; valid != nil && !*valid {
			node.label += " · INVALID"
		}
	})
}

func partitionNodes(group *treeNode, partitions []treePartition) []*treeNode {
	return group.details(len(partitions), func(i int, node *treeNode) {
		one := partitions[i]
		about := one.Type
		if about != "" && one.Value != "" {
			about += ": "
		}
		if about += one.Value; about != "" {
			about = " (" + about + ")"
		}
		if node.label = one.Name + about; one.Rows != nil {
			node.note = "~" + trf("%d rows", *one.Rows)
		}
	})
}

func triggerNodes(group *treeNode, triggers []treeTrigger) []*treeNode {
	return group.details(len(triggers), func(i int, node *treeNode) {
		node.label = triggers[i].Name + " (" + triggers[i].Timing + " " + triggers[i].Event + ")"
		node.enabled = triggers[i].Enabled
	})
}

// memberNodes are the fields of a composite type or the values of an enum.
func memberNodes(parent *treeNode, details treeType) []*treeNode {
	var nodes []*treeNode
	if details.Oracle != nil {
		for _, attribute := range details.Oracle.Attributes {
			parts := []string{attribute.TypeOwner, attribute.TypeName, attribute.TypeModifier}
			note := cmp.Or(strings.Join(slices.DeleteFunc(parts, func(part string) bool { return part == "" }), "."), "—")
			switch {
			case attribute.Precision != nil && attribute.Scale != nil:
				note = fmt.Sprintf("%s(%d, %d)", note, *attribute.Precision, *attribute.Scale)
			case attribute.Precision != nil:
				note = fmt.Sprintf("%s(%d)", note, *attribute.Precision)
			case attribute.Length != nil:
				note = fmt.Sprintf("%s(%d)", note, *attribute.Length)
			}
			nodes = append(nodes, &treeNode{kind: memberNode, label: attribute.Name, note: note, at: parent.at, object: parent.object})
		}
		return nodes
	}
	for _, member := range details.Members {
		node := &treeNode{kind: memberNode, label: member.Name, note: member.DataType, at: parent.at, object: parent.object}
		if details.Kind == "enum" {
			node.note = ""
			if member.EnumValue != "" {
				node.label = member.EnumValue
			}
		}
		nodes = append(nodes, node)
	}
	return nodes
}

// namedNodes are entries that only have a name and a comment.
func namedNodes(kind nodeKind, at target, entries []treeSchema) []*treeNode {
	nodes := make([]*treeNode, len(entries))
	for i, entry := range entries {
		nodes[i] = &treeNode{kind: kind, label: entry.Name, comment: entry.Comment, at: at}
	}
	return nodes
}
