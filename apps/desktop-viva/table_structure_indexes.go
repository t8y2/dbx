package main

import (
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The access methods of PostgreSQL, and the kinds of indexes of MySQL and of those that are
// like Oracle. The first is the usual one.
var (
	oracleIndexTypes = []string{"NORMAL", "BITMAP", "FUNCTION-BASED NORMAL", "FUNCTION-BASED DOMAIN", "DOMAIN", "CLUSTER"}

	indexTypes      = []string{"BTREE", "HASH", "GIST", "SPGIST", "GIN", "BRIN"}
	mysqlIndexTypes = []string{"BTREE", "HASH", "FULLTEXT", "SPATIAL", "RTREE"}
)

const (
	indexName = iota
	indexColumns
	indexUnique
	indexType
	indexIncluded
	indexFilter
	indexComment
	indexConcurrent
	indexActions
)

func indexTable() []structureColumn {
	return []structureColumn{
		indexName: {trIn("structureEditor.indexName", "Index"), 280, false}, indexColumns: {trIn("structureEditor.indexColumns", "Columns"), 180, false}, indexUnique: {"Unique", 60, true}, indexType: {"Type", 88, false},
		indexIncluded: {"Included", 124, false}, indexFilter: {trIn("structureEditor.filter", "Filter"), 144, false}, indexComment: {"Comment", 120, false},
		indexConcurrent: {"Concurrent", 84, true}, indexActions: {"Actions", 90, false},
	}
}

func (s *tableStructure) addIndex() {
	index := &indexDraft{Columns: []string{}, Included: []string{}, Opclasses: []*string{}, number: s.number()}
	index.ID = "new:" + strconv.Itoa(index.number)
	s.indexes = append(s.indexes, index)
	s.focus = index.number
}

func (s *tableStructure) dropIndex(index *indexDraft) {
	if index.Original == nil {
		s.indexes = slices.DeleteFunc(s.indexes, func(other *indexDraft) bool { return other == index })
		return
	}
	index.Dropped = !index.Dropped
}

// toggleColumn puts a column into an index, or takes it out. The operator class of each
// column stays with it.
func (s *tableStructure) toggleColumn(index *indexDraft, column string) {
	for len(index.Opclasses) < len(index.Columns) {
		index.Opclasses = append(index.Opclasses, nil)
	}
	if at := slices.Index(index.Columns, column); at >= 0 {
		index.Columns = slices.Delete(index.Columns, at, at+1)
		index.Opclasses = slices.Delete(index.Opclasses, at, at+1)
	} else {
		index.Columns, index.Opclasses = append(index.Columns, column), append(index.Opclasses, nil)
	}
	if !index.named && index.Name == "" {
		s.nameIndex(index)
	}
}

// nameIndex names an index after the table and its first column.
func (s *tableStructure) nameIndex(index *indexDraft) {
	if len(index.Columns) == 0 {
		return
	}
	var taken []string
	for _, other := range s.indexes {
		if other != index && !other.Dropped {
			taken = append(taken, strings.ToLower(strings.TrimSpace(other.Name)))
		}
	}
	if s.mysql() {
		index.Name = freeMysqlIndexName(index, taken)
	} else {
		index.Name = freeIndexName(s.page.object.Name, index.Columns[0], taken)
	}
}

// kindChanged names a new index of MySQL again, whose name begins with its kind.
func (s *tableStructure) kindChanged(index *indexDraft) {
	if s.mysql() && index.Original == nil && !index.named {
		s.nameIndex(index)
	}
}

const longestIndexName = 63

var notInIndexName = regexp.MustCompile(`[^a-zA-Z0-9]+`)

// freeIndexName is a name for an index on a column that no other index in taken has.
// The names are the web client's.
func freeIndexName(table, column string, taken []string) string {
	stem := ""
	for _, part := range []string{table, column} {
		if part = strings.Trim(notInIndexName.ReplaceAllString(part, "_"), "_"); part != "" {
			stem += strings.ToUpper(part) + "_"
		}
	}
	if stem == "" {
		return ""
	}
	fitted := func(text, end string) string {
		return strings.TrimRight(text[:min(len(text), longestIndexName-len(end))], "_") + end
	}
	name := fitted(stem, "_IDX")
	for i := 2; slices.Contains(taken, strings.ToLower(name)); i++ {
		name = fitted(fitted(stem, "_IDX"), "_"+strconv.Itoa(i))
	}
	return name
}

const longestMysqlName = 64

var notInMysqlName = regexp.MustCompile(`[^\p{L}\p{N}]+`)

// freeMysqlIndexName is a name for an index of MySQL, where only those of the same table
// must differ: the kind of the index and its first column, as the web client has it.
func freeMysqlIndexName(index *indexDraft, taken []string) string {
	kind := "idx"
	switch {
	case index.Type == "FULLTEXT":
		kind = "ft"
	case index.Type == "SPATIAL":
		kind = "sp"
	case index.Unique:
		kind = "uk"
	}
	column := strings.ToLower(strings.Trim(notInMysqlName.ReplaceAllString(index.Columns[0], "_"), "_"))
	if column == "" {
		column = "column_" + nameHash(index.Columns[0])
	}
	whole := []rune(kind + "_" + column)
	fitted := func(longest int) string {
		if len(whole) <= longest {
			return string(whole)
		}
		hash := "_" + nameHash(string(whole))
		return strings.TrimRight(string(whole[:longest-len(hash)]), "_") + hash
	}
	name := fitted(longestMysqlName)
	for i := 2; slices.Contains(taken, strings.ToLower(name)); i++ {
		end := "_" + strconv.Itoa(i)
		name = fitted(longestMysqlName-len(end)) + end
	}
	return name
}

// nameHash tells names apart that were cut at the same place.
func nameHash(name string) string {
	hash := uint32(2166136261)
	for _, unit := range utf16.Encode([]rune(name)) {
		hash = (hash ^ uint32(unit)) * 16777619
	}
	return fmt.Sprintf("%08x", hash)
}

func (s *tableStructure) declareIndexes() {
	search := strings.ToLower(strings.TrimSpace(s.search.Text()))
	shown := s.indexes
	if search != "" {
		shown = slices.DeleteFunc(slices.Clone(shown), func(index *indexDraft) bool {
			return !strings.Contains(strings.ToLower(strings.Join(append(slices.Clone(index.Columns), index.Name, index.Filter, index.Comment), "\n")), search)
		})
	}
	columns := indexTable()
	if s.page.tab.databaseType() == "sqlserver" {
		columns[indexType].width = 136 // its names are longer
	}
	s.declareTable(columns, 28, len(shown), func(i int, cell func(int) ui.Box) {
		s.declareIndex(shown[i], cell)
	})
}

func (s *tableStructure) declareIndex(index *indexDraft, cell func(int) ui.Box) {
	enabled := !index.Dropped && !index.Primary && !s.saving && !s.limits().noIndexing
	limits := s.limits()
	whole := enabled && limits.indexExtras
	name := func(part string) string { return part + strconv.Itoa(index.number) }
	color := keyInks[index.key()]
	s.structureRow(index.number, noKey, index.Dropped).Children(func() {
		cell(indexName).Gap(4).Children(func() {
			ui.Icon(KeyRound).Size(14, 14).Color(color)
			if index.Primary {
				ui.Text(index.Name).FontSize(11).Weight(gfx.WeightSemibold).Color(color).Ellipsis().MarginLeft(9)
				return
			}
			field := structureField(&index.Name, trIn("structureEditor.indexName", "Index"), "", enabled).Color(color).Weight(gfx.WeightSemibold)
			if s.focus == index.number {
				field.AutoFocus()
			}
			if field.State().Focused && s.focus == index.number {
				s.focus = 0
			}
			if field.Changed() {
				index.named = true
			}
			if structureIcon(tr("Regenerate index name"), lucide.RefreshCw, enabled && len(index.Columns) > 0).Clicked() {
				s.nameIndex(index)
				index.named = index.Original != nil
			}
		})
		cell(indexColumns).Children(func() {
			if !enabled {
				structureText(strings.Join(index.Columns, ", "))
				return
			}
			s.declarePicker(name("columns"), trIn("structureEditor.indexColumns", "Columns"), index.Columns, func(column string) { s.toggleColumn(index, column) })
		})
		cell(indexUnique).Justify(ui.Center).Children(func() {
			if structureCheck(&index.Unique, "Unique", enabled) {
				s.kindChanged(index)
			}
		})
		cell(indexType).PadX(4).Children(func() {
			kind := index.Type
			if kind == "" {
				kind = limits.indexTypes[0]
			}
			s.structureChoice(name("type"), "Type", kind, "", 1, ink, enabled && len(limits.indexTypes) > 1, ui.PopoverSpec{Width: 140, Align: ui.Start, Padding: 4}, func() {
				for i, option := range limits.indexTypes {
					ui.KeyInt(i)
					if s.lists.listItem(tr(option), ink, option == kind) {
						index.Type = option
						s.kindChanged(index)
					}
				}
			})
		})
		cell(indexIncluded).Children(func() {
			if !whole {
				structureText(strings.Join(index.Included, ", "))
				return
			}
			s.declarePicker(name("included"), "Included", index.Included, func(column string) {
				if at := slices.Index(index.Included, column); at >= 0 {
					index.Included = slices.Delete(index.Included, at, at+1)
				} else {
					index.Included = append(index.Included, column)
				}
			})
		})
		cell(indexFilter).Children(func() {
			structureField(&index.Filter, trIn("structureEditor.filter", "Filter"), "", enabled && limits.indexFilter).Mono()
		})
		cell(indexComment).Children(func() { structureField(&index.Comment, "Comment", "", enabled && limits.comments) })
		cell(indexConcurrent).Justify(ui.Center).Children(func() {
			if !limits.concurrent {
				structureText("—")
				return
			}
			structureCheck(&index.Concurrently, "Concurrent", enabled && index.Original == nil && !s.was.Partitioned)
		})
		cell(indexActions).Children(func() {
			if index.Primary {
				ui.Row().Height(20).PadX(8).Radius(10).Border(1, hairline).Items(ui.Center).Children(func() {
					ui.Text(tr("Primary")).FontSize(12).Weight(gfx.WeightMedium)
				})
				return
			}
			label, icon := "Drop", lucide.Trash2
			switch {
			case index.Original == nil:
				label, icon = "Remove", lucide.X
			case index.Dropped:
				label = trIn("structureEditor.restore", "Restore")
			}
			if s.rowCommand(label, icon).Clicked() {
				ui.After(func() { s.dropIndex(index) })
			}
		})
	})
}

// rowCommand is a button of a row with a word.
func (s *tableStructure) rowCommand(label string, icon gfx.Icon) ui.Box {
	return ui.ButtonBase(tr(label)).Height(structureControl).Shrink(0).PadX(8).Gap(4).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(accent)).Disabled(s.saving).Children(func() {
		ui.Icon(icon).Size(14, 14).Color(ink)
		ui.Text(tr(label)).FontSize(11).Weight(gfx.WeightMedium)
	})
}

func structureText(text string) {
	ui.Text(text).FontSize(11).Color(mutedInk).Ellipsis()
}

// declarePicker is a cell with a list of the columns of the table, of which any number is
// chosen. The chosen ones are first and numbered.
func (s *tableStructure) declarePicker(name, label string, chosen []string, toggle func(column string)) {
	s.structureChoice(name, label, strings.Join(chosen, ", "), "Select columns...", len(chosen), ink, true, ui.PopoverSpec{Width: 360, Align: ui.Start, NoPadding: true}, func() {
		toggled := ""
		ui.Column().FillWidth().Children(func() {
			ui.Column().FillWidth().Pad(10).Gap(8).Children(func() {
				ui.TextField(&s.lists.query, tr("Search columns..."), tr("Search columns...")).Icon(lucide.Search).FillWidth().Height(32).FontSize(12).AutoFocus()
				ui.Row().FillWidth().Children(func() {
					ui.Text(trf("%d columns selected", len(chosen))).FontSize(11).Color(mutedInk).Basis(0).Grow(1)
					ui.Text(tr("Type")).FontSize(11).Color(mutedInk)
				})
			})
			rule()
			search := strings.ToLower(strings.TrimSpace(s.lists.query.Text()))
			types := map[string]string{}
			var others []string
			for _, c := range s.columns {
				if types[c.Name] = c.DataType; c.Name != "" && !c.Dropped && !slices.Contains(chosen, c.Name) {
					others = append(others, c.Name)
				}
			}
			slices.SortFunc(others, func(a, b string) int { return strings.Compare(strings.ToLower(a), strings.ToLower(b)) })
			ui.Scroll().FillWidth().MaxHeight(300).Children(func() {
				ui.Column().FillWidth().Pad(4).Children(func() {
					shown := 0
					for i, column := range append(slices.Clone(chosen), others...) {
						if !strings.Contains(strings.ToLower(column+"\n"+types[column]), search) {
							continue
						}
						shown++
						ui.Key(column)
						if structureOption(column, types[column], i, i < len(chosen)) {
							toggled = column
						}
					}
					if shown == 0 {
						ui.Row().FillWidth().PadY(28).Justify(ui.Center).Children(func() { ui.Text(tr("No matching columns")).FontSize(12).Color(mutedInk) })
					}
				})
			})
		})
		if toggled != "" {
			toggle(toggled)
			ui.Canvas().RequestFrame()
		}
	})
}

// structureOption is a column in the list of a picker, at place i among the chosen.
func structureOption(column, dataType string, i int, chosen bool) bool {
	option := ui.ButtonBase(column).FillWidth().Height(32).PadX(8).Gap(6).Radius(4).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(accent.WithAlpha(accent.Alpha * 0.8)))
	place, weight := "", gfx.WeightRegular
	if chosen {
		option.Background(accent.WithAlpha(accent.Alpha * 0.5))
		place, weight = strconv.Itoa(i+1), gfx.WeightMedium
	}
	clicked := option.Clicked()
	option.Children(func() {
		checked := chosen
		if ui.Checkbox(&checked, column).Size(14, 14).Changed() {
			clicked = true
		}
		ui.Row().Width(20).Justify(ui.Center).Children(func() { ui.Text(place).FontSize(10).Weight(gfx.WeightMedium).Color(mutedInk) })
		ui.Text(column).FontSize(12).Weight(weight).Ellipsis().Basis(0).Grow(1)
		ui.Text(dataType).FontSize(10).Color(structureInk(dataType)).MaxWidth(112).Ellipsis()
	})
	return clicked
}
