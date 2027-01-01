package main

import (
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/window"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// mongoShell is a MongoDB editor in a query tab: the commands of the shell, or SQL that is
// made into them.
type mongoShell struct {
	sql       bool
	generated string // what the SQL was made into when it ran last
}

// speaksMongo reports whether the tab is on a MongoDB server.
func (tab *queryTab) speaksMongo() bool { return tab.databaseType() == "mongodb" }

// shell reports whether the text is commands of the MongoDB shell.
func (e *sqlEditor) shell() bool { return e.tab != nil && e.tab.speaksMongo() && !e.tab.mongo.sql }

// language is the dialect of the text.
func (tab *queryTab) language() *dialect {
	if tab.speaksMongo() && !tab.mongo.sql {
		return dialectFor("mongodb")
	}
	if tab.speaksMongo() {
		return dialectFor("")
	}
	return languageOf(tab.editor.text(), tab.databaseType())
}

// mongoRun is what a command of the shell adds to a statement; see MongoRun in mongo_shell.rs.
type mongoRun struct {
	Cells [][]mongoCell `json:"cells"` // the rows, nil for a statement of another database
	// RanOn is the database it ran on.
	RanOn     string          `json:"database"`
	Named     string          `json:"collection"` // which the command is about
	Documents *shownDocuments `json:"documents"`
	Total     *int            `json:"total"`
	Exact     bool            `json:"exact"`
}

// shownDocuments are the rows of a result that are whole documents of a collection.
type shownDocuments struct {
	// Database is where they are, which can be another than the one of the tab.
	Database   string `json:"database"`
	Collection string `json:"collection"`
	mongoSource
}

// target is where a result came from, for reading it again.
func (r *mongoRun) target(at target) target {
	if r.Cells != nil {
		at.Database = r.RanOn
	}
	return at
}

func plainRows(cells [][]mongoCell) [][]value {
	rows := make([][]value, len(cells))
	for i, row := range cells {
		rows[i] = make([]value, len(row))
		for column, cell := range row {
			rows[i][column] = cell.value
		}
	}
	return rows
}

// describe finds out about the table a result reads.
func (r *statementResult) describe(core *coreSession) (resultSource, error) {
	switch {
	case r.grid.databaseType == "redis":
		return resultSource{}, nil // no table is behind it
	case r.Cells == nil:
		return core.describe(r.at, r.SQL)
	case r.Documents == nil:
		return resultSource{}, nil
	}
	at := r.at
	at.Database = r.Documents.Database
	return documentSource(objectRequest{target: at, Name: r.Documents.Collection}, &r.result, nil), nil
}

// documentSource describes a collection as the table of a grid: documents are found by _id.
func documentSource(object objectRequest, set *queryResult, indexes []tableIndex) (source resultSource) {
	table := &resultTable{Database: object.Database, Name: object.Name, PrimaryKeys: []string{"_id"}, raw: []byte("null")}
	for i, name := range set.Columns {
		column := tableColumn{Name: name, PrimaryKey: name == "_id", Nullable: name != "_id"}
		if i < len(set.ColumnTypes) {
			column.DataType = set.ColumnTypes[i]
		}
		table.Columns = append(table.Columns, column)
	}
	source.Table, source.Indexes = table, indexes
	source.Editability.Editable = object.TableType != "VIEW"
	source.Editability.Analysis = &struct {
		SelectStar  bool `json:"selectStar"`
		MultiSource bool `json:"multiSource"`
		Columns     []struct {
			SourceName string `json:"sourceName"`
		} `json:"columns"`
	}{SelectStar: true}
	return source
}

// documentChanges are the drafts of a result whose rows are documents.
func (p *resultPane) documentChanges(result *statementResult) (mongoSave, bool) {
	if documents := p.tab.documents; documents != nil {
		return documents.changes(result), true
	}
	if page, ok := p.tab.asker.(changingAsker); ok {
		return page.changes(result), true
	}
	if shown := result.Documents; shown != nil {
		drafts := mongoDrafts(&result.grid.set, shown.Collection, shown.mongoSource)
		at := result.at
		at.Database = shown.Database
		return mongoSave{target: at, Name: shown.Collection, Kind: "grid", Changes: drafts}, true
	}
	return mongoSave{}, false
}

// documentMethod is the method of the core that does something with the documents of the pane.
func (p *resultPane) documentMethod(name string) string {
	if documents := p.tab.documents; documents != nil {
		return documents.method(name)
	}
	if page, ok := p.tab.asker.(changingAsker); ok {
		return page.method(name)
	}
	return "mongo." + name
}

// translate makes SQL into commands of the shell and gives them to proceed.
func (e *sqlEditor) translate(sql string, proceed func(commands string)) {
	w := e.tab.workspace
	w.background.run(func() func() {
		var commands string
		err := w.core.call("mongo.translate", map[string]string{"sql": sql}, &commands)
		return func() {
			if err != nil {
				w.report(err)
				return
			}
			e.tab.mongo.generated = commands
			proceed(commands)
		}
	})
}

// declareLanguage chooses between the shell and SQL.
func (e *sqlEditor) declareLanguage() {
	shell := &e.tab.mongo
	ui.Row().Height(24).Shrink(0).PadX(2).Items(ui.Center).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.4)).Label(tr("MongoDB query language")).Children(func() {
		for _, choice := range []struct {
			label string
			sql   bool
		}{{"Shell", false}, {"SQL", true}} {
			button := ui.ButtonBase(tr(choice.label)).Height(20).PadX(6).Radius(4).Center()
			color := mutedInk
			if shell.sql == choice.sql {
				button.Background(paper)
				color = ink
			}
			button.Children(func() { ui.Text(tr(choice.label)).FontSize(11).Weight(gfx.WeightMedium).Color(color) })
			if button.Clicked() && shell.sql != choice.sql {
				shell.sql, e.script, e.outcome = choice.sql, script{}, outcome{}
				e.closeCompletion()
				e.followPreferences()
				e.focus = true
			}
		}
	})
	if shell.sql && shell.generated != "" && (toolButton{icon: &lucide.Copy, label: "Copy generated shell", tip: "Copy generated shell", color: mutedInk, hover: muted}).clicked() {
		if err := app.SetClipboardText(shell.generated); err == nil {
			e.tab.workspace.toaster.Show(tr("Mongo shell command copied"), "", ui.ToastDefault)
		}
	}
}

// afterShellEdit is afterEdit for commands of the shell and requests to Elasticsearch, where the web client's code tells
// when a list opens.
func (e *sqlEditor) afterShellEdit(before editMark, event window.TextEvent) {
	deleted := event.Kind == window.TextCommandEvent && event.Command == window.TextDeleteBackward
	switch {
	case e.text() == before.text && event.Kind == window.TextSetMarked:
	case e.text() == before.text || event.Kind != window.TextInsert && !deleted:
		e.closeCompletion()
	default:
		e.suggestShell(false, false)
	}
}

// suggestShell asks what can be typed at the caret. asked is set when the user wants to
// know, and chosen after something was taken from the list.
func (e *sqlEditor) suggestShell(asked, chosen bool) {
	list, w := &e.completion, e.tab.workspace
	list.asks++
	asks, text, caret, method := list.asks, e.text(), e.caret(), "mongo.suggest"
	if !e.shell() {
		method = "elastic.suggest"
	}
	request := struct {
		target
		Place any `json:"place"`
	}{e.tab.at, map[string]any{"text": text, "cursor": utf16Len(text[:caret]), "asked": asked, "chosen": chosen}}
	w.background.run(func() func() {
		var reply *struct {
			From  int
			Items []struct {
				Label, Detail, Type, Apply string
				To                         int
			}
		}
		err := w.core.call(method, request, &reply)
		return func() {
			if list.asks != asks || e.text() != text || e.caret() != caret {
				return
			}
			if err != nil || reply == nil || len(reply.Items) == 0 {
				e.closeCompletion()
				return
			}
			at := func(units int) int { return textedit.ByteOffsetOf(text, textedit.RuneIndexAtUTF16(text, units)) }
			start := at(reply.From)
			bounds, _ := e.view.Code.OffsetBounds(start)
			*list = completionList{
				active: true, asks: asks, start: start, version: list.version, handlers: list.handlers, draw: list.draw, painted: list.painted,
				origin: gfx.Point{X: bounds.X, Y: bounds.Y + prefs.codeTextBottom()},
			}
			list.prefix = strings.TrimLeft(text[start:caret], `"'`)
			list.prefix = list.prefix[strings.LastIndexByte(list.prefix, '.')+1:]
			for _, item := range reply.Items {
				list.items = append(list.items, completion{kind: shellKinds[item.Type], label: item.Label, detail: item.Detail, apply: item.Apply, over: at(item.To) - caret})
			}
			ui.Canvas().RequestFrame()
		}
	})
}

var shellKinds = map[string]completionKind{
	"column": columnCompletion, "function": functionCompletion, "keyword": keywordCompletion, "snippet": snippetCompletion, "table": tableCompletion,
	"property": columnCompletion, "text": tableCompletion, // of Elasticsearch
}
