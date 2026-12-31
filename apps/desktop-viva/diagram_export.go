package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/diagram"
)

// diagramFormats are the files a diagram is written to, with their extensions.
var diagramFormats = []struct{ name, extension, kind string }{
	{"Export SVG", "svg", "table-structure"}, {"Export JSON", "json", "diagram"}, {"Export DBML", "dbml", "schema"}, {"Export Mermaid", "mmd", "er"},
}

func (d *schemaDiagram) export(w *workspace, format int) {
	kind := diagramFormats[format]
	name := []string{"dbx"}
	for _, part := range []string{w.connectionName(d.place.at.ConnectionID), d.place.at.Database} {
		part = strings.Trim(strings.Map(func(r rune) rune {
			if unicode.IsLetter(r) || unicode.IsNumber(r) || strings.ContainsRune("._-", r) {
				return r
			}
			return '-'
		}, part), "-")
		if part != "" {
			name = append(name, part)
		}
	}
	path, err := app.SaveFile(app.SaveFileOptions{
		SuggestedName: strings.Join(append(name, kind.kind), "-") + "." + kind.extension, DefaultExtension: kind.extension,
		Filters: []app.FileFilter{{Name: strings.TrimPrefix(kind.name, "Export "), Pattern: "*." + kind.extension}},
	})
	if errors.Is(err, app.ErrCanceled) {
		return
	}
	text := ""
	switch kind.extension {
	case "svg":
		text = d.svg()
	case "json":
		text = d.json(w, time.Now())
	case "mmd":
		text = d.mermaid()
	}
	request := d.dbmlRequest()
	w.background.run(func() func() {
		if err == nil && kind.extension == "dbml" {
			err = w.core.call("diagram.dbml", request, &text)
		}
		if err == nil {
			err = os.WriteFile(path, []byte(text), 0o600)
		}
		return func() {
			if err != nil {
				w.toaster.Show(fmt.Sprintf("Failed to export %s: %v", kind.name, err), "", ui.ToastError)
				return
			}
			w.toaster.Show(kind.name+" exported", "", ui.ToastSuccess)
		}
	})
}

type dbmlRequest struct {
	Snapshot  json.RawMessage `json:"snapshot"`
	Tables    [][2]*string    `json:"tables"`
	Relations []dbmlRelation  `json:"relations"`
}

type dbmlRelation struct {
	From    diagramField `json:"from"`
	To      diagramField `json:"to"`
	FromOne bool         `json:"from_one"`
	ToOne   bool         `json:"to_one"`
}

func (d *schemaDiagram) dbmlRequest() dbmlRequest {
	request := dbmlRequest{Snapshot: d.snapshot, Tables: [][2]*string{}, Relations: []dbmlRelation{}}
	schema := func(table *diagramTable) *string {
		if table.Schema == "" {
			return nil
		}
		return &table.Schema
	}
	for _, i := range d.shown {
		request.Tables = append(request.Tables, [2]*string{schema(&d.tables[i]), &d.tables[i].Name})
	}
	for _, r := range d.relations {
		from, to := d.table(r.From), d.table(r.To)
		request.Relations = append(request.Relations, dbmlRelation{
			From: diagramField{schema(from), from.Name, r.FromColumn}, To: diagramField{schema(to), to.Name, r.ToColumn}, FromOne: r.FromOne, ToOne: r.ToOne,
		})
	}
	return request
}

// json is the snapshot of buildDiagramJson in the web client.
func (d *schemaDiagram) json(w *workspace, now time.Time) string {
	type object = map[string]any
	kinds := []string{"foreign-key", "custom", "inferred"}
	relation := func(r diagramRelation) object {
		return object{
			"id": strings.ReplaceAll(r.ends(), "\x00", ":"), "name": r.Name, "kind": kinds[r.kind], "sourceTable": r.From, "sourceColumn": r.FromColumn,
			"targetTable": r.To, "targetColumn": r.ToColumn, "sourceCardinality": oneOrMany(r.FromOne), "targetCardinality": oneOrMany(r.ToOne),
		}
	}
	tables, relations, modeled, layers, places := []object{}, []object{}, []object{}, []object{}, object{}
	for _, i := range d.shown {
		table := &d.tables[i]
		columns, keys := []object{}, []object{}
		for _, c := range table.Columns {
			columns = append(columns, object{"name": c.Name, "dataType": c.DataType, "nullable": c.Nullable, "primaryKey": c.Key})
		}
		for _, key := range table.ForeignKeys {
			keys = append(keys, object{"name": key.Name, "column": key.Column, "refTable": key.RefTable, "refColumn": key.RefColumn})
		}
		tables = append(tables, object{"name": table.Name, "schema": table.Schema, "columns": columns, "foreignKeys": keys})
		places[table.id] = object{"x": d.Places[table.id].X, "y": d.Places[table.id].Y}
	}
	for _, r := range d.relations {
		relations = append(relations, relation(r))
	}
	for _, r := range d.Modeled {
		modeled = append(modeled, relation(r))
	}
	for i, layer := range d.Layers {
		frame, _ := d.frame(i)
		layers = append(layers, object{
			"name": layer.Name, "color": layerColors[layer.Color%len(layerColors)], "tableNames": append([]string{}, layer.Tables...), "visible": !layer.Hidden,
			"position": object{"x": frame.X, "y": frame.Y}, "width": frame.Width, "height": frame.Height,
		})
	}
	at := d.at()
	data, err := json.MarshalIndent(object{
		"meta": object{
			"connectionName": w.connectionName(at.ConnectionID), "database": at.Database, "schema": at.Schema, "mode": "table",
			"exportedAt": now.UTC().Format("2006-01-02T15:04:05.000Z"),
		},
		"tables": tables, "relationships": relations, "positions": places, "layers": layers, "customRelationships": modeled,
	}, "", "  ")
	if err != nil {
		return err.Error()
	}
	return string(data) + "\n"
}

var notMermaid = regexp.MustCompile(`[^A-Za-z0-9_]`)

func (d *schemaDiagram) mermaid() string {
	word := func(name string) string {
		if name = notMermaid.ReplaceAllString(name, "_"); name == "" {
			return "entity"
		}
		return name
	}
	note := func(text string) string { return strings.Join(strings.Fields(strings.ReplaceAll(text, `"`, "'")), " ") }
	var b strings.Builder
	b.WriteString("erDiagram\n")
	for _, i := range d.shown {
		table := &d.tables[i]
		if table.Comment != "" {
			fmt.Fprintf(&b, "  %%%% %s: %s\n", note(table.id), note(table.Comment))
		}
		fmt.Fprintf(&b, "  %s {\n", word(table.id))
		for _, c := range table.Columns {
			kind := notMermaid.ReplaceAllString(strings.Join(strings.Fields(c.DataType), "_"), "")
			if kind == "" {
				kind = "unknown"
			}
			fmt.Fprintf(&b, "    %s %s", kind, word(c.Name))
			if c.Key {
				b.WriteString(" PK")
			}
			if c.Comment != "" {
				fmt.Fprintf(&b, " %q", note(c.Comment))
			}
			b.WriteByte('\n')
		}
		b.WriteString("  }\n")
	}
	for _, r := range d.relations {
		line := map[[2]bool]string{{true, true}: "||--||", {true, false}: "||--o{", {false, true}: "}o--||", {false, false}: "}o--o{"}[[2]bool{r.FromOne, r.ToOne}]
		fmt.Fprintf(&b, "  %s %s %s : \"%s\"\n", word(r.From), line, word(r.To), note(r.FromColumn+" -> "+r.ToColumn))
	}
	return b.String()
}

// svg draws the diagram in the light colors of buildTableDiagramSvg in the web client.
func (d *schemaDiagram) svg() string {
	var width, height float32
	for _, node := range d.nodes {
		width, height = max(width, node.Bounds.X+node.Bounds.Width), max(height, node.Bounds.Y+node.Bounds.Height)
	}
	width, height = width+diagramMargin, height+diagramMargin
	n := func(v float32) string { return strconv.FormatFloat(float64(v), 'f', -1, 32) }
	var b strings.Builder
	text := func(s string, x, y, size float32, more string) {
		if !strings.Contains(more, "fill=") {
			more += ` fill="#18181b"`
		}
		fmt.Fprintf(&b, `<text x="%s" y="%s" font-size="%s" dominant-baseline="middle" %s>%s</text>`, n(x), n(y), n(size), more, html.EscapeString(s))
	}
	const mono, quiet = ` font-family="Menlo, Consolas, monospace"`, ` fill="#71717a"`
	fmt.Fprintf(&b, `<svg xmlns="http://www.w3.org/2000/svg" width="%s" height="%s" viewBox="0 0 %s %s" font-family="Inter, system-ui, sans-serif"><rect width="100%%" height="100%%" fill="#fafafa"/>`,
		n(width), n(height), n(width), n(height))
	for i, layer := range d.Layers {
		frame, ok := d.frame(i)
		if !ok {
			continue
		}
		color := layerColors[layer.Color%len(layerColors)]
		fmt.Fprintf(&b, `<rect x="%s" y="%s" width="%s" height="%s" rx="8" fill="%s" fill-opacity="0.08" stroke="%s" stroke-opacity="0.55" stroke-width="1.5"/>`,
			n(frame.X), n(frame.Y), n(frame.Width), n(frame.Height), color, color)
		text(layer.Name, frame.X+12, frame.Y+18, 12, `font-weight="600" fill="`+color+`"`)
	}
	for i, r := range d.relations {
		points := diagram.Route(d.nodes, d.edges, i)
		var path strings.Builder
		for j, p := range points {
			fmt.Fprintf(&path, "%c %s %s ", "ML"[min(j, 1)], n(p.X), n(p.Y))
		}
		dashes := ""
		if d.edges[i].Dashed {
			dashes = ` stroke-dasharray="5,5"`
		}
		fmt.Fprintf(&b, `<path d="%s" fill="none" stroke="#2563eb" stroke-opacity="0.58" stroke-width="1.6"%s><title>%s</title></path>`,
			strings.TrimSpace(path.String()), dashes, html.EscapeString(fmt.Sprintf("%s.%s -> %s.%s", r.From, r.FromColumn, r.To, r.ToColumn)))
		for at, one := range map[gfx.Point]bool{diagram.Along(points, 0.18): r.FromOne, diagram.Along(points, 0.82): r.ToOne} {
			text(oneOrMany(one), at.X, at.Y, 11, `font-weight="700" text-anchor="middle"`)
		}
	}
	for i, node := range d.nodes {
		table, r := &d.tables[d.shown[i]], node.Bounds
		fmt.Fprintf(&b, `<g transform="translate(%s %s)"><rect width="%d" height="%s" rx="6" fill="#ffffff" stroke="#d4d4d8"/><rect width="%d" height="%d" rx="6" fill="#f4f4f5"/><path d="M 0 %d H %d" stroke="#e4e4e7"/>`,
			n(r.X), n(r.Y), tableWidth, n(r.Height), tableWidth, cardHead, cardHead, tableWidth)
		text(table.id, 36, cardHead/2, 13, `font-weight="600"`)
		text(strconv.Itoa(len(table.Columns)), tableWidth-18, cardHead/2, 10, `text-anchor="end"`+quiet)
		y := float32(cardHead)
		if table.Comment != "" {
			text(table.Comment, 36, y+cardComment/2, 9, quiet)
			y += cardComment
		}
		visible := d.visibleColumns(table)
		for _, c := range table.Columns[:visible] {
			fmt.Fprintf(&b, `<path d="M 0 %s H %d" stroke="#f0f0f1"/>`, n(y), tableWidth)
			switch {
			case c.Key:
				text("PK", 14, y+cardRow/2, 9, `font-weight="700" fill="#d97706"`)
			case table.refers(c.Name):
				text("FK", 14, y+cardRow/2, 9, `font-weight="700" fill="#2563eb"`)
			}
			text(c.Name, 38, y+cardRow/2, 11, mono)
			text(c.DataType, tableWidth-12, y+cardRow/2, 10, `text-anchor="end"`+quiet)
			if y += cardRow; c.Comment != "" {
				text(c.Comment, 38, y+cardComment/2, 9, quiet)
				y += cardComment
			}
		}
		if more := len(table.Columns) - visible; more > 0 {
			text(moreFields(more), tableWidth/2, y+cardRow/2, 10, `text-anchor="middle"`+quiet)
		}
		b.WriteString("</g>")
	}
	b.WriteString("</svg>")
	return b.String()
}

// refers reports whether a column is in a foreign key.
func (t *diagramTable) refers(column string) bool {
	for _, key := range t.ForeignKeys {
		if key.Column == column {
			return true
		}
	}
	return false
}

func moreFields(count int) string { return fmt.Sprintf("Show %d more fields", count) }
