package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const (
	keyExportMost = 100_000 // entries of one key
	keyExportPage = 1000
)

// unloaded reports whether the value has entries that were not read.
func (v *keyViewer) unloaded() bool {
	return v.rows.kind != "" && v.rows.next != "" || v.stream.next != ""
}

// copied is the value as text: the text itself, or its entries as JSON.
func (v *keyViewer) copied() string {
	data := &v.value.Data
	text := func(blob redisBlob) string { return displayText(blob.bytes()) }
	var items []any
	for _, item := range v.rows.entries() {
		switch data.Kind {
		case "list":
			items = append(items, text(item.Value))
		case "set":
			items = append(items, text(item.Member))
		case "hash":
			items = append(items, newDocMap("field", text(item.Field), "value", text(item.Value)))
		case "zset":
			items = append(items, newDocMap("score", item.Score, "member", text(item.Member)))
		}
	}
	switch data.Kind {
	case "string", "bitmap", "json":
		if data.Kind == "json" {
			return v.text.facts.in(jsonFormat)
		}
		if v.text.codec == noCodec {
			return printableText(displayText(v.text.facts.data))
		}
		return v.text.copied()
	case "stream":
		for _, entry := range v.stream.entries {
			fields := []any{}
			for _, field := range entry.Fields {
				fields = append(fields, newDocMap("field", field.Field, "value", field.Value))
			}
			items = append(items, newDocMap("id", entry.ID, "fields", fields))
		}
	}
	return docJSON(append([]any{}, items...))
}

// displayText is a value as it reads: text as it is, and other bytes with escapes.
func displayText(data []byte) string {
	if text := string(data); strings.ToValidUTF8(text, "") == text {
		return text
	}
	return displayBytes(data)
}

// insertStatements are the commands that make the key again from what was read, or false
// when it has bytes that are no text.
func (v *keyViewer) insertStatements() (string, bool) {
	data, key := &v.value.Data, rawArgument(v.raw)
	var lines, parts []string
	all := true
	add := func(blob redisBlob) {
		text, ok := blobText(blob)
		all = all && ok
		parts = append(parts, quotedArgument(text))
	}
	if v.rows.kind != "" && v.rows.total > uint64(len(v.rows.items)) {
		lines = append(lines, fmt.Sprintf("-- Note: Only %d of %d items included", len(v.rows.items), v.rows.total))
	}
	var expiries []string
	for _, item := range v.rows.items {
		switch data.Kind {
		case "list":
			add(item.Value)
		case "hash":
			add(item.Field)
			field := parts[len(parts)-1]
			add(item.Value)
			if item.TTL != nil && *item.TTL > 0 {
				expiries = append(expiries, fmt.Sprintf("HEXPIRE %s %d FIELDS 1 %s", key, *item.TTL, field))
			}
		case "zset":
			parts = append(parts, item.Score)
			add(item.Member)
		default:
			add(item.Member)
		}
	}
	switch command := map[string]string{"list": "RPUSH", "set": "SADD", "hash": "HSET", "zset": "ZADD"}[data.Kind]; {
	case command != "":
		lines = append(append(lines, command+" "+key+" "+strings.Join(parts, " ")), expiries...)
	case data.Kind == "string":
		add(data.Content)
		lines = append(lines, "SET "+key+" "+parts[0])
	case data.Kind == "json":
		lines = append(lines, "JSON.SET "+key+" $ "+quotedArgument(data.Value))
	case data.Kind == "stream":
		for _, entry := range v.stream.entries {
			line := "XADD " + key + " *"
			for _, field := range entry.Fields {
				line += " " + quotedArgument(field.Field) + " " + quotedArgument(field.Value)
			}
			lines = append(lines, line)
		}
	default:
		return "", false
	}
	if v.value.TTL > 0 {
		lines = append(lines, fmt.Sprintf("EXPIRE %s %d", key, v.value.TTL))
	}
	return strings.Join(lines, "\n"), all
}

// quotedArgument is redisArgument in quotes whatever it is, so that a value reads as one.
func quotedArgument(text string) string {
	argument := redisArgument([]byte(text))
	if !strings.HasPrefix(argument, `"`) {
		argument = `"` + argument + `"`
	}
	return argument
}

func (v *keyViewer) copyInsert() {
	w := v.page.workspace
	text, ok := v.insertStatements()
	if !ok {
		w.toast("Cannot generate insert statement for binary data")
		return
	}
	w.copyText(text)
}

// keyExport writes a key to a file, with what was read of it or all of it.
type keyExport struct {
	open    bool
	running bool
	loads   int
	csv     bool
	whole   bool
	count   int // the entries that were read so far
}

func (d *keyExport) begin() { *d = keyExport{open: true, loads: d.loads + 1, running: d.running} }

func (d *keyExport) loaded(v *keyViewer) (count int, total *uint64) {
	if v.rows.kind != "" {
		return len(v.rows.items), v.value.Data.Total
	}
	return len(v.stream.entries), v.value.Data.Total
}

func (d *keyExport) declare(v *keyViewer) {
	if !d.open {
		return
	}
	partial := v.unloaded()
	count, total := d.loaded(v)
	tooMany := total != nil && *total > keyExportMost
	cancelled, applied := false, false
	dismissed, closed := dialog{title: "Download key", width: 420}.declare(func() {
		ui.Column().FillWidth().Gap(12).PadY(8).Children(func() {
			keyField("Format", func() {
				format, box := choose("Format", map[bool]string{true: "csv", false: "json"}[d.csv], options{{"json", "JSON (structured)"}, {"csv", "CSV (flat table)"}})
				enabled(box.FillWidth().FontSize(12), !d.running)
				d.csv = format == "csv"
			})
			if partial {
				keyField("Scope", func() {
					scopes := options{{"loaded", fmt.Sprintf("Loaded items (%s)", grouped(count))}, {"full", "Full value"}}
					if tooMany {
						scopes = scopes[:1]
					}
					scope, box := choose("Scope", map[bool]string{true: "full", false: "loaded"}[d.whole], scopes)
					enabled(box.FillWidth().FontSize(12), !d.running)
					d.whole = scope == "full"
				})
				hint := fmt.Sprintf("Only the %s items loaded so far will be exported; more are not loaded yet. The file name is marked with loaded.", grouped(count))
				if total != nil {
					hint = fmt.Sprintf("Only the %s of %s items loaded so far will be exported, not the full value. The file name is marked with loaded.", grouped(count), grouped(int(*total)))
				}
				if d.whole {
					hint = fmt.Sprintf("Reads the whole value from the server page by page, up to %s items.", grouped(keyExportMost))
				}
				if tooMany {
					hint += fmt.Sprintf(" The full value is unavailable: this key has %s items, more than the %s-item limit.", grouped(int(*total)), grouped(keyExportMost))
				}
				if v.rows.search != nil {
					hint += " The export ignores the current search filter."
				}
				ui.Column().FillWidth().PadX(10).PadY(8).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.4)).Children(func() {
					ui.Wrap(hint).FontSize(12).LineHeight(18).Color(mutedInk).FillWidth()
				})
			}
		})
	}, func() {
		ui.Spacer()
		cancelled = textButton("Cancel", quietButton, nil).Clicked()
		label := "Download"
		if d.running && d.whole {
			label = fmt.Sprintf("Read %s items…", grouped(d.count))
		}
		applied = enabled(textButton(label, primaryButton, &lucide.Download), !d.running && !v.loading).Clicked()
	})
	switch {
	case applied:
		ui.After(func() { d.start(v) })
	case cancelled || dismissed || closed:
		if d.running {
			v.page.workspace.toast("Export cancelled")
		}
		*d = keyExport{loads: d.loads + 1}
	}
}

// start gathers what is written and then asks for the file.
func (d *keyExport) start(v *keyViewer) {
	whole := d.whole && v.unloaded()
	data := v.value.Data
	d.running, d.count = true, 0
	if !whole {
		if v.rows.kind != "" {
			data.Items = v.rows.items
		} else {
			data.Entries = v.stream.entries
		}
		d.write(v, data, !v.unloaded())
		return
	}
	data.Items, data.Entries = nil, nil
	d.gather(v, data, "", map[string]bool{})
}

var errKeyExportMost = errors.New("The full value has more than 100,000 items, so the export stopped. Export the loaded items instead.")

func (d *keyExport) gather(v *keyViewer, data valueData, cursor string, seen map[string]bool) {
	w, ref, load, descending, newest := v.page.workspace, v.ref(), d.loads, v.rows.descending, v.stream.newest
	w.background.run(func() func() {
		var part valuePart
		var err error
		if data.Kind == "stream" {
			part, err = w.core.entriesOfRedis(ref, cursor, newest)
		} else {
			part, err = w.core.pageOfRedis(ref, data.Kind, firstText(cursor, "0"), "", descending, keyExportPage)
		}
		return func() {
			if d.loads != load || !d.open {
				return
			}
			for _, item := range part.Items {
				// A scan can meet an entry twice.
				if id := v.rows.identity(&item); data.Kind != "hash" && data.Kind != "set" || !seen[id] {
					seen[id] = true
					data.Items = append(data.Items, item)
				}
			}
			data.Entries = append(data.Entries, part.Entries...)
			d.count = len(data.Items) + len(data.Entries)
			next := part.next()
			switch {
			case err != nil:
			case d.count > keyExportMost:
				err = errKeyExportMost
			case next != "" && next == cursor && len(part.Items)+len(part.Entries) == 0:
				err = errors.New("Redis collection cursor did not advance during export")
			}
			switch {
			case err != nil:
				d.running = false
				w.report(err)
			case next != "":
				d.gather(v, data, next, seen)
			default:
				data.Cursor, data.After = nil, nil
				d.write(v, data, true)
			}
		}
	})
}

var fileNameMarks = regexp.MustCompile(`[<>:"/\\|?*\x00-\x1f]+`)

func fileNamePart(name string, most int) string {
	runes := []rune(fileNameMarks.ReplaceAllString(name, "_"))
	return string(runes[:min(len(runes), most)])
}

func (d *keyExport) write(v *keyViewer, data valueData, complete bool) {
	w := v.page.workspace
	defer func() { d.running = false }()
	extension := "json"
	if d.csv {
		extension = "csv"
	}
	exported, total := len(data.Items)+len(data.Entries), data.Total
	suffix := ""
	if !complete {
		if suffix = fmt.Sprintf("-loaded-%d", exported); total != nil {
			suffix += fmt.Sprintf("-of-%d", *total)
		}
	}
	name := fmt.Sprintf("%s-db%d-%s%s", firstText(fileNamePart(w.connectionName(v.page.at.ConnectionID), 40), "redis"), redisPlaceOf(v.page.at).DB, fileNamePart(v.value.Display, 60), suffix)
	path, ok := w.askForFile(app.SaveFileOptions{SuggestedName: name + "." + extension, DefaultExtension: extension, Filters: []app.FileFilter{{Name: strings.ToUpper(extension), Pattern: "*." + extension}}})
	if !ok {
		return
	}
	text := data.csv()
	if !d.csv {
		scope := "loaded"
		if d.whole {
			scope = "full"
		}
		text = v.value.export(data, scope, complete, exported)
	}
	if w.writeFile(path, []byte(text), "Saved") {
		*d = keyExport{loads: d.loads + 1}
	}
}

func (w *workspace) writeFile(path string, data []byte, done string) bool {
	err := os.WriteFile(path, data, 0o600)
	if err != nil {
		w.report(err)
		return false
	}
	w.toast(done)
	return true
}

// saveWhole writes a string that is too large to be shown, as it is or as its JSON.
func (d *keyExport) saveWhole(v *keyViewer, asJSON bool) {
	w, ref, load := v.page.workspace, v.ref(), d.loads
	d.running = true
	name := fileNamePart(v.value.Display, 120)
	w.background.run(func() func() {
		var blob redisBlob
		err := w.core.call("redis.whole", ref, &blob)
		data, extension, kind := blob.bytes(), "txt", "Text file"
		if blob.Encoding == "binary" {
			extension, kind = "bin", "Redis value"
		}
		if asJSON && err == nil {
			extension, kind = "json", "JSON"
			detail := parseJSONDetail(string(data))
			if detail == nil || !isContainer(detail.value) {
				err = errors.New("The value does not contain a JSON object or array")
			} else {
				data = []byte(detail.formatted)
			}
		}
		return func() {
			if d.loads != load {
				return
			}
			d.running = false
			if err != nil {
				w.report(err)
				return
			}
			path, ok := w.askForFile(app.SaveFileOptions{SuggestedName: name + "." + extension, DefaultExtension: extension, Filters: []app.FileFilter{{Name: kind, Pattern: "*." + extension}}})
			if ok {
				w.writeFile(path, data, "Redis value downloaded")
			}
		}
	})
}

// export is the key as the JSON of the web client, with a word on what is missing.
func (value *redisValue) export(data valueData, scope string, complete bool, exported int) string {
	fields := []any{"kind", data.Kind}
	add := func(name string, value any) { fields = append(fields, name, value) }
	raw := func(value any) any {
		text, _ := json.Marshal(value) // of what was read as JSON
		doc, _ := readDoc(string(text))
		return doc
	}
	paged := true
	switch data.Kind {
	case "string", "bitmap":
		paged = false
		add("content", raw(data.Content))
		if data.Bytes != nil {
			add("total_bytes", raw(data.Bytes))
		}
	case "json":
		paged = false
		add("value", data.Value)
	case "stream":
		add("entries", raw(append([]streamEntry{}, data.Entries...)))
	default:
		items := []any{}
		for _, item := range data.Items {
			items = append(items, raw(item.raw))
		}
		add("items", items)
	}
	if data.Total != nil {
		add("total", raw(data.Total))
	}
	if data.Cursor != nil {
		add("scan_cursor", raw(data.Cursor))
	}
	if data.After != nil {
		add("next_cursor", *data.After)
	}
	all := newDocMap("key_display", value.Display, "key_raw", value.Raw, "ttl", raw(value.TTL), "redis_type", value.Type, "data", newDocMap(fields...))
	if paged {
		summary := newDocMap("scope", scope, "complete", complete, "exported", raw(exported))
		if data.Total != nil {
			summary.set("total", raw(data.Total))
		}
		all.set("export", summary)
	}
	return docJSON(all)
}

var csvFormula = regexp.MustCompile(`^[\t\r\n]|^\s*[=+@＝＋＠－-]`)
var csvPlainNumber = regexp.MustCompile(`(?i)^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$`)

// csvField is a field in quotes. What a spreadsheet would run as a formula gets a mark.
func csvField(text string) string {
	if csvFormula.MatchString(text) {
		text = "'" + text
	}
	return `"` + strings.ReplaceAll(text, `"`, `""`) + `"`
}

func csvNumber(text string) string {
	if csvPlainNumber.MatchString(text) {
		return `"` + text + `"`
	}
	return csvField(text)
}

func (data *valueData) csv() string {
	blob := func(blob redisBlob) string { return csvField(displayText(blob.bytes())) }
	var lines []string
	switch data.Kind {
	case "hash":
		lines = append(lines, "field,value")
	case "list":
		lines = append(lines, "index,value")
	case "zset":
		lines = append(lines, "member,score")
	case "stream":
		lines = append(lines, "id,fields")
	case "json":
		lines = append(lines, "value", csvField(data.Value))
	case "string", "bitmap":
		lines = append(lines, "value", blob(data.Content))
	default:
		lines = append(lines, "value")
	}
	for _, item := range data.Items {
		switch data.Kind {
		case "hash":
			lines = append(lines, blob(item.Field)+","+blob(item.Value))
		case "list":
			lines = append(lines, csvNumber(fmt.Sprint(item.Index))+","+blob(item.Value))
		case "zset":
			lines = append(lines, blob(item.Member)+","+csvNumber(item.Score))
		default:
			lines = append(lines, blob(item.Member))
		}
	}
	for _, entry := range data.Entries {
		fields, _ := json.Marshal(append([]streamField{}, entry.Fields...))
		lines = append(lines, csvField(entry.ID)+","+csvField(string(fields)))
	}
	return strings.Join(lines, "\r\n")
}
