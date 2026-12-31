package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

type transferMode string

const (
	copyKeys    transferMode = "copy"
	moveKeys    transferMode = "move"
	exportKeys  transferMode = "export"
	restoreKeys transferMode = "restore"
)

// redisTransferModes are what can be done with keys, as the menus have it.
var redisTransferModes = []struct {
	mode          transferMode
	title, action string
	icon          *gfx.Icon
}{
	{copyKeys, "Copy to database", "Copy", &lucide.CopyPlus},
	{moveKeys, "Move to database", "Move", &lucide.FolderInput},
	{exportKeys, "Export keys", "Export", &lucide.Download},
	{restoreKeys, "Restore backup", "Restore", &lucide.Upload},
}

const (
	redisTransferBytes = 64 << 20 // of a file
	redisTransferBatch = 64       // keys
	redisBackupFormat  = "dbx-redis-v1"
)

// redisTransfer copies keys to another database, writes them to a file or reads them from
// one (RedisTransferDialog.vue, redisTransfer.ts).
type redisTransfer struct {
	open    bool
	mode    transferMode
	keys    []string
	format  string // of a file: "backup", "json" or "csv"
	replace bool

	databases []redisDatabase
	target    string // "" until one is chosen
	loading   bool
	file      string
	entries   []redisBackupEntry
	failure   string

	run     *redisTransferRun // while it is under way
	summary *redisTransferSummary
}

// redisTransferRun is a transfer under way. The background counts, the interface stops it.
type redisTransferRun struct {
	stopped atomic.Bool
	count   atomic.Int64
}

type redisTransferSummary struct {
	applied, skipped, failed int
	details                  []string
	stopped                  bool
	failure                  string
}

type redisBackupEntry struct {
	Key     string `json:"key_raw"`
	Payload string `json:"payload"`
	TTL     int64  `json:"ttl_ms"`
}

func canonicalBase64(text string) bool {
	data, err := base64.StdEncoding.Strict().DecodeString(text)
	return err == nil && base64.StdEncoding.EncodeToString(data) == text
}

var errRedisBackup = errors.New("Invalid or duplicate entries. Choose a valid DBX Redis backup.")

// parseRedisBackup reads a file and checks all of it before a key is written. The server
// checks the payload itself.
func parseRedisBackup(data []byte) ([]redisBackupEntry, error) {
	var file struct {
		Format  string `json:"format"`
		Entries []struct {
			redisBackupEntry
			TTL *int64 `json:"ttl_ms"`
		} `json:"entries"`
	}
	if err := json.Unmarshal(data, &file); err != nil || file.Format != redisBackupFormat || len(file.Entries) == 0 {
		return nil, errRedisBackup
	}
	seen := map[string]bool{}
	entries := make([]redisBackupEntry, len(file.Entries))
	for i, entry := range file.Entries {
		if entry.TTL == nil || *entry.TTL != -1 && *entry.TTL <= 0 || seen[entry.Key] || len(entry.Payload) < 16 || !canonicalBase64(entry.Key) || !canonicalBase64(entry.Payload) {
			return nil, errRedisBackup
		}
		seen[entry.Key] = true
		entries[i] = redisBackupEntry{entry.Key, entry.Payload, *entry.TTL}
	}
	return entries, nil
}

// beginTransfer opens the dialog for keys, or for a file.
func (p *redisPage) beginTransfer(mode transferMode, keys []string) {
	if p.keys.busy() || mode != exportKeys && p.readOnly() || mode != restoreKeys && len(keys) == 0 {
		return
	}
	p.transfer = redisTransfer{open: true, mode: mode, keys: keys, format: "backup"}
	d := &p.transfer
	if !d.crosses() {
		return
	}
	d.loading = true
	w, own := p.workspace, redisPlaceOf(p.at)
	w.background.run(func() func() {
		databases, err := w.core.redisDatabases(own.ConnectionID)
		return func() {
			if !d.open || !d.loading {
				return
			}
			d.loading = false
			for _, database := range databases {
				if database.DB != own.DB {
					d.databases = append(d.databases, database)
				}
			}
			if err != nil {
				d.failure = err.Error()
			} else if len(d.databases) == 0 {
				d.failure = tr("No other database is available on this connection.")
			}
		}
	})
}

// stop ends a transfer whose tab was closed. What was written stays.
func (d *redisTransfer) stop() {
	if d.run != nil {
		d.run.stopped.Store(true)
		d.run = nil
	}
}

func (d *redisTransfer) crosses() bool { return d.mode == copyKeys || d.mode == moveKeys }

func (d *redisTransfer) count() int {
	if d.mode == restoreKeys {
		return len(d.entries)
	}
	return len(d.keys)
}

func (d *redisTransfer) ready() bool {
	return !d.loading && d.run == nil && d.summary == nil && d.count() > 0 && (!d.crosses() || d.target != "")
}

func (d *redisTransfer) pick(w *workspace) {
	paths, err := app.OpenFiles(app.OpenFileOptions{Title: "Restore backup", Filters: []app.FileFilter{{Name: "DBX Redis", Pattern: "*.dbxredis"}}})
	if err != nil || len(paths) == 0 {
		w.report(err)
		return
	}
	d.read(w, paths[0])
}

func (d *redisTransfer) read(w *workspace, path string) {
	d.file, d.entries, d.failure, d.loading = filepath.Base(path), nil, "", true
	w.background.run(func() func() {
		var entries []redisBackupEntry
		info, err := os.Stat(path)
		if err == nil && info.Size() > redisTransferBytes {
			err = errors.New("File exceeds 64 MiB. Select fewer keys.")
		}
		if err == nil {
			var data []byte
			if data, err = os.ReadFile(path); err == nil {
				entries, err = parseRedisBackup(data)
			}
		}
		return func() {
			if !d.open {
				return
			}
			d.loading, d.entries = false, entries
			if err != nil {
				d.failure = err.Error()
			}
		}
	})
}

// commands are what is sent, for the question about a production database.
func (d *redisTransfer) commands(p *redisPage) string {
	var lines []string
	end := ""
	if d.replace {
		end = " REPLACE"
	}
	for _, raw := range d.keys {
		key := rawArgument(raw)
		if d.mode == copyKeys {
			lines = append(lines, "COPY "+key+" "+key+" DB "+d.target+end)
		} else {
			lines = append(lines, "MOVE "+key+" "+d.target)
		}
	}
	for _, entry := range d.entries {
		lines = append(lines, fmt.Sprintf("RESTORE %s %d <%s>%s", rawArgument(entry.Key), max(entry.TTL, 0), redisSize(uint64(len(entry.Payload)/4*3)), end))
	}
	return p.selecting() + strings.Join(lines, "\n")
}

func (d *redisTransfer) start(p *redisPage) {
	if !d.ready() {
		return
	}
	w := p.workspace
	if d.mode == exportKeys {
		d.begin(p)
		return
	}
	// A copy writes to the other database alone, and a move to both.
	at := p.at
	if d.crosses() && (d.mode == copyKeys || !w.redisProduction(at)) {
		at.Database = d.target
	}
	commands := ""
	if w.redisProduction(at) {
		commands = d.commands(p)
	}
	w.guardRedis(at, fromRedisKeys, commands, func() { d.begin(p) }, nil)
}

func (d *redisTransfer) begin(p *redisPage) {
	run := &redisTransferRun{}
	d.run = run
	w, place, mode, keys, entries, format := p.workspace, redisPlaceOf(p.at), d.mode, d.keys, d.entries, d.format
	target, _ := strconv.Atoi(d.target)
	replace := d.replace
	w.background.run(func() func() {
		var file string
		summary := &redisTransferSummary{}
		switch mode {
		case exportKeys:
			file = w.core.exportRedis(place, keys, format, run, summary)
		case restoreKeys:
			for _, entry := range entries {
				action := map[string]any{"kind": "restore", "payload": entry.Payload, "ttl_ms": entry.TTL, "replace": replace}
				if run.stopped.Load() || !w.core.transferRedis(place, []string{entry.Key}, action, run, summary) {
					break
				}
			}
		default:
			action := map[string]any{"kind": string(mode), "target": target}
			if mode == copyKeys {
				action["replace"] = replace
			}
			for start := 0; start < len(keys); start += redisTransferBatch {
				if run.stopped.Load() || !w.core.transferRedis(place, keys[start:min(start+redisTransferBatch, len(keys))], action, run, summary) {
					break
				}
			}
		}
		summary.stopped = run.stopped.Load()
		return func() {
			if d.run != run {
				return
			}
			d.run = nil
			if file != "" && summary.failure == "" && !summary.stopped {
				d.keep(p, file, summary)
			}
			d.summary = summary
			if mode != exportKeys && (summary.applied > 0 || summary.failure != "") {
				w.redisTransferred(place, mode, target)
			}
		}
	})
	w.followTransfer(run, d)
}

// followTransfer paints how far a transfer is.
func (w *workspace) followTransfer(run *redisTransferRun, d *redisTransfer) {
	w.background.run(func() func() {
		time.Sleep(100 * time.Millisecond)
		return func() {
			if d.run == run {
				w.followTransfer(run, d)
			}
		}
	})
}

// redisTransferred reads the databases again that were written to.
func (w *workspace) redisTransferred(place redisPlace, mode transferMode, target int) {
	w.refreshRedisCounts(place.ConnectionID)
	for _, tab := range w.tabs {
		page, ok := tab.(*redisPage)
		if !ok || page.at.ConnectionID != place.ConnectionID || !page.asked || page.keys.busy() {
			continue
		}
		db := redisPlaceOf(page.at).DB
		if db == place.DB && mode != copyKeys || db == target && mode != restoreKeys {
			page.keys.load()
		}
	}
}

type redisTransferResult struct {
	Status  string `json:"status"`
	Message string `json:"message"`
	Payload string `json:"payload"`
	TTL     int64  `json:"ttl_ms"`
}

// transferRedis does something with some keys, and reports whether to go on.
func (core *coreSession) transferRedis(place redisPlace, keys []string, action map[string]any, run *redisTransferRun, summary *redisTransferSummary) bool {
	results, err := core.redisTransfer(place, keys, action)
	if err != nil {
		summary.failure = err.Error()
		return false
	}
	for i, result := range results {
		switch result.Status {
		case "applied":
			summary.applied++
		case "skipped":
			summary.skipped++
		default:
			summary.failed++
			if len(summary.details) < 10 {
				summary.details = append(summary.details, rawArgument(keys[i])+" · "+result.Message)
			}
		}
	}
	run.count.Add(int64(len(results)))
	return true
}

func (core *coreSession) redisTransfer(place redisPlace, keys []string, action map[string]any) (results []redisTransferResult, err error) {
	err = core.call("redis.transfer", struct {
		redisKeys
		Action map[string]any `json:"action"`
	}{redisKeys{place, keys}, action}, &results)
	if err == nil && len(results) != len(keys) {
		err = errors.New("Incomplete Redis transfer response")
	}
	return results, err
}

// exportRedis returns the text of a file with keys. Those that are gone are left out.
func (core *coreSession) exportRedis(place redisPlace, keys []string, format string, run *redisTransferRun, summary *redisTransferSummary) string {
	start, separator, end := "[", ",\n", "]"
	switch format {
	case "csv":
		start, separator, end = "key,type,ttl_seconds,value\r\n", "\r\n", ""
	case "backup":
		start, end = `{"format":"`+redisBackupFormat+`","entries":[`, "]}"
	}
	var file strings.Builder
	file.WriteString(start)
	records := 0
	for _, key := range keys {
		if run.stopped.Load() {
			return ""
		}
		record, err := core.redisRecord(redisKeyRef{place, key}, format, run)
		switch {
		case run.stopped.Load():
			return ""
		case err != nil:
			summary.failure = err.Error()
			return ""
		case record == "":
			summary.skipped++
		default:
			if records > 0 {
				file.WriteString(separator)
			}
			file.WriteString(record)
			records++
			if file.Len()+len(end) > redisTransferBytes {
				summary.failure = tr("Redis export exceeds 64 MiB")
				return ""
			}
		}
		run.count.Add(1)
	}
	if records == 0 {
		return ""
	}
	summary.applied = records
	file.WriteString(end)
	return file.String()
}

// redisRecord is a key as a part of a file, or "" when it is gone.
func (core *coreSession) redisRecord(ref redisKeyRef, format string, run *redisTransferRun) (string, error) {
	if format == "backup" {
		results, err := core.redisTransfer(ref.redisPlace, []string{ref.Key}, map[string]any{"kind": "dump"})
		if err != nil {
			return "", err
		}
		switch results[0].Status {
		case "skipped":
			return "", nil
		case "dumped":
			record, err := json.Marshal(redisBackupEntry{ref.Key, results[0].Payload, results[0].TTL})
			return string(record), err
		}
		return "", errors.New(firstText(results[0].Message, "Invalid DUMP response"))
	}
	var value redisValue
	err := core.call("redis.value", struct {
		redisKeyRef
		Limit int `json:"limit"`
	}{ref, redisTransferBytes}, &value)
	if err != nil {
		if keyMissing(err) {
			err = nil
		}
		return "", err
	}
	if value.TTL == unknownTTL || value.Type == "none" {
		return "", nil
	}
	if err := core.wholeRedisValue(ref, &value.Data, run); err != nil {
		return "", err
	}
	return value.record(format)
}

// wholeRedisValue reads all entries of a value that comes in parts.
func (core *coreSession) wholeRedisValue(ref redisKeyRef, data *valueData, run *redisTransferRun) error {
	switch data.Kind {
	case "hash", "set", "list", "zset", "stream":
	default:
		return nil
	}
	data.Items, data.Entries = nil, nil
	rows := valueRows{kind: data.Kind}
	seen := map[string]bool{} // a scan can meet an entry twice
	size := 0
	for cursor := ""; !run.stopped.Load(); {
		var part valuePart
		var err error
		if data.Kind == "stream" {
			part, err = core.entriesOfRedis(ref, cursor, false)
		} else {
			part, err = core.pageOfRedis(ref, data.Kind, firstText(cursor, "0"), "", false, keyExportPage)
		}
		if err != nil {
			return err
		}
		for _, item := range part.Items {
			if data.Kind == "hash" || data.Kind == "set" {
				id := rows.identity(&item)
				if seen[id] {
					continue
				}
				seen[id] = true
			}
			size += len(item.raw)
			data.Items = append(data.Items, item)
		}
		for _, entry := range part.Entries {
			for _, field := range entry.Fields {
				size += len(field.Field) + len(field.Value)
			}
			data.Entries = append(data.Entries, entry)
		}
		next := part.next()
		switch {
		case size > redisTransferBytes:
			return errors.New("Redis key exceeds 64 MiB")
		case len(data.Items)+len(data.Entries) > keyExportMost:
			return fmt.Errorf("Redis value has more than %d items", keyExportMost)
		case next == "":
			return nil
		case next == cursor && len(part.Items)+len(part.Entries) == 0:
			return errors.New("Redis collection cursor did not advance during export")
		}
		cursor = next
	}
	return nil
}

// record is the key as one line of a CSV file or one element of a JSON array.
func (value *redisValue) record(format string) (string, error) {
	data := &value.Data
	doc := func(value any) any {
		text, _ := json.Marshal(value) // of what was read as JSON
		doc, _ := readDoc(string(text))
		return plainBlobs(doc)
	}
	var content any
	switch data.Kind {
	case "string", "bitmap":
		if data.Truncated {
			return "", errors.New("Redis value exceeds the export limit")
		}
		content = data.Content.text()
	case "json":
		content = data.Value
	case "hyperloglog":
		if data.Count == nil {
			return "", errors.New("Redis cardinality unavailable")
		}
		content = doc(data.Count)
	case "stream":
		content = doc(append([]streamEntry{}, data.Entries...))
	case "hash", "list", "set", "zset":
		items := []any{}
		for _, item := range data.Items {
			items = append(items, doc(item.raw))
		}
		content = items
	default:
		return "", errors.New("Unsupported Redis type: " + value.Type)
	}
	compact := func(value any) string {
		text, _ := compactJSON(docJSON(value), 0)
		return text
	}
	if format == "json" {
		return compact(newDocMap("key", value.Display, "type", value.Type, "ttl", doc(value.TTL), "value", content)), nil
	}
	cell, ok := content.(string)
	if !ok {
		cell = compact(content)
	}
	return strings.Join([]string{csvField(value.Display), csvField(value.Type), csvNumber(strconv.FormatInt(value.TTL, 10)), csvField(cell)}, ","), nil
}

// plainBlobs writes the bytes that the core returns as text, wherever they are in a value.
func plainBlobs(value any) any {
	switch value := value.(type) {
	case []any:
		for i := range value {
			value[i] = plainBlobs(value[i])
		}
	case *docMap:
		raw, isBlob := value.values["raw_base64"].(string)
		if encoding, ok := value.values["encoding"].(string); isBlob && ok {
			return redisBlob{raw, encoding}.text()
		}
		for name, part := range value.values {
			value.values[name] = plainBlobs(part)
		}
	}
	return value
}

// keep asks for the file and writes it.
func (d *redisTransfer) keep(p *redisPage, text string, summary *redisTransferSummary) {
	extension, kind := d.format, strings.ToUpper(d.format)
	if d.format == "backup" {
		extension, kind = "dbxredis", "DBX Redis"
	}
	name := fmt.Sprintf("redis-db%d-%d.%s", redisPlaceOf(p.at).DB, time.Now().UnixMilli(), extension)
	path, ok := p.workspace.askForFile(app.SaveFileOptions{SuggestedName: name, DefaultExtension: extension, Filters: []app.FileFilter{{Name: kind, Pattern: "*." + extension}}})
	if !ok {
		summary.applied, summary.stopped = 0, true
		return
	}
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		summary.applied, summary.failure = 0, err.Error()
	}
}

func (d *redisTransfer) declare(p *redisPage) {
	if !d.open {
		return
	}
	title, action := "", ""
	for _, mode := range redisTransferModes {
		if mode.mode == d.mode {
			title, action = mode.title, mode.action
		}
	}
	started, cancelled := false, false
	dismissed, closed := dialog{name: "Transfer keys", title: tr(title), width: 476}.declare(func() {
		ui.Column().FillWidth().Gap(16).PadBottom(4).Children(func() {
			d.declarePlace(p)
			if len(d.keys) == 1 {
				ui.Text(rawArgument(d.keys[0])).FontSize(12).Mono().Color(ink).Ellipsis().EllipsisTooltip(true)
			}
			switch {
			case d.summary != nil:
				d.declareSummary()
			case d.run != nil:
				count := int(d.run.count.Load())
				ui.Column().FillWidth().Gap(8).Children(func() {
					ui.Row().FillWidth().Items(ui.Center).Children(func() {
						ui.Spinner().Size(16, 16)
						ui.Spacer()
						ui.Text(fmt.Sprintf("%d / %d", count, d.count())).FontSize(12).Color(ink)
					})
					ui.Progress(float32(count) / float32(max(d.count(), 1))).FillWidth().Height(6)
				})
			default:
				d.declareChoices(p)
			}
		})
	}, func() {
		ui.Spacer()
		switch {
		case d.summary != nil:
			cancelled = textButton("Done", primaryButton, nil).Clicked()
		case d.run != nil:
			if enabled(textButton("Stop", outlineButton, nil), !d.run.stopped.Load()).Clicked() {
				d.run.stopped.Store(true)
			}
		default:
			cancelled = textButton("Cancel", quietButton, nil).Clicked()
			kind := primaryButton
			if d.mode == moveKeys || d.replace {
				kind = dangerButton
			}
			started = enabled(textButton(action, kind, nil), d.ready()).Clicked()
		}
	})
	switch {
	case started:
		ui.After(func() { d.start(p) })
	case (cancelled || dismissed || closed) && d.run == nil:
		*d = redisTransfer{}
	}
}

func (d *redisTransfer) declarePlace(p *redisPage) {
	ui.Row().FillWidth().PadX(12).PadY(10).Gap(8).Items(ui.Center).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
		aliases := p.look().Aliases
		ui.Icon(lucide.Database).Size(16, 16).Shrink(0).Color(mutedInk)
		ui.Text(redisLabel(p.at.Database, aliases)).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis().Shrink(1).MinWidth(0)
		if d.target != "" {
			ui.Icon(lucide.ArrowRight).Size(14, 14).Shrink(0).Color(mutedInk)
			ui.Text(redisLabel(d.target, aliases)).FontSize(12).Weight(gfx.WeightMedium).Color(primaryInk).Ellipsis().Shrink(1).MinWidth(0)
		}
		ui.Spacer()
		note := trf("%d keys selected", len(d.keys))
		if d.mode == restoreKeys {
			note = "Destination"
		}
		ui.Text(tr(note)).FontSize(12).Shrink(0).Color(mutedInk)
	})
}

func (d *redisTransfer) declareSummary() {
	s := d.summary
	text := func(text string, tint gfx.Color) {
		ui.Wrap(text).FontSize(12).LineHeight(18).Color(tint).FillWidth().OverflowWrap(ui.OverflowWrapAnywhere)
	}
	outcome := "Completed"
	switch {
	case s.stopped:
		outcome = "Stopped"
	case s.failure != "" || s.failed > 0:
		outcome = "Incomplete"
	}
	ui.Text(tr(outcome)).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
	ui.Row().FillWidth().PadY(12).Radius(6).Border(1, hairline).Items(ui.Stretch).Children(func() {
		for i, part := range []struct {
			name  string
			count int
		}{{"Succeeded", s.applied}, {"Skipped", s.skipped}, {"Failed", s.failed}} {
			ui.KeyInt(i)
			if i > 0 {
				ui.Column().Width(1).Shrink(0).Background(hairline)
			}
			ui.Column().Basis(0).Grow(1).Gap(4).Items(ui.Center).Children(func() {
				tint := ink
				if i == 2 && part.count > 0 {
					tint = danger
				}
				ui.Text(strconv.Itoa(part.count)).FontSize(18).LineHeight(28).Weight(gfx.WeightSemibold).Color(tint)
				ui.Text(tr(part.name)).FontSize(12).Color(mutedInk)
			})
		}
	})
	if s.skipped > 0 {
		text(tr("Skipped keys were missing, expired or already present at the destination."), mutedInk)
	}
	if d.mode == exportKeys && s.applied == 0 {
		text(tr("No file was saved."), mutedInk)
	}
	if s.failure == "" && s.failed == 0 {
		return
	}
	ui.Scroll().FillWidth().MaxHeight(160).Children(func() {
		ui.Column().FillWidth().Gap(4).Children(func() {
			if s.failure != "" {
				text(s.failure, danger)
				if d.mode != exportKeys {
					text(tr("The last batch may have partially completed. Refresh and check the destination before retrying."), danger)
				}
			}
			for i, detail := range s.details {
				ui.KeyInt(i)
				text(detail, danger)
			}
		})
	})
}

func (d *redisTransfer) declareChoices(p *redisPage) {
	name := func(text string) { ui.Text(tr(text)).FontSize(12).Weight(gfx.WeightMedium).Color(ink) }
	if d.crosses() {
		ui.Column().FillWidth().Gap(8).Children(func() {
			name("Destination")
			var choices options
			for _, database := range d.databases {
				db := strconv.Itoa(database.DB)
				choices = append(choices, options{{db, redisLabel(db, p.look().Aliases)}}...)
			}
			target, box := choose("Destination", d.target, choices)
			enabled(box.FillWidth().Height(36).FontSize(12).Placeholder(tr(map[bool]string{true: "Loading databases…", false: "Choose database"}[d.loading])), len(d.databases) > 0)
			d.target = target
		})
	}
	hint := map[transferMode]string{
		copyKeys:    "Keep the source keys and their expiration times. Missing keys are skipped.",
		moveKeys:    "Moved keys are removed from the source. Existing destination keys and missing source keys are skipped.",
		exportKeys:  "Up to 64 MiB per file. Only DBX backups can be restored.",
		restoreKeys: "Only restore trusted files. Remaining TTL starts again at restore time. Completed writes are kept if stopped.",
	}[d.mode]
	switch d.mode {
	case exportKeys:
		ui.Column().FillWidth().Gap(8).Children(func() {
			for _, format := range []struct {
				id, name, hint string
				icon           *gfx.Icon
			}{
				{"backup", "DBX backup", "Restore types, binary values and remaining TTL with a compatible Redis server.", &lucide.FileArchive},
				{"json", "JSON", "An array of keys, types, TTLs and values for inspection.", &lucide.FileJson},
				{"csv", "CSV", "One key per row. Collections are written as JSON.", &lucide.FileSpreadsheet},
			} {
				ui.Key(format.id)
				d.declareFormat(format.id, format.name, format.hint, *format.icon)
			}
		})
	case restoreKeys:
		pick := ui.ButtonBase(tr("Select a .dbxredis file")).FillWidth().Height(36).PadX(16).Gap(8).Items(ui.Center).Radius(6).Border(1, hairline).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
		pick.Children(func() {
			ui.Icon(lucide.FolderOpen).Size(16, 16).Shrink(0).Color(ink)
			ui.Text(firstText(d.file, tr("Select a .dbxredis file"))).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis().Basis(0).Grow(1).MinWidth(0)
			if len(d.entries) > 0 {
				ui.Text(trf("%d keys", len(d.entries))).FontSize(14).Shrink(0).Color(mutedInk)
			}
		})
		if enabled(pick, !d.loading).Clicked() {
			ui.After(func() { d.pick(p.workspace) })
		}
	}
	if d.mode == copyKeys || d.mode == restoreKeys {
		ui.Row().FillWidth().Items(ui.Center).Children(func() {
			name("Existing keys")
			ui.Spacer()
			ui.Row().Pad(2).Radius(6).Background(muted).Children(func() {
				for _, choice := range []struct {
					name    string
					replace bool
				}{{"Skip", false}, {"Replace", true}} {
					button := ui.ButtonBase(tr(choice.name)).Height(28).PadX(12).Radius(4).Center().Focus(focusLook())
					tint, weight := mutedInk, gfx.WeightRegular
					if d.replace == choice.replace {
						button.Background(paper).Shadow(gfx.ShadowSM)
						tint, weight = ink, gfx.WeightMedium
					}
					button.Children(func() { ui.Text(tr(choice.name)).FontSize(12).Weight(weight).Color(tint) })
					if button.Clicked() {
						d.replace = choice.replace
						ui.Canvas().RequestFrame()
					}
				}
			})
		})
	}
	ui.Column().FillWidth().Gap(4).Children(func() {
		note := func(text string, tint gfx.Color) { ui.Wrap(text).FontSize(12).LineHeight(20).Color(tint).FillWidth() }
		note(tr(hint), mutedInk)
		if d.replace {
			note(tr("Matching keys in the destination will be overwritten. This cannot be undone."), danger)
		}
		if d.failure != "" {
			note(d.failure, danger)
		}
	})
}

func (d *redisTransfer) declareFormat(id, name, hint string, icon gfx.Icon) {
	chosen := d.format == id
	button := ui.ButtonBase(tr(name)).FillWidth().PadX(12).PadY(10).Gap(12).Items(ui.Center).Radius(6).Border(1, hairline).Hover(ui.Look{}.Background(accent.WithAlpha(accent.Alpha * 0.5))).Focus(focusLook())
	tint := mutedInk
	if chosen {
		tint = primaryInk
		button.Border(1, primaryInk).Background(primaryInk.WithAlpha(0.05))
	}
	button.Children(func() {
		ui.Icon(icon).Size(20, 20).Shrink(0).Color(tint)
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
			ui.Text(tr(name)).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
			ui.Wrap(tr(hint)).FontSize(12).LineHeight(20).Color(mutedInk).FillWidth()
		})
		if chosen {
			ui.Icon(lucide.Check).Size(16, 16).Shrink(0).Color(primaryInk)
		}
	})
	if button.Clicked() {
		d.format = id
		ui.Canvas().RequestFrame()
	}
}
