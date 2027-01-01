package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"
)

const (
	keysScanPage = 500
	keysScanMost = 50_000
)

// scanKeys reads all keys that begin with a prefix, with their values. They are of one state
// of the server.
func (core *coreSession) scanKeys(ctx context.Context, connectionID, prefix string, progress func(read int)) (keys []keySummary, revision string, err error) {
	return core.scanKeysUpTo(ctx, connectionID, prefix, keysScanMost, progress)
}

// scanKeysUpTo is scanKeys with the number of keys that are too many.
func (core *coreSession) scanKeysUpTo(ctx context.Context, connectionID, prefix string, most int, progress func(read int)) (keys []keySummary, revision string, err error) {
	more := ""
	for {
		fields := map[string]any{"prefix": prefix, "limit": keysScanPage, "includeValues": true}
		if more != "" {
			fields["continuation"] = more
		}
		if revision != "" {
			fields["revision"] = revision
		}
		var listing keyListing
		if err := core.keys("list", connectionID, fields, &listing); err != nil {
			return nil, "", err
		}
		keys = append(keys, listing.Keys...)
		if revision == "" {
			revision = given(listing.Revision)
		}
		if progress != nil {
			progress(len(keys))
		}
		more = given(listing.More)
		switch {
		case more == "", ctx.Err() != nil:
			return keys, revision, nil
		case len(keys) >= most:
			return nil, "", errors.New(trf("Safety limit reached: a scan reads at most %d keys.", most))
		}
	}
}

// name is the key as it is stored.
func (k *keySummary) name() *keyValue {
	if k.Bytes != nil {
		return k.Bytes
	}
	return utf8Value(k.Key)
}

// shown is the key as text. Bytes that are none keep their Base64.
func (v *keyValue) shown() string {
	if text, lossy, ok := v.readable(); ok && !lossy {
		return text
	}
	return "[base64:" + v.Data + "]"
}

// keyFileFormat is a kind of file that keys can be written to.
type keyFileFormat struct{ name, ending, kind string }

var keyFileFormats = []keyFileFormat{{"json", "json", "DBX etcd Bundle"}, {"csv", "csv", "CSV Table"}, {"markdown", "md", "Markdown"}}

// bundleEntry and keysBundle are a file of keys as the web client writes and reads it.
type bundleEntry struct {
	Key    *keyValue    `json:"key"`
	Value  *keyValue    `json:"value"`
	Facts  *bundleFacts `json:"metadata,omitempty"`
	Format string       `json:"formatHint,omitempty"`
}

type bundleFacts struct {
	Created  *string `json:"createRevision,omitempty"`
	Modified *string `json:"modRevision,omitempty"`
	Version  *string `json:"version,omitempty"`
	Lease    *string `json:"lease,omitempty"`
	Size     *uint64 `json:"valueSize,omitempty"`
}

type keysBundle struct {
	Format   string        `json:"format"`
	Version  int           `json:"version"`
	Exported string        `json:"exportedAt"`
	Revision *string       `json:"readRevision"`
	Prefix   string        `json:"prefix"`
	Scope    string        `json:"scopeKind,omitempty"` // key, prefix or selection
	Entries  []bundleEntry `json:"entries"`
}

func keysFile(keys []keySummary, format keyFileFormat, prefix, revision, scope string, now time.Time) ([]byte, error) {
	for i := range keys {
		if keys[i].Value == nil {
			return nil, errors.New(trf("Value data is unavailable for Key \"%s\". Update the etcd Agent, reconnect, and retry.", keys[i].name().shown()))
		}
	}
	if format.name == "json" {
		bundle := keysBundle{Format: "dbx-etcd-bundle", Version: 1, Exported: now.UTC().Format("2006-01-02T15:04:05.000Z"), Prefix: prefix, Scope: scope, Entries: make([]bundleEntry, len(keys))}
		if revision != "" {
			bundle.Revision = &revision
		}
		for i := range keys {
			key := &keys[i]
			bundle.Entries[i] = bundleEntry{key.name(), key.Value, &bundleFacts{key.Created, key.Modified, key.Version, key.Lease, key.Size}, keyFormat(key.Value)}
		}
		return json.MarshalIndent(bundle, "", "  ")
	}
	rows := make([][]string, 0, len(keys)+2)
	rows = append(rows, []string{"Key", "Value", "Value Encoding", "Revision", "Version", "Lease"})
	if format.name == "markdown" {
		rows = append(rows, strings.Fields("--- --- --- --- --- ---"))
	}
	for i := range keys {
		key := &keys[i]
		rows = append(rows, []string{key.name().shown(), key.Value.Data, key.Value.Encoding, given(key.Modified), given(key.Version), given(key.Lease)})
	}
	lines := make([]string, len(rows))
	for i, row := range rows {
		for at, cell := range row {
			if format.name == "csv" {
				if strings.ContainsAny(cell, "\",\r\n") {
					row[at] = `"` + strings.ReplaceAll(cell, `"`, `""`) + `"`
				}
			} else {
				row[at] = strings.NewReplacer("\\", "\\\\", "|", "\\|", "\r\n", "<br>", "\n", "<br>").Replace(cell)
			}
		}
		if lines[i] = strings.Join(row, ","); format.name == "markdown" {
			lines[i] = "| " + strings.Join(row, " | ") + " |"
		}
	}
	if format.name == "csv" {
		return []byte(strings.Join(lines, "\r\n")), nil
	}
	return []byte(strings.Join(lines, "\n")), nil
}

// saveKeys asks for a file and writes keys to it. read gets them, off the UI thread.
func (p *keysPage) saveKeys(format keyFileFormat, stem, prefix, scope string, read func() (keys []keySummary, revision string, err error)) {
	w := p.workspace
	now := time.Now()
	path, ok := w.askForFile(app.SaveFileOptions{
		SuggestedName: fmt.Sprintf("dbx-etcd-%s%d.%s", stem, now.UnixMilli(), format.ending), DefaultExtension: format.ending,
		Filters: []app.FileFilter{{Name: format.kind, Pattern: "*." + format.ending}},
	})
	if !ok {
		return
	}
	p.writing = true
	w.background.run(func() func() {
		keys, revision, err := read()
		var data []byte
		if err == nil {
			data, err = keysFile(keys, format, prefix, revision, scope, now)
		}
		if err == nil {
			err = os.WriteFile(path, data, 0o600)
		}
		return func() {
			if p.writing = false; err != nil {
				w.report(err)
				return
			}
			w.toaster.Show(trf("Exported %d keys", len(keys)), "", ui.ToastSuccess)
		}
	})
}

// saveAll writes every key of the server.
func (p *keysPage) saveAll(format keyFileFormat) {
	w, id := p.workspace, p.at.ConnectionID
	p.saveKeys(format, "", "", "prefix", func() ([]keySummary, string, error) {
		return w.core.scanKeys(context.Background(), id, "", nil)
	})
}

// savePicked writes the keys that are marked, as they are now.
func (p *keysPage) savePicked(format keyFileFormat) {
	w, id, picked := p.workspace, p.at.ConnectionID, p.pickedKeys()
	p.saveKeys(format, "selection-", "", "selection", func() ([]keySummary, string, error) {
		keys := make([]keySummary, 0, len(picked))
		for _, key := range picked {
			reply, err := w.core.readKey(id, key.Key, key.Bytes)
			if err != nil {
				return nil, "", err
			}
			if !reply.Found {
				return nil, "", errors.New(tr("Key not found") + ": " + key.Key)
			}
			if key.Value = reply.Value; reply.Facts != nil {
				key.keyFacts = *reply.Facts
			}
			keys = append(keys, key)
		}
		return keys, "", nil
	})
}

var notInStem = regexp.MustCompile(`[<>:"\\|?*\x00-\x1f\s]+`)

// keyFileStem is what a prefix adds to the name of a file.
func keyFileStem(path string) string {
	name := strings.Join(strings.FieldsFunc(path, func(r rune) bool { return r == '/' }), "-")
	name = strings.Trim(notInStem.ReplaceAllString(name, "-"), "-")
	if name == "" {
		return "root-"
	}
	letters := []rune(name)
	return string(letters[:min(len(letters), 80)]) + "-"
}

// saveBranch writes the keys in a folder, and the key with its name.
func (p *keysPage) saveBranch(path string) {
	w, id := p.workspace, p.at.ConnectionID
	inside := path
	if path != "" && path != "/" {
		inside = strings.TrimRight(path, "/") + "/"
	}
	p.saveKeys(keyFileFormats[0], keyFileStem(path), path, "prefix", func() ([]keySummary, string, error) {
		all, revision, err := w.core.scanKeys(context.Background(), id, path, nil)
		var keys []keySummary
		for _, key := range all { // /app is also how /apps begins
			if name := key.name().shown(); name == path || strings.HasPrefix(name, inside) {
				keys = append(keys, key)
			}
		}
		return keys, revision, err
	})
}
