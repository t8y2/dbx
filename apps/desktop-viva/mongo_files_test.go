package main

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Documents of every type go to each kind of file and dump and come back the same.
func TestMongoFilesAndDumps(t *testing.T) {
	library, file := os.Getenv("DBX_VIVA_LIBRARY"), os.Getenv("DBX_VIVA_MONGO")
	if library == "" || file == "" {
		t.Skip("DBX_VIVA_LIBRARY or DBX_VIVA_MONGO is not set")
	}
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	connections, summaries, err := parseConnections(data)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	core, err := openCore(library, sessionOptions{StateDir: dir, OwnDir: dir, Connections: connections})
	if err != nil {
		t.Fatal(err)
	}
	defer core.close()
	id, from, to := summaries[0].ID, fmt.Sprintf("from_%d", time.Now().UnixNano()), fmt.Sprintf("to_%d", time.Now().UnixNano())
	defer func() {
		for _, database := range []string{from, to} {
			_ = core.call("mongo.change", mongoChange{target: target{ConnectionID: id, Database: database}, Action: "dropDatabase"}, new(any))
		}
	}()
	run := func(ctx context.Context, state taskState, method string, params map[string]any) {
		t.Helper()
		params["connectionId"], params["importId"], params["exportId"], params["taskId"] = id, "", "", "" // the core names them
		news := followTask(ctx, core.call, method, params, func([]any) {})
		if news.State != state {
			t.Fatalf("%s of %v ends as %v: %s", method, params, news.State, news.Error)
		}
	}
	load := func(database, collection, path, format string) {
		t.Helper()
		run(t.Context(), taskDone, "mongo.import", map[string]any{"database": database, "collection": collection, "filePath": path, "format": format, "batchSize": 100,
			"parseOptions": mongoParseOptions{Encoding: "auto", Delimiter: ",", Header: true, TypeMode: "extendedJson"}})
	}
	store := func(database, collection, format string, gzip bool) string {
		t.Helper()
		path := filepath.Join(dir, fmt.Sprintf("%s-%s-%v.%s", database, collection, gzip, format))
		if gzip {
			path += ".gz"
		}
		os.Remove(path)
		run(t.Context(), taskDone, "mongo.export", map[string]any{"database": database, "collection": collection, "sort": `{"_id":1}`, "format": format, "gzip": gzip, "filePath": path, "includeHeader": true})
		return path
	}
	bytesOf := func(path string) []byte {
		t.Helper()
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}

	documents := []string{`{"_id":{"$oid":"65f0c0ffee00000000000001"},"int":{"$numberInt":"42"},"long":{"$numberLong":"9007199254740993"},"double":{"$numberDouble":"3.0"},"nan":{"$numberDouble":"NaN"},"decimal":{"$numberDecimal":"1.10"},"text":"line\n\"quoted\" 你好","none":null,"yes":true,"when":{"$date":{"$numberLong":"-1"}},"stamp":{"$timestamp":{"t":1700000000,"i":7}},"data":{"$binary":{"base64":"AAEC","subType":"80"}},"uuid":{"$binary":{"base64":"ABEiM0RVZneImaq7zN3u/w==","subType":"04"}},"like":{"$regularExpression":{"pattern":"ab+c","options":"i"}},"low":{"$minKey":1},"high":{"$maxKey":1},"in":{"a":[{"$numberInt":"1"},{"b":{}}]},"empty":[]}`}
	for i := range 1500 {
		documents = append(documents, fmt.Sprintf(`{"_id":{"$numberInt":"%d"},"name":"document %d"}`, i, i))
	}
	lines, array := filepath.Join(dir, "a.ndjson"), filepath.Join(dir, "a.json")
	if err := os.WriteFile(lines, []byte(strings.Join(documents, "\n")), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(array, []byte("["+strings.Join(documents, ",\n")+"]"), 0o600); err != nil {
		t.Fatal(err)
	}
	load(from, "lines", lines, "ndjson")
	load(from, "array", array, "json")
	want := bytesOf(store(from, "lines", "bson", false))
	if len(want) < 1500*30 || !bytes.Equal(want, bytesOf(store(from, "array", "bson", false))) {
		t.Error("an array of documents is not read as its lines are")
	}
	for _, form := range []struct {
		format string
		gzip   bool
	}{{"ndjson", false}, {"bson", false}, {"bson", true}} {
		name := fmt.Sprintf("again_%s_%v", form.format, form.gzip)
		load(from, name, store(from, "lines", form.format, form.gzip), form.format)
		if !bytes.Equal(want, bytesOf(store(from, name, "bson", false))) {
			t.Errorf("the documents change on their way through %v", form)
		}
	}

	for _, form := range []struct {
		format string
		gzip   bool
	}{{dumpArchive, false}, {dumpArchive, true}, {dumpDirectory, false}, {dumpDirectory, true}} {
		path := filepath.Join(dir, fmt.Sprintf("dump-%s-%v", form.format, form.gzip))
		run(t.Context(), taskDone, "mongo.dump", map[string]any{"database": from, "filePath": path, "format": form.format, "gzip": form.gzip, "collections": []string{"lines"}})
		var found mongoCatalog
		if err := core.call("mongo.openDump", map[string]any{"path": path, "format": form.format, "gzip": form.gzip}, &found); err != nil {
			t.Fatal(err)
		}
		// The second and later ones find the collection there already.
		run(t.Context(), taskDone, "mongo.restore", map[string]any{"database": to, "sourceDatabase": from, "sourceRef": found.Source, "collections": []string{"lines"},
			"dropExisting": true, "restoreOptions": true, "restoreIndexes": true, "stopOnError": true, "objcheck": true, "batchSize": 500})
		if !bytes.Equal(want, bytesOf(store(to, "lines", "bson", false))) {
			t.Errorf("the documents change on their way through a dump of %v", form)
		}
		if err := core.call("mongo.releaseDump", map[string]string{"source": found.Source}, new(bool)); err != nil {
			t.Error(err)
		}
	}

	stopped, stop := context.WithCancel(t.Context())
	stop()
	path := filepath.Join(dir, "stopped.archive")
	run(stopped, taskCancelled, "mongo.dump", map[string]any{"database": from, "filePath": path, "format": dumpArchive, "gzip": false, "collections": []string{"lines", "array"}})
	left, _ := filepath.Glob(filepath.Join(dir, "*stopped*"))
	if len(left) > 0 {
		t.Errorf("a dump that was stopped leaves %v", left)
	}
}
