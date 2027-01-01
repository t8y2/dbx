package main

import "slices"

// placeFields are a connection, a database and a schema to choose, each from what there is
// in the one before it.
type placeFields struct {
	at, shown target // what is chosen, and what the lists were read for
	databases []string
	schemas   []string // none where a database has none
	loads     int      // tells the reply of the last load from one it replaced
	loading   bool
	failure   string
}

// follow reads the lists again after another choice, and drops what was chosen below it.
func (p *placeFields) follow(w *workspace, then func()) {
	if p.at == p.shown {
		return
	}
	switch {
	case p.at.ConnectionID != p.shown.ConnectionID:
		p.at.Database, p.at.Schema = "", ""
	case p.at.Database != p.shown.Database:
		p.at.Schema = ""
	}
	p.load(w, then)
}

// load reads the lists, and chooses the database where there is one or the connection
// names it. Then it calls then.
func (p *placeFields) load(w *workspace, then func()) {
	p.loads++
	p.loading, p.failure, p.shown = true, "", p.at
	load, at := p.loads, p.at
	if at.ConnectionID == "" {
		p.loading, p.databases, p.schemas = false, nil, nil
		then()
		return
	}
	usual := ""
	if c := w.connection(at.ConnectionID); c != nil {
		usual = c.Database
	}
	w.background.run(func() func() {
		var schemas []string
		databases, err := w.core.databases(target{ConnectionID: at.ConnectionID})
		switch {
		case err != nil || at.Database != "":
		case len(databases) == 1:
			at.Database = databases[0]
		case slices.Contains(databases, usual):
			at.Database = usual
		}
		if err == nil && at.Database != "" {
			var profile treeProfile
			place := target{ConnectionID: at.ConnectionID, Database: at.Database}
			if err = w.core.call("tree.profile", place, &profile); err == nil && profile.Schemas {
				schemas, err = w.core.schemas(place)
			}
		}
		return func() {
			if p.loads != load {
				return
			}
			p.loading, p.databases, p.schemas = false, databases, schemas
			if !slices.Contains(schemas, at.Schema) {
				at.Schema = ""
			}
			p.at, p.shown = at, at
			if err != nil {
				p.failure = err.Error()
			}
			then()
		}
	})
}
