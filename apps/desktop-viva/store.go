package main

import (
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The servers that keep documents besides MongoDB and Elasticsearch. Their documents are
// shown on the same page and go the way of those of an index; see stores.rs.

const (
	mongoStore   = "mongodb"
	elasticStore = "elasticsearch"
	dynamoStore  = "dynamodb"
	couchStore   = "couchdb"
	solrStore    = "solr"
)

// otherStores are those with a page of their own way, by the types of their connections.
var otherStores = []string{dynamoStore, couchStore, solrStore}

// store is the kind of server the documents are on, as the scripts name it.
func (p *documentsPage) store() string {
	store := ""
	if p.workspace != nil { // which a test can do without
		store = p.workspace.databaseType(p.at)
	}
	switch {
	case slices.Contains(otherStores, store):
		return store
	case p.object.TableType == "SEARCH_INDEX":
		return elasticStore
	}
	return mongoStore
}

func (p *documentsPage) mongo() bool { return p.store() == mongoStore }

// walks reports whether a page is only found from the one before it.
func (p *documentsPage) walks() bool { return p.store() != couchStore && p.store() != solrStore }

// writable reports whether the documents can be changed.
func (p *documentsPage) writable() bool {
	index := p.index.chosenIndex()
	return p.object.TableType != "VIEW" && (index == nil || index.whole())
}

// conditionNames are what the filter and the sort are called.
func (p *documentsPage) conditionNames() (filter, sort string) {
	switch p.store() {
	case mongoStore:
		return "find", "sort"
	case dynamoStore:
		return "filter", "sort key"
	case couchStore:
		return "selector", "sort"
	}
	return "filter", "sort"
}

// about tells which document is meant before it goes, and what is sent for that.
func (p *documentsPage) about(id string) (about, request string) {
	name := p.object.Name
	switch p.store() {
	case elasticStore:
		return trf("%s index: %s\nDocument _id: %s", productName(p.workspace.databaseType(p.at)), name, id), p.requestFor("DELETE", id)
	case dynamoStore:
		return trf("DynamoDB table: %s\nItem key: %s", name, id), p.storeRequest("DELETE", id, "")
	case couchStore:
		return trf("Collection: %s\nDocument _id: %s", name, id), p.storeRequest("DELETE", id, "")
	case solrStore:
		return trf("Solr core: %s\nDocument _id: %s", name, id), p.storeRequest("DELETE", id, "")
	}
	return trf("Collection: %s\nDocument _id: %s", name, id), fmt.Sprintf("db.getCollection(%s).deleteOne({_id: %s})", quoted(name), id)
}

// storeRequest is a change of a document, as the web client writes it for a server that has
// no language for that.
func (p *documentsPage) storeRequest(action, id, document string) string {
	line, place, body := "DBX COUCHDB %s DOCUMENT", "database", "document"
	switch p.store() {
	case dynamoStore:
		line, place, body = "DBX DYNAMODB %s ITEM", "table", "item"
	case solrStore:
		line, place = "DBX SOLR %s DOCUMENT", "core"
	}
	lines := []string{fmt.Sprintf(line, action), place + ": " + quoted(p.object.Name)}
	if id != "" {
		lines = append(lines, "id: "+id)
	}
	if document != "" {
		lines = append(lines, body+":", document)
	}
	return strings.Join(lines, "\n")
}

// pageStarts stand for the places the pages up to a number begin at, where the server takes
// the number of documents before a page.
func pageStarts(number, size int) []string {
	starts := make([]string, number)
	for i := range starts {
		starts[i] = strconv.Itoa((i + 1) * size)
	}
	return starts
}

// dynamoTable is what the core tells of a table of DynamoDB.
type dynamoTable struct {
	dynamoKeys
	Indexes []dynamoIndex `json:"indexes"`
}

type dynamoKeys struct {
	Partition dynamoKey  `json:"partitionKey"`
	Sort      *dynamoKey `json:"sortKey"`
}

type dynamoKey struct {
	Name string `json:"name"`
}

type dynamoIndex struct {
	dynamoKeys
	Name       string `json:"name"`
	Kind       string `json:"kind"`
	Projection string `json:"projectionType"`
}

// whole reports whether the items of an index have all of their attributes. Others cannot be
// written back.
func (i *dynamoIndex) whole() bool { return i.Projection == "ALL" }

func (i *dynamoIndex) label() string {
	kind := "LSI"
	if i.Kind == "global" {
		kind = "GSI"
	}
	return fmt.Sprintf("%s (%s · %s)", i.Name, kind, i.Projection)
}

// chosenIndex is the index the items are read from, or nil for the table itself.
func (s *indexSearch) chosenIndex() *dynamoIndex {
	if s.table == nil || s.chosen == "" {
		return nil
	}
	if i := slices.IndexFunc(s.table.Indexes, func(index dynamoIndex) bool { return index.Name == s.chosen }); i >= 0 {
		return &s.table.Indexes[i]
	}
	return nil
}

// keys are the attributes the items are found and sorted by.
func (s *indexSearch) keys() *dynamoKeys {
	if index := s.chosenIndex(); index != nil {
		return &index.dynamoKeys
	}
	if s.table == nil {
		return nil
	}
	return &s.table.dynamoKeys
}

// sortable tells why a table cannot be sorted by a column.
func (p *documentsPage) sortable(column string) (problem string) {
	keys := p.index.keys()
	if p.store() != dynamoStore || keys == nil {
		return ""
	}
	name := tr("none")
	if keys.Sort != nil {
		if keys.Sort.Name == column {
			return ""
		}
		name = keys.Sort.Name
	}
	return trf("DynamoDB Query can sort only by the current index sort key: %s", name)
}

// declareTable chooses the index a table of DynamoDB is read by, and names its keys.
func (p *documentsPage) declareTable() {
	s := &p.index
	if s.table == nil {
		return
	}
	names := []string{""}
	for i := range s.table.Indexes {
		names = append(names, s.table.Indexes[i].Name)
	}
	chosen := s.chosen
	ui.Row().MinWidth(0).MarginLeft(4).Gap(6).Items(ui.Center).Children(func() {
		ui.Select(&chosen, names, func(name string) string {
			if i := slices.IndexFunc(s.table.Indexes, func(index dynamoIndex) bool { return index.Name == name }); i >= 0 {
				return s.table.Indexes[i].label()
			}
			return tr("Base table")
		}).Label(tr("DynamoDB index")).Width(176).Height(24).FontSize(12).Disabled(p.drafted() || p.rows.results.loading)
		if keys := s.keys(); keys != nil {
			text, sort := fmt.Sprintf("PK: %s", keys.Partition.Name), tr("none")
			if keys.Sort != nil {
				sort = keys.Sort.Name
				text += fmt.Sprintf(" · SK: %s", sort)
			}
			about := trf("Partition key: %s; sort key: %s", keys.Partition.Name, sort)
			ui.Text(text).FontSize(11).Mono().Color(mutedInk).MaxWidth(256).Ellipsis().Hit(ui.ID(), about).Tooltip(about)
		}
		if index := s.chosenIndex(); index != nil && !index.whole() {
			ui.Row().Height(20).PadX(6).Radius(4).Border(1, amberStrong.WithAlpha(0.5)).Items(ui.Center).Shrink(0).Hit(ui.ID(), index.Projection).Tooltip(p.unwritable()).Children(func() {
				ui.Text(index.Projection).FontSize(10).Color(amberStrong)
			})
		}
	})
	if chosen != s.chosen {
		ui.After(func() {
			s.chosen = chosen
			p.order.set("{}")
			p.reader.close()
			p.apply()
		})
	}
}

// unwritable tells why the documents cannot be changed.
func (p *documentsPage) unwritable() string {
	if index := p.index.chosenIndex(); index != nil && !index.whole() {
		return trf("This %s index does not contain the complete item. Editing is disabled to prevent unprojected attributes from being overwritten.", index.Projection)
	}
	return ""
}

var itemsIcon = nodeIcon{&lucide.Table, amber400}

// isItems reports whether an object is a table of DynamoDB.
func (o *treeObject) isItems() bool { return o.TableType == "ITEMS" }

// declareItemsMenu is the menu of a table of DynamoDB, and reports whether the node is one.
func (s *sidebar) declareItemsMenu(row ui.Box, n *treeNode) bool {
	if n.kind != objectNode || !n.object.isItems() {
		return false
	}
	ui.ContextMenu(row, func(menu *ui.MenuItems) {
		if s.selected != n {
			s.selected = n
			ui.Canvas().RequestFrame()
		}
		menu.RowHeight(24)
		menu.FontSize(13)
		item := func(name string, icon gfx.Icon) ui.MenuItem { return menu.Item(tr(name)).Icon(icon) }
		s.pinItem(menu, n)
		if item("Copy Name", lucide.Copy).Keys(ui.Primary, "c").Clicked() {
			_ = app.SetClipboardText(n.copyName())
		}
		menu.Separator()
		if item("View Data", lucide.TableProperties).Clicked() {
			ui.After(func() { s.openData(n, false) })
		}
	})
	return true
}

// declareDynamo is the form of a connection to DynamoDB between the color and the notes.
func (d *connectionDialog) declareDynamo() {
	config, grid := &d.config, basicGrid
	grid.row(tr("Endpoint"), func() {
		ui.Row().FillWidth().Gap(16).Children(func() {
			ui.TextField(&config.Host, tr("Endpoint"), dynamoHost).Basis(0).Grow(2.11)
			d.number("port", "Port", &config.Port).Basis(0).Grow(1)
		})
	})
	d.declareUseTLS()
	grid.row(tr("Region"), func() { lineField(&config.Database, "Region", dynamoRegion) })
	grid.row(tr("Access Key ID"), func() { lineField(&config.Username, "Access Key ID", "") })
	grid.row(tr("Secret Access Key"), func() { d.secret(&config.Password, "Secret Access Key", "") })
	d.declareSavePassword()
	grid.row(tr("Session Token"), func() { d.secret(&config.ConnectionString, "Session Token", tr("Optional")) })
}

const (
	dynamoHost   = "dynamodb.us-east-1.amazonaws.com"
	dynamoRegion = "us-east-1"
)

// dynamoHosts are the addresses that tell which region they are of.
var dynamoHosts = regexp.MustCompile(`^dynamodb(?:-fips)?\.([a-z0-9-]+)\.(?:amazonaws\.com(?:\.cn)?|api\.aws)$`)

// completeDynamo gives the settings the form the core takes, and tells what is missing.
func (c *connectionConfig) completeDynamo() (problem string) {
	c.Database = firstText(strings.TrimSpace(c.Database), dynamoRegion)
	c.Username, c.Password = strings.TrimSpace(c.Username), strings.TrimSpace(c.Password)
	c.ConnectionString = strings.TrimSpace(c.ConnectionString)
	if c.Username == "" || c.Password == "" {
		return tr("DynamoDB requires an Access Key ID and Secret Access Key")
	}
	return ""
}
