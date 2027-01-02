package main

// tableDDL reads how a table or a view was made, and hands it on as the web client shows it at
// first: formatted by its code, which also leaves out the name of the database, unless the
// settings keep the original.
func (w *workspace) tableDDL(object objectRequest, then func(sql string, err error)) {
	settings := w.editorSettings()
	w.background.run(func() func() {
		var source, sql string
		err := w.core.call("table.ddl", object, &source)
		if err == nil {
			table := writtenTable{target: object.target, Name: object.Name, Kind: object.Kind}
			err = w.core.call("tables.write", map[string]any{
				"connectionId": object.ConnectionID, "action": "viewDdl", "tables": []writtenTable{table},
				"settings": settings, "ddl": source,
			}, &sql)
		}
		return func() { then(sql, err) }
	})
}
