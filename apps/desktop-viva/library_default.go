package main

// writeDefaultQueries writes what was typed in default queries and is not stored yet,
// once the window is closed: the write that follows typing no longer comes then.
func (w *workspace) writeDefaultQueries() error {
	typed := map[string]string{} // by the ID of the query
	for _, tab := range w.queryTabs() {
		file := tab.savedQuery()
		if sql := tab.editor.text(); file != nil && file.DefaultQuery && sql != tab.saved {
			typed[file.ID] = sql
		}
	}
	if len(typed) == 0 {
		return nil
	}
	library, err := w.core.savedLibrary()
	if err != nil {
		return err
	}
	var changed []savedFile
	for _, file := range library.Files {
		if sql, ok := typed[file.ID]; ok {
			file.SQL, file.HasSQL, file.Updated = sql, true, timestamp()
			changed = append(changed, file)
		}
	}
	return w.core.saveLibrary(savedLibrary{Files: changed})
}
