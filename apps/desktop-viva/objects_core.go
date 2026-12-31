package main

// browserObject is an object of a schema as the object browser lists it. A size or a
// number of rows that the server does not tell is nil.
type browserObject struct {
	treeObject
	ParentSchema string `json:"parentSchema"`
	CreatedAt    string `json:"createdAt"`
	UpdatedAt    string `json:"updatedAt"`
	rows, bytes  *int64
}

type objectStatistics struct {
	Name      string `json:"name"`
	Schema    string `json:"schema"`
	Rows      *int64 `json:"estimated_rows"`
	Bytes     *int64 `json:"total_bytes"`
	CreatedAt string `json:"created_at"`
	UpdatedAt string `json:"updated_at"`
}

// browserDatabase is a database of a server as the database browser lists it.
type browserDatabase struct {
	Name      string `json:"name"`
	Bytes     *int64 `json:"size_bytes"`
	CreatedAt string `json:"created_at"`
	UpdatedAt string `json:"updated_at"`
	Comment   string `json:"comment"`
	Charset   string `json:"default_charset"`
	Collation string `json:"default_collation"`
}

// batchStatement is the statement for one object of a batch, by its place there.
type batchStatement struct {
	Index int    `json:"index"`
	SQL   string `json:"sql"`
}

func (core *coreSession) browserObjects(at target) ([]browserObject, error) {
	var objects []browserObject
	err := core.call("objects.list", at, &objects)
	return objects, err
}

func (core *coreSession) browserStatistics(at target) ([]objectStatistics, error) {
	var statistics []objectStatistics
	err := core.call("objects.statistics", at, &statistics)
	return statistics, err
}

// browserDatabases lists the databases of a connection. details adds what the server
// has to measure for it.
func (core *coreSession) browserDatabases(connectionID string, details bool) ([]browserDatabase, error) {
	var databases []browserDatabase
	err := core.call("objects.databases", struct {
		target
		Details bool `json:"details"`
	}{target{ConnectionID: connectionID}, details}, &databases)
	return databases, err
}

// alterBatch returns the statements for several objects in the order they can run in.
func (core *coreSession) alterBatch(requests []alterRequest) ([]batchStatement, error) {
	var statements []batchStatement
	err := core.call("objects.alter", map[string]any{"objects": requests}, &statements)
	return statements, err
}

// name is what the object is called with its schema.
func (r objectRequest) name() string {
	if r.Schema == "" {
		return r.Name
	}
	return r.Schema + "." + r.Name
}
