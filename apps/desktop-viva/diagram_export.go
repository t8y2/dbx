package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/png"
	"os"
	"regexp"
	"strings"
	"time"
	"unicode"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// diagramFormats are the files a diagram is written to, with their extensions.
var diagramFormats = []struct{ name, extension, kind string }{
	{"Export SVG", "svg", "table-structure"}, {"Export PNG", "png", "table-structure"}, {"Export JSON", "json", "diagram"}, {"Export DBML", "dbml", "schema"}, {"Export Mermaid", "mmd", "er"},
}

func (d *schemaDiagram) export(w *workspace, canvas *gfx.Canvas, format int) {
	kind := diagramFormats[format]
	if d.engineering && kind.kind == "table-structure" {
		kind.kind = "engineering-er"
	}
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
	var picture *image.RGBA
	switch kind.extension {
	case "png":
		if err == nil {
			picture, err = d.picture(canvas)
		}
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
		data := []byte(text)
		if err == nil && picture != nil {
			var file bytes.Buffer
			err = png.Encode(&file, picture)
			data = file.Bytes()
		}
		if err == nil {
			err = os.WriteFile(path, data, 0o600)
		}
		return func() {
			if err != nil {
				w.toaster.Show(trf("Failed to export %s: %v", tr(kind.name), err), "", ui.ToastError)
				return
			}
			w.toaster.Show(trf("%s exported", tr(kind.name)), "", ui.ToastSuccess)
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
	known := func(table *diagramTable) bool { return table.waits == nil || !table.waits.New } // to the snapshot
	for _, i := range d.shown {
		if !known(&d.tables[i]) {
			continue
		}
		request.Tables = append(request.Tables, [2]*string{schema(&d.tables[i]), &d.tables[i].Name})
	}
	for _, r := range d.relations {
		from, to := d.table(r.From), d.table(r.To)
		if !known(from) || !known(to) {
			continue
		}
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
	at, mode := d.place.at, "table"
	if d.engineering {
		mode = "engineering"
	}
	data, err := json.MarshalIndent(object{
		"meta": object{
			"connectionName": w.connectionName(at.ConnectionID), "database": at.Database, "schema": strings.Join(d.schemas, ","), "mode": mode,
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

// refers reports whether a column is in a foreign key.
func (t *diagramTable) refers(column string) bool {
	for _, key := range t.ForeignKeys {
		if key.Column == column {
			return true
		}
	}
	return false
}

func moreFields(count int) string { return trf("Show %d more fields", count) }
