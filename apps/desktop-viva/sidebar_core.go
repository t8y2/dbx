package main

// treeCaller is coreSession.call. The tree takes it as a function so that a test can
// answer for the core.
type treeCaller func(method string, params, result any) error

// treeProfile is what the tree of a connection is made of; see TreeProfile in tree.rs.
type treeProfile struct {
	RootSchemas bool         `json:"rootSchemas"`
	Schemas     bool         `json:"schemas"`
	Groups      []objectKind `json:"groups"`
	Extensions  bool         `json:"extensions"`
	TableGroups []objectKind `json:"tableGroups"`
	Cascades    bool         `json:"cascades"`
	Diagrams    bool         `json:"diagrams"`
	// Upkeep is what can be done to its tables that changes no rows.
	Upkeep []tableUpkeep `json:"upkeep"`
	// Place is the database of the collections of vectors right below the connection.
	Place string `json:"place"`
}

// objectKind is the core's name of a kind of object, and of a detail of a table.
type objectKind string

const (
	tableKind            objectKind = "TABLE"
	viewKind             objectKind = "VIEW"
	materializedViewKind objectKind = "MATERIALIZED_VIEW"
	procedureKind        objectKind = "PROCEDURE"
	functionKind         objectKind = "FUNCTION"
	triggerKind          objectKind = "TRIGGER"
	eventKind            objectKind = "EVENT"
	sequenceKind         objectKind = "SEQUENCE"
	objectIndexKind      objectKind = "INDEX"
	synonymKind          objectKind = "SYNONYM"
	packageKind          objectKind = "PACKAGE"
	packageBodyKind      objectKind = "PACKAGE_BODY"
	typeObjectKind       objectKind = "TYPE"

	columnDetail       objectKind = "COLUMN"
	foreignKeyDetail   objectKind = "FOREIGN_KEY"
	constraintDetail   objectKind = "CONSTRAINT"
	partitionDetail    objectKind = "PARTITION"
	subpartitionDetail objectKind = "SUBPARTITION"
)

// opensData reports whether a click on an object of the kind shows its rows.
func (kind objectKind) opensData() bool {
	return kind == tableKind || kind == viewKind || kind == materializedViewKind || kind == collectionKind
}

// hasSource reports whether the core returns the statement that creates the object.
func (kind objectKind) hasSource() bool {
	return kind.opensData() || kind == procedureKind || kind == functionKind || kind == sequenceKind || kind == triggerKind || kind == eventKind ||
		kind == synonymKind || kind == packageKind || kind == packageBodyKind
}

type treeDatabase struct {
	Name    string `json:"name"`
	Default bool   `json:"default"`
	Pinned  bool   `json:"pinned"` // shown before the others
}

type treeSchema struct {
	Name    string `json:"name"`
	Comment string `json:"comment"`
}

type treeObject struct {
	Name       string     `json:"name"`
	Kind       objectKind `json:"kind"`
	Schema     string     `json:"schema"`
	Comment    string     `json:"comment"`
	Signature  string     `json:"signature"`
	TableType  string     `json:"tableType"`
	TypeKind   string     `json:"typeKind"`
	HasMembers bool       `json:"hasMembers"`
	ParentName string     `json:"parentName"`
	Invalid    bool       `json:"invalid"`
	Aliases    []string   `json:"aliases"` // of an index of Elasticsearch
}

type objectPage struct {
	Objects []treeObject `json:"objects"`
	Next    *int         `json:"nextOffset"`
}

type treeColumn struct {
	tableColumn
	Nullable bool `json:"is_nullable"`
}

type treeIndex struct {
	tableIndex
	Name       string   `json:"name"`
	Directions []string `json:"key_directions"`
}

type treeForeignKey struct {
	Name      string `json:"name"`
	Column    string `json:"column"`
	RefTable  string `json:"ref_table"`
	RefColumn string `json:"ref_column"`
}

type treeConstraint struct {
	Name  string `json:"name"`
	Type  string `json:"constraint_type"`
	Valid *bool  `json:"valid"`
}

// treePartition is a partition that is no table of its own, or a part of one.
type treePartition struct {
	Name  string  `json:"name"`
	Type  string  `json:"partition_type"`
	Value string  `json:"value"`
	Rows  *uint64 `json:"estimated_rows"`
}

type treeTrigger struct {
	Name    string `json:"name"`
	Event   string `json:"event"`
	Timing  string `json:"timing"`
	Enabled *bool  `json:"enabled"` // nil when the server does not tell
}

type treeType struct {
	Kind    string `json:"kind"`
	Members []struct {
		Name      string `json:"name"`
		DataType  string `json:"dataType"`
		EnumValue string `json:"enumValue"`
	} `json:"members"`
	// Oracle is what Oracle and those like it say of a type instead of members.
	Oracle *struct {
		Attributes []struct {
			Name         string `json:"name"`
			TypeOwner    string `json:"typeOwner"`
			TypeName     string `json:"typeName"`
			TypeModifier string `json:"typeModifier"`
			Length       *int   `json:"length"`
			Precision    *int   `json:"precision"`
			Scale        *int   `json:"scale"`
		} `json:"attributes"`
	} `json:"oracleMetadata"`
}

// objectRequest names an object of a schema for the methods that take one.
type objectRequest struct {
	target
	Name      string     `json:"name"`
	Kind      objectKind `json:"kind,omitempty"`
	TableType string     `json:"tableType,omitempty"`
	Signature string     `json:"signature,omitempty"`
	Table     string     `json:"table,omitempty"` // that a trigger is of
}

type alterAction string

const (
	dropAction     alterAction = "drop"
	truncateAction alterAction = "truncate"
	emptyAction    alterAction = "empty"
)

type alterRequest struct {
	objectRequest
	Action  alterAction `json:"action"`
	Cascade bool        `json:"cascade"`
}
