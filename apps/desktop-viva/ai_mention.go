package main

import (
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// aiMention is what a question names besides its text: AiMessageMention of AiAssistant.vue.
// Kinds other than these two are files that another client attached.
type aiMention struct {
	Kind         string `json:"kind"`
	Raw          string `json:"raw"` // as it is written
	ConnectionID string `json:"connectionId,omitempty"`
	Database     string `json:"database,omitempty"`
	Schema       string `json:"schema,omitempty"`
	Table        string `json:"table,omitempty"`
	ID           string `json:"id,omitempty"`
	Name         string `json:"name,omitempty"`
}

const (
	tableMention = "table"
	fileMention  = "sqlFile" // of the SQL library
)

var plainName = regexp.MustCompile(`^[\p{L}_][\p{L}\p{N}_$]*$`)

// mentionTable names a table, with its database when there are several to choose from.
func mentionTable(at target, schema, table string, several bool) aiMention {
	m := aiMention{Kind: tableMention, ConnectionID: at.ConnectionID, Database: at.Database, Schema: schema, Table: table}
	database := ""
	if several {
		database = at.Database
	}
	var parts []string
	for _, part := range []string{database, schema, table} {
		if part != "" && !plainName.MatchString(part) {
			part = `"` + strings.ReplaceAll(part, `"`, `""`) + `"`
		}
		if part != "" {
			parts = append(parts, part)
		}
	}
	m.Raw = "@" + strings.Join(parts, ".")
	return m
}

// addToChat puts tables next to the next question, in a chat on their database: "Add to AI"
// in the menu of a table. Without a table the chat is only put there.
func (w *workspace) addToChat(at target, tables ...objectRequest) {
	w.openChatOn(at)
	c := w.chat()
	for _, table := range tables {
		mention := mentionTable(table.target, table.Schema, table.Name, len(c.scope) > 1)
		if !slices.Contains(c.mentions, mention) {
			c.mentions = append(c.mentions, mention)
		}
	}
}

// takesQuestions reports whether the assistant can be asked about a kind of database:
// supportsAiAssistantContext.
func takesQuestions(databaseType string) bool {
	return !slices.Contains([]string{
		"", "hbase", "nacos", "consul", "mq", "mqtt", "nebula", pluginDatabase, "elasticsearch", "easysearch", "meilisearch", "solr", "couchdb",
		"qdrant", "milvus", "weaviate", "chromadb", "etcd", "zookeeper", "salesforce",
	}, databaseType)
}

func mentionFile(file savedFile) aiMention {
	return aiMention{Kind: fileMention, ConnectionID: file.ConnectionID, ID: file.ID, Name: file.Name, Raw: "@{" + file.Name + "}"}
}

func (m *aiMention) label() string {
	if m.Kind != tableMention {
		return m.Name
	}
	parts := []string{m.Schema, m.Table}
	if m.Raw == mentionTable(target{Database: m.Database}, m.Schema, m.Table, true).Raw {
		parts = []string{m.Database, m.Schema, m.Table}
	}
	return strings.Join(slices.DeleteFunc(parts, func(part string) bool { return part == "" }), ".")
}

// isFile reports whether it is a file whose content was sent.
func (m aiMention) isFile() bool { return m.Kind != tableMention && m.Kind != fileMention }

func (m *aiMention) icon() gfx.Icon {
	switch m.Kind {
	case tableMention:
		return lucide.Table
	case fileMention:
		return lucide.FileCode
	case pictureMention:
		return lucide.Image
	}
	return lucide.FileText
}

// openMention shows what a question named.
func (w *workspace) openMention(m aiMention) {
	switch m.Kind {
	case tableMention:
		at := target{ConnectionID: m.ConnectionID, Database: m.Database, Schema: m.Schema}
		w.openTable(objectRequest{target: at, Name: m.Table, Kind: tableKind}, "")
	case fileMention:
		if file := w.library.file(m.ID); file != nil {
			w.openSaved(*file, false)
		}
	}
}

// nameChip is a small label with an icon. It is a button when removable or clickable.
func nameChip(label, about string, icon gfx.Icon, color gfx.Color, removable bool) (clicked bool) {
	box := ui.ButtonBase(about).Height(20).PadX(6).Gap(4).Radius(5).Items(ui.Center).MinWidth(0).Border(1, color.WithAlpha(0.3)).Focus(focusLook()).Tooltip(about)
	box.Children(func() {
		ui.Icon(icon).Size(12, 12).Shrink(0).Color(color)
		ui.Text(label).FontSize(11).Color(color).Ellipsis().MinWidth(0)
		if removable {
			ui.Icon(lucide.X).Size(12, 12).Shrink(0).Color(color)
		}
	})
	return box.Clicked()
}

// mentionSearch is an @ that is being typed.
type mentionSearch struct {
	start, end int // where it is in the prompt, in bytes
	query      string
}

// openMentionAt finds the @ before the caret: activeMentionAtCursor.
func openMentionAt(text string, caret int) (mentionSearch, bool) {
	at := strings.LastIndexByte(text[:caret], '@')
	if at < 0 || strings.ContainsAny(text[at:caret], " \t\n\r") {
		return mentionSearch{}, false
	}
	// The first @ of the word is the one that counts.
	word := strings.LastIndexAny(text[:at], " \t\n\r([{,;:") + 1
	if text[word] != '@' {
		return mentionSearch{}, false
	}
	return mentionSearch{word, caret, text[word+1 : caret]}, true
}

// mentionList offers what an @ can be about.
type mentionList struct {
	open     bool
	found    mentionSearch
	at       target
	scope    int    // of how many databases
	closed   string // the text for which the user closed it
	wait     *time.Timer
	loads    int
	loading  bool
	failure  string
	items    []mentionOffer
	selected int
	moved    bool // the selected one is to be brought into sight
	bounds   gfx.Rect
}

type mentionOffer struct {
	aiMention
	about string
}

// follow opens the list for what is typed, or closes it.
func (l *mentionList) follow(w *workspace) {
	c := w.chat()
	editor := c.prompt.GetEditor()
	if editor == nil || w.connection(c.at.ConnectionID) == nil {
		l.open = false
		return
	}
	text := c.prompt.Text()
	found, ok := openMentionAt(text, editor.ByteOffset(editor.Caret()))
	if !ok || !c.prompt.HasEditFocus() && !l.open || l.closed == text {
		l.open = false
		return
	}
	l.closed = ""
	if l.open && l.found == found && l.at == c.at && l.scope == len(c.scope) {
		return
	}
	l.open, l.found, l.at, l.loading, l.failure, l.selected = true, found, c.at, true, "", 0
	l.scope = len(c.scope)
	l.loads++
	load := l.loads
	if l.wait != nil {
		l.wait.Stop()
	}
	l.wait = time.AfterFunc(120*time.Millisecond, func() {
		w.background.post(func() {
			if l.loads == load && l.open {
				l.load(w)
			}
		})
	})
}

// tableTypes name the kinds of tables: formatMentionTableType.
func tableType(kind string) string {
	switch kind = strings.ToUpper(kind); {
	case strings.Contains(kind, "VIEW"):
		return trIn("ai.tableMentionTypes.view", "View")
	case strings.Contains(kind, "SYSTEM"):
		return trIn("ai.tableMentionTypes.systemTable", "System table")
	case strings.Contains(kind, "TEMP"):
		return trIn("ai.tableMentionTypes.temporaryTable", "Temporary table")
	}
	return trIn("ai.tableMentionTypes.table", "Table")
}

const mentionedFiles = 50 // at most

func (l *mentionList) load(w *workspace) {
	at, query, load, databases := l.at, l.found.query, l.loads, slices.Clone(w.chat().scope)
	if len(databases) == 0 {
		databases = []string{at.Database}
	}
	schemas := kindOf(w.databaseType(at), "").hasSchemas()
	var files []mentionOffer
	name := strings.ToLower(strings.Trim(query, "\"`{}"))
	for _, file := range w.library.Files {
		if file.ConnectionID == at.ConnectionID && len(files) < mentionedFiles {
			folder := w.library.path(file.FolderID, " / ")
			if strings.Contains(strings.ToLower(file.Name), name) || strings.Contains(strings.ToLower(folder), name) {
				if folder == "" {
					folder = "SQL"
				}
				files = append(files, mentionOffer{mentionFile(file), folder})
			}
		}
	}
	w.background.run(func() func() {
		var tables []struct {
			Database string `json:"database"`
			Schema   string `json:"schema"`
			Name     string `json:"name"`
			Kind     string `json:"kind"`
		}
		err := w.core.call("ai.mentions", struct {
			target
			Databases  []string `json:"databases"`
			HasSchemas bool     `json:"hasSchemas"`
			Query      string   `json:"query"`
		}{at, databases, schemas, query}, &tables)
		return func() {
			if l.loads != load {
				return
			}
			l.loading, l.items = false, nil
			for _, table := range tables {
				l.items = append(l.items, mentionOffer{mentionTable(target{ConnectionID: at.ConnectionID, Database: table.Database}, table.Schema, table.Name, len(databases) > 1), tableType(table.Kind)})
			}
			l.items = append(l.items, files...)
			if err != nil && len(files) == 0 {
				l.failure = err.Error()
			}
		}
	})
}

// key handles a key of the prompt while the list is open.
func (l *mentionList) key(w *workspace, event gfx.KeyEvent) bool {
	if !l.open || event.Release || event.Modifiers != 0 {
		return false
	}
	switch event.Key {
	case gfx.KeyDown:
		l.selected = min(l.selected+1, max(len(l.items)-1, 0))
	case gfx.KeyUp:
		l.selected = max(l.selected-1, 0)
	case gfx.KeyEnter, gfx.KeyTab:
		if l.selected >= len(l.items) {
			return event.Key == gfx.KeyEnter && l.loading
		}
		l.take(w, l.items[l.selected].aiMention)
	case gfx.KeyEscape:
		l.open, l.closed = false, w.chat().prompt.Text()
	default:
		return false
	}
	l.moved = true
	return true
}

var wideGap = regexp.MustCompile(`\s{2,}`)

// take adds what was chosen to the question, in place of what was typed of it.
func (l *mentionList) take(w *workspace, mention aiMention) {
	c := w.chat()
	c.mention(mention)
	text := c.prompt.Text()
	before := text[:l.found.start]
	c.prompt.SetText(wideGap.ReplaceAllString(before+text[l.found.end:], " "))
	caret := c.prompt.GetEditor().RuneIndex(min(len(before), len(c.prompt.Text())))
	c.prompt.Select(caret, caret)
	l.open = false
	w.ai.panel.focus = true
}

// mention adds what a question is about, once.
func (c *aiChat) mention(mention aiMention) {
	if !slices.ContainsFunc(c.mentions, func(other aiMention) bool {
		return other.Kind == mention.Kind && other.ID == mention.ID && strings.EqualFold(other.Raw, mention.Raw)
	}) {
		c.mentions = append(c.mentions, mention)
	}
}

const mentionRow = 28

// declare shows the list above the composer.
func (l *mentionList) declare(w *workspace) {
	if !l.open {
		return
	}
	rows := min(max(len(l.items), 1), 8)
	if l.loading {
		rows = 1
	}
	bounds := gfx.Rect{Width: l.bounds.Width, Height: float32(rows*mentionRow) + 10}
	ui.Overlay(ui.OverlaySpec{Band: ui.LayerPaneChrome, Bounds: bounds}).Above(l.bounds, 4, ui.Start).Children(func() {
		ui.Column().Fill().Pad(4).Radius(6).Border(1, hairline).Background(raised).Shadow(gfx.ShadowMD).Children(func() {
			note := func(text string, color gfx.Color) {
				ui.Row().FillWidth().Height(mentionRow).PadX(8).Gap(8).Items(ui.Center).Children(func() {
					if l.loading {
						ui.Spinner().Size(14, 14)
					}
					ui.Text(text).FontSize(12).Color(color).Ellipsis()
				})
			}
			switch {
			case l.loading:
				note(tr("Loading..."), mutedInk)
				return
			case l.failure != "":
				note(l.failure, danger)
				return
			case len(l.items) == 0:
				note(tr("No matching tables or SQL files"), mutedInk)
				return
			}
			area := ui.Scroll().Fill()
			area.Children(func() {
				ui.Column().FillWidth().Children(func() {
					for i := range l.items {
						ui.KeyInt(i)
						l.declareItem(w, i)
					}
				})
			})
			if l.moved {
				l.moved = false
				scroll := area.ScrollState()
				top := float32(l.selected * mentionRow)
				scroll.Offset = min(max(scroll.Offset, top+mentionRow-bounds.Height+10), top)
			}
		})
	})
}

func (l *mentionList) declareItem(w *workspace, i int) {
	item := &l.items[i]
	row := ui.ButtonBase(item.label()).FillWidth().Height(mentionRow).PadX(8).Gap(8).Radius(4).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(muted))
	if i == l.selected {
		row.Background(muted)
	}
	row.Children(func() {
		ui.Icon(item.icon()).Size(14, 14).Shrink(0).Color(mutedInk)
		ui.Text(item.label()).FontSize(12).Color(ink).Ellipsis().Basis(0).Grow(1)
		ui.Text(item.about).FontSize(10).Color(mutedInk).Ellipsis()
	})
	if row.Clicked() {
		mention := item.aiMention
		ui.After(func() { l.take(w, mention) })
	}
}
