package main

// keyServer is what the page of keys needs to know about a kind of server: what it can do,
// how its keys are read, and its words. What a method sends is up to kv.rs.
type keyServer struct {
	words kvWords

	levels  bool // the keys are nodes, which are read level by level; else they are a list, sorted into folders here
	marks   bool // keys can be marked, searched and written to files together
	roles   bool // it tells what its user may write; see keysAccess
	watches bool
	leases  bool // keys can be bound to one
	expiry  bool // a key can have a time to live, if the agent can do it
	history bool
	renames bool
	guards  bool // a change says which revision it is of
	binary  bool // values that are not text can be changed here

	modes        words                         // how a key can be created, or none
	facts        func(f *keyFacts) [][2]string // what it has about a key, for the table below the value; may be nil
	file, ending string                        // of one key that is exported
}

var etcdServer = keyServer{
	words: kvWords{
		search: "Search Key path, e.g. /app/ or service", add: "New Key", edit: "Edit Key", remove: "Delete etcd key", loading: "Loading keys...",
		empty: "No keys found", choose: "Select a key to view its value", missing: "Key not found", name: "Key", example: "/path/to/key",
		saved: "Key saved", removed: "Key deleted",
	},
	marks: true, roles: true, watches: true, leases: true, expiry: true, history: true, renames: true, guards: true, binary: true,
	file: "dbx-etcd-bundle", ending: ".dbx-etcd.json",
}

// etcd2Server is etcd by its old API.
var etcd2Server = func() keyServer {
	server := etcdServer
	server.leases, server.history = false, false
	return server
}()

var zooKeeperServer = keyServer{
	words: kvWords{
		search: "Path prefix, e.g. /app/", add: "New Znode", edit: "Edit Znode", remove: "Delete ZooKeeper znode", loading: "Loading znodes...",
		empty: "No znodes found", choose: "Select a znode to view its value", missing: "Znode not found", name: "Key", example: "/path/to/znode",
		saved: "Znode saved", removed: "Znode deleted",
	},
	levels: true, modes: createModes, facts: (*keyFacts).znode,
	file: "dbx-kv-bundle", ending: ".dbx-kv.json",
}

func (p *keysPage) server() *keyServer {
	switch kind := p.kindOfServer(); {
	case kind.isZooKeeper():
		return &zooKeeperServer
	case p.isV2():
		return &etcd2Server
	}
	return &etcdServer
}

// kvWords are the texts that the servers have in other words.
type kvWords struct {
	search, add, edit, remove, loading, empty, choose, missing, name, example, saved, removed string
}

func (p *keysPage) words() kvWords { return p.server().words }
