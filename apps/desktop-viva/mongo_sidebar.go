package main

import (
	"cmp"
	"encoding/json"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// collectionKind is a collection of MongoDB, or a view or a time series, which the type of
// the object tells.
const collectionKind objectKind = "COLLECTION"

func (s *sidebar) isMongo(n *treeNode) bool {
	return n.kind != connectionGroupNode && s.workspace.databaseType(n.at) == "mongodb"
}

func (o *treeObject) isMongoView() bool { return o.Kind == collectionKind && o.TableType == "VIEW" }

// ordinary reports whether a collection can be renamed, copied and cleared.
func (o *treeObject) ordinary() bool {
	return o.TableType == "TABLE" && !strings.HasPrefix(o.Name, "system.")
}

// mongoIndexName is the index a detail of a collection is.
func (n *treeNode) mongoIndexName() string {
	if n.kind != detailNode || n.of != objectIndexKind {
		return ""
	}
	return n.label[:strings.LastIndex(n.label, " (")]
}

// declareMongoMenu is the menu of what is in a MongoDB connection, as
// SidebarTreeRuntimeHost.vue has it. It reports whether the node has one of these.
func (s *sidebar) declareMongoMenu(row ui.Box, n *treeNode) bool {
	if n.kind == connectionNode || !s.isMongo(n) {
		return false
	}
	w := s.workspace
	writes := !w.connection(n.at.ConnectionID).ReadOnly
	ui.ContextMenu(row, func(menu *ui.MenuItems) {
		if s.selected != n {
			s.selected = n
			ui.Canvas().RequestFrame()
		}
		menu.RowHeight(24)
		menu.FontSize(13)
		item := func(name string, icon gfx.Icon, act func()) ui.MenuItem {
			item := menu.Item(tr(name)).Icon(icon)
			if item.Clicked() {
				ui.After(act)
			}
			return item
		}
		copyName := func() {
			item("Copy Name", lucide.Copy, func() { _ = app.SetClipboardText(n.copyName()) }).Keys(ui.Primary, "c")
		}
		refresh := func() { item("Refresh", lucide.RefreshCw, func() { s.refresh(n) }).Keys(0, "f5") }
		s.pinItem(menu, n)
		switch {
		case n.kind == gridFSNode:
		case n.kind == databaseNode:
			item("New Query", lucide.FilePlus2, func() { s.newQuery(n) })
			if writes {
				item("Create Collection", lucide.Plus, func() { w.createCollection(n.at) })
			}
			item("Browse Objects", lucide.TableProperties, func() { w.openObjects(n.at, "") })
			s.defaultItem(menu, n)
			menu.Separator()
			item("Data Transfer", lucide.ArrowRightLeft, func() { w.transferFrom(n.at) })
			item("Dump database...", lucide.Upload, func() { w.dumpMongo(n.at, false) })
			item("Restore database...", lucide.Download, func() { w.dumpMongo(n.at, true) })
			menu.Separator()
			s.moveItem(menu, n)
			refresh()
			if writes {
				menu.Separator()
				item("Drop Database", lucide.Trash2, func() { s.drop(n) }).Keys(0, "delete").Destructive()
			}
		case n.kind == objectNode:
			copyName()
			menu.Separator()
			item("View Data", lucide.TableProperties, func() { s.openData(n, false) })
			item("New Query", lucide.FilePlus2, func() { s.newQuery(n) })
			if writes && n.object.TableType != "VIEW" {
				item("Manage Indexes", lucide.PencilRuler, func() { w.manageMongoIndexes(n.request()) })
			}
			if writes && n.object.ordinary() {
				item("Rename", lucide.Pencil, func() { w.renameCollection(n.request()) }).Keys(0, "f2")
				item("Clone Collection", lucide.CopyPlus, func() { w.cloneCollection(n.request()) })
			}
			if n.object.TableType != "VIEW" {
				item("Import Data", lucide.Download, func() { w.importDocuments(n.request()) })
			}
			menu.Sub(tr("Export Data"), func(formats *ui.MenuItems) {
				formats.RowHeight(24)
				formats.FontSize(13)
				for _, format := range mongoExportFormats {
					if formats.Item(tr(format.label)).Clicked() {
						ui.After(func() { w.exportDocuments(mongoExport{target: n.at, Collection: n.object.Name}, format) })
					}
				}
			}).Icon(lucide.Upload)
			refresh()
			if writes {
				menu.Separator()
				menu.Sub(tr("More"), func(more *ui.MenuItems) {
					more.RowHeight(24)
					more.FontSize(13)
					if n.object.TableType == "TABLE" && more.Item(tr("Clear collection")).Icon(lucide.Eraser).Destructive().Clicked() {
						ui.After(func() { w.clearCollection(n.request()) })
					}
					if more.Item(tr("Drop Collection")).Icon(lucide.Trash2).Keys(0, "delete").Destructive().Clicked() {
						ui.After(func() { s.drop(n) })
					}
				}).Icon(lucide.ListTree).Destructive()
			}
		case n.kind == detailGroupNode:
			if writes && n.of == objectIndexKind {
				item("Create Index", lucide.Plus, func() { w.createMongoIndex(n.request()) })
				menu.Separator()
				item("Drop All Indexes", lucide.Trash2, func() { w.dropAllMongoIndexes(n.request()) }).Destructive()
				menu.Separator()
			}
			refresh()
		default:
			copyName()
			if writes && s.droppable(n) {
				menu.Separator()
				item("Drop Index", lucide.Trash2, func() { s.drop(n) }).Keys(0, "delete").Destructive()
			}
		}
	})
	return true
}

// dropMongo asks before it drops what a node of a MongoDB connection stands for, and
// reports whether it is of one.
func (s *sidebar) dropMongo(n *treeNode) bool {
	if !s.isMongo(n) {
		return false
	}
	switch w := s.workspace; n.kind {
	case databaseNode:
		w.dropMongoDatabase(n.at)
	case objectNode:
		w.dropCollection(n.request())
	case detailNode:
		w.dropMongoIndex(n.request(), n.mongoIndexName())
	}
	return true
}

// mongoDroppable reports whether the server lets go of what a node stands for.
func (s *sidebar) mongoDroppable(n *treeNode) bool {
	if s.workspace.connection(n.at.ConnectionID).ReadOnly {
		return false
	}
	index := n.mongoIndexName()
	return n.kind == databaseNode || n.kind == objectNode || index != "" && index != "_id_"
}

// mongoChange is a change of the menus; see mongo.rs.
type mongoChange struct {
	target
	Action     string  `json:"action"`
	Collection string  `json:"collection,omitempty"`
	NewName    string  `json:"newName,omitempty"`
	Name       *string `json:"name,omitempty"` // of an index
	Command    string  `json:"command,omitempty"`

	text string // the change in the shell, when it is no simple one
}

func quoted(text string) string {
	quoted, _ := json.Marshal(text) // text always has one
	return string(quoted)
}

// shell is the change as it is written in the shell.
func (c mongoChange) shell() string {
	if c.text != "" {
		return c.text
	}
	db := "db.getSiblingDB(" + quoted(c.Database) + ")"
	in := db + ".getCollection(" + quoted(c.Collection) + ")"
	switch c.Action {
	case "createDatabase":
		return db + `.createCollection("dbx_init");`
	case "dropDatabase":
		return db + ".dropDatabase()"
	case "dropCollection":
		return in + ".drop()"
	case "clearCollection":
		return in + ".deleteMany({})"
	case "renameCollection":
		return in + ".renameCollection(" + quoted(c.NewName) + ")"
	case "cloneCollection":
		target := db + ".getCollection(" + quoted(c.NewName) + ")"
		return "// DBX copies collection options, documents, and non-_id indexes.\n" +
			db + ".createCollection(" + quoted(c.NewName) + ", /* source options */);\n" +
			in + ".find({}).forEach(function (document) { " + target + ".insertOne(document); });\n" +
			"// Recreate source indexes except the target's automatic _id index."
	}
	if c.Name != nil {
		return in + ".dropIndex(" + quoted(*c.Name) + ")"
	}
	return in + ".dropIndexes()"
}

// guardMongo calls proceed once the user agreed to a write that is no SQL, where the
// connection is read-only or in production.
func (w *workspace) guardMongo(at target, source, shell string, proceed func()) {
	gate := &w.changes.gate
	tab := &queryTab{tabHead: tabHead{workspace: w}, at: at}
	*gate = safetyGate{asking: true, tab: tab, at: at, sql: shell, source: source, confirmed: true, proceed: proceed}
	w.background.run(func() func() {
		var questions runQuestions
		err := w.core.call("editor.writeQuestions", at, &questions)
		return func() {
			if err != nil {
				gate.asking = false
				w.report(err)
				return
			}
			gate.questions = questions
			gate.preview.show(languageOf(shell, w.databaseType(at)), shell)
			gate.next()
		}
	})
}

// changeMongo makes a change and hands its reply, or why it failed, to done.
func changeMongo[T any](w *workspace, change mongoChange, done func(reply T, err error)) {
	w.guardMongo(change.target, fromSidebar, change.shell(), func() {
		w.background.run(func() func() {
			var reply T
			err := w.core.call("mongo.change", change, &reply)
			return func() {
				w.metadata.forget(change.ConnectionID)
				done(reply, err)
			}
		})
	})
}

// mongoQuestion asks before a change that takes something away.
type mongoQuestion struct {
	open                           bool
	title, message, detail, action string
	shell                          string // shown when it is not ""
	language                       string // of the shell, MongoDB's when it is ""
	typed                          string // what the user has to type to agree
	answer                         string
	preview                        sqlPreview
	agreed                         func()
}

func (q *mongoQuestion) ask(question mongoQuestion) {
	question.open = true
	*q = question
	q.preview.show(languageOf(q.shell, cmp.Or(q.language, "mongodb")), q.shell)
}

func (q *mongoQuestion) declare() {
	if !q.open {
		return
	}
	cancelID := dialogPart("mongo question", "cancel")
	cancel, agreed := false, false
	dismissed, closed := dialog{title: tr(q.title), icon: &lucide.TriangleAlert, danger: true, width: 480, focus: cancelID}.declare(func() {
		ui.Column().FillWidth().PadY(16).Gap(12).Children(func() {
			ui.Wrap(tr(q.message)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			if q.detail != "" {
				ui.Wrap(tr(q.detail)).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
			}
			if q.shell != "" {
				q.preview.declare()
			}
			if q.typed != "" {
				titled(trf("Type %s to confirm", q.typed), func() { ui.TextField(&q.answer, tr("Confirm"), q.typed).FillWidth() }).FillWidth()
			}
		})
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		agreed = enabled(textButton(q.action, dangerButton, nil), strings.TrimSpace(q.answer) == q.typed).Clicked()
	})
	if agreed {
		ui.After(q.agreed)
	}
	if agreed || cancel || dismissed || closed {
		q.open = false
	}
}

// changedCollections tells of a change and lists the collections of its database again.
func (w *workspace) changedCollections(at target, message string, err error) {
	if err != nil {
		w.reportOperation(err)
		return
	}
	w.toast(message)
	w.sidebar.schemaChanged(at)
}

func (w *workspace) createMongoDatabase(connectionID string) {
	form := &w.admin.name
	*form = nameForm{open: true, title: "Create Database", hint: "Database name", action: "Preview SQL", width: 400, submit: func(name string) {
		form.open = false
		review := &w.mongo.database
		*review = databaseReview{open: true, change: mongoChange{target: target{ConnectionID: connectionID, Database: name}, Action: "createDatabase"}}
		review.preview.show(dialectFor("mongodb"), review.change.shell())
	}}
}

// databaseReview shows how a database is created before that is done.
type databaseReview struct {
	open, running bool
	change        mongoChange
	preview       sqlPreview
	failure       string
}

func (r *databaseReview) declare(w *workspace) {
	if !r.open {
		return
	}
	ui.Key("create database")
	cancel, agreed := false, false
	dismissed, closed := dialog{title: tr("Create Database SQL Preview"), width: 720, fills: true}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			r.preview.declareBox(true, 360)
			if r.failure != "" {
				ui.Wrap(r.failure).FontSize(12).LineHeight(16).Color(danger).FillWidth()
			}
		})
	}, func() {
		ui.Spacer()
		cancel = enabled(textButton(tr("Cancel"), outlineButton, nil), !r.running).Clicked()
		agreed = enabled(textButton(tr("Create and Grant"), primaryButton, nil), !r.running).Clicked()
	})
	switch {
	case r.running:
	case agreed:
		ui.After(func() { r.create(w) })
	case cancel || dismissed || closed:
		r.open, w.admin.name.open = false, true // with the name to correct it
	}
}

func (r *databaseReview) create(w *workspace) {
	change := r.change
	w.guardMongo(change.target, fromSidebar, change.shell(), func() {
		r.running, r.failure = true, ""
		w.background.run(func() func() {
			err := w.core.call("mongo.change", change, new(any))
			return func() {
				if r.running = false; err != nil {
					r.failure = err.Error()
					return
				}
				r.open = false
				w.metadata.forget(change.ConnectionID)
				w.changedCollections(target{ConnectionID: change.ConnectionID}, trf(`Database "%s" created`, change.Database), nil)
			}
		})
	})
}

func (w *workspace) dropMongoDatabase(at target) {
	w.mongo.question.ask(mongoQuestion{
		title: "Drop Database", action: "Drop Database",
		message: trf(`Are you sure you want to drop database "%s"? This will permanently delete the database and all its data.`, at.Database),
		agreed: func() {
			changeMongo(w, mongoChange{target: at, Action: "dropDatabase"}, func(_ any, err error) {
				if err == nil {
					w.closeTabsAt(at)
				}
				w.changedCollections(target{ConnectionID: at.ConnectionID}, trf(`Database "%s" dropped`, at.Database), err)
			})
		},
	})
}

func (w *workspace) renameCollection(object objectRequest) {
	form := &w.admin.name
	*form = nameForm{open: true, title: "Rename Object", hint: "New name", action: "Rename", width: 420, before: object.Name, value: object.Name, submit: func(name string) {
		change := mongoChange{target: object.target, Action: "renameCollection", Collection: object.Name, NewName: name}
		changeMongo(w, change, func(_ any, err error) {
			if err != nil {
				form.failure = err.Error()
				return
			}
			form.open = false
			w.changedCollections(object.target, trf(`"%s" renamed to "%s"`, object.Name, name), nil)
		})
	}}
}

func (w *workspace) cloneCollection(object objectRequest) {
	form := &w.admin.name
	*form = nameForm{open: true, title: "Clone as New Collection", hint: "New collection name", action: "Execute", width: 400, before: object.Name, value: object.Name + "_copy", submit: func(name string) {
		change := mongoChange{target: object.target, Action: "cloneCollection", Collection: object.Name, NewName: name}
		changeMongo(w, change, func(copied struct {
			Documents int64 `json:"documents_copied"`
			Indexes   int64 `json:"indexes_copied"`
		}, err error) {
			if err != nil {
				form.failure = err.Error()
				w.sidebar.schemaChanged(object.target) // a part of it can be there
				return
			}
			form.open = false
			w.changedCollections(object.target, trf(`Collection "%s" cloned with %d documents and %d indexes`, name, copied.Documents, copied.Indexes), nil)
		})
	}}
}

func (w *workspace) clearCollection(object objectRequest) {
	w.mongo.question.ask(mongoQuestion{
		title: "Clear collection", action: "Clear collection", detail: "This operation cannot be undone.",
		message: trf(`Clear all documents from collection "%s"? The collection and indexes will be preserved.`, object.Name),
		agreed: func() {
			changeMongo(w, mongoChange{target: object.target, Action: "clearCollection", Collection: object.Name}, func(_ any, err error) {
				w.changedCollections(object.target, trf(`Collection "%s" cleared`, object.Name), err)
			})
		},
	})
}

func (w *workspace) dropCollection(object objectRequest) {
	w.mongo.question.ask(mongoQuestion{
		title: "Drop Collection", action: "Drop Collection",
		message: trf(`Are you sure you want to drop collection "%s"? This will permanently delete the collection and all its documents.`, object.Name),
		agreed: func() {
			changeMongo(w, mongoChange{target: object.target, Action: "dropCollection", Collection: object.Name}, func(_ any, err error) {
				w.changedCollections(object.target, trf(`Collection "%s" dropped`, object.Name), err)
			})
		},
	})
}

// droppedIndexes is what became of indexes that were to go.
type droppedIndexes struct {
	Names    []string `json:"dropped_names"`
	Failures []any    `json:"failures"`
}

func (w *workspace) dropMongoIndex(object objectRequest, name string) {
	change := mongoChange{target: object.target, Action: "dropIndexes", Collection: object.Name, Name: &name}
	w.mongo.question.ask(mongoQuestion{
		title: "Drop Index", action: "Drop Index", shell: change.shell(),
		message: trf(`Are you sure you want to drop index "%s" from collection "%s"?`, name, object.Name),
		agreed:  func() { w.dropMongoIndexes(change, trf(`"%s" dropped`, name)) },
	})
}

func (w *workspace) dropAllMongoIndexes(object objectRequest) {
	change := mongoChange{target: object.target, Action: "dropIndexes", Collection: object.Name}
	w.mongo.question.ask(mongoQuestion{
		title: "Drop All Indexes", action: "Drop All Indexes", shell: change.shell(),
		message: trf(`Are you sure you want to drop all removable indexes from collection "%s"?`, object.Name),
		detail:  `MongoDB keeps the "_id_" index. Additional shard-key-required indexes may also remain; the result will list only the indexes actually dropped.`,
		agreed:  func() { w.dropMongoIndexes(change, "") },
	})
}

func (w *workspace) dropMongoIndexes(change mongoChange, message string) {
	changeMongo(w, change, func(dropped droppedIndexes, err error) {
		w.sidebar.indexesChanged(change.target, change.Collection)
		if m := &w.mongo.indexes; m.open && m.object.target == change.target && m.object.Name == change.Collection {
			m.load(w)
		}
		switch {
		case err != nil:
			w.reportOperation(err)
		case len(dropped.Failures) > 0:
			w.toaster.Show(trf("Dropped %d indexes; %d failed.", len(dropped.Names), len(dropped.Failures)), "", ui.ToastWarning)
		case message != "":
			w.toast(message)
		default:
			w.toast(trf(`Dropped %d indexes from "%s"`, len(dropped.Names), change.Collection))
		}
	})
}

// indexesChanged lists the indexes of a collection again where they show.
func (s *sidebar) indexesChanged(at target, collection string) {
	for _, root := range s.contents.roots {
		if root.at.ConnectionID != at.ConnectionID {
			continue
		}
		if database := root.find(databaseNode, at.Database); database != nil {
			if node := database.find(objectNode, collection); node != nil {
				if group := node.find(detailGroupNode, groupLabels[objectIndexKind]); group != nil {
					s.contents.refresh(group)
					s.stale = true
				}
			}
		}
	}
}

// mongoParts is what the window has for MongoDB.
type mongoParts struct {
	question   mongoQuestion
	database   databaseReview
	collection collectionForm
	indexes    indexManager
	reading    mongoImport
	dump       mongoDump
	document   documentDialog
}

func (m *mongoParts) declare(w *workspace) {
	m.collection.declare(w)
	m.indexes.declare(w)
	m.reading.declare(w)
	m.dump.declare(w)
	m.document.declare(w)
	m.database.declare(w)
	m.question.declare() // which the others ask
}
