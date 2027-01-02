package main

import (
	"slices"

	"github.com/vivaui/viva/ui"
)

// "Close Database Connection" of a database in the tree: closeDatabaseConnection of the
// web client's connection store.

// databaseOpen reports whether a database has anything to close: its tree was loaded, or
// a tab is on it.
func (s *sidebar) databaseOpen(n *treeNode) bool {
	return n.loaded || slices.ContainsFunc(s.workspace.tabs, func(tab tabPage) bool { return onDatabase(tab, n.at) })
}

func onDatabase(tab tabPage, at target) bool {
	place := tab.place()
	return place.ConnectionID == at.ConnectionID && place.Database == at.Database
}

// closeDatabase ends the sessions on a database, forgets what was read of it and closes
// its tabs, which asks first about what would be lost.
func (s *sidebar) closeDatabase(n *treeNode) {
	w, at, name := s.workspace, n.at, n.label
	n.reset()
	s.stale = true
	w.background.run(func() func() {
		err := w.core.call("admin.closeDatabase", at, new(any))
		return func() {
			if err != nil {
				w.reportOperation(err)
				return
			}
			w.metadata.forget(at.ConnectionID)
			w.closeTabs(slices.DeleteFunc(slices.Clone(w.tabs), func(tab tabPage) bool { return !onDatabase(tab, at) }))
			w.toaster.Show(trf("Closed database connection: %s", name), "", ui.ToastDefault)
		}
	})
}
