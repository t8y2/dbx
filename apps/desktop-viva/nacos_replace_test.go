package main

import (
	"errors"
	"testing"
)

// fakeNacos has configurations by their Data ID.
type fakeNacos struct {
	contents map[string]string
	kept     int
	failsAt  int // the save that fails, or 0
	refuses  error
}

func (f *fakeNacos) server() replaceServer {
	return replaceServer{
		get: func(key nacosConfigKey) (nacosConfig, error) {
			content, ok := f.contents[key.DataID]
			if !ok {
				return nacosConfig{}, errors.New("gone")
			}
			return nacosConfig{nacosConfigKey: key, Content: content, MD5: "md5 of " + content}, nil
		},
		publish: func(config nacosConfig, cas string) error {
			if f.refuses != nil {
				return f.refuses
			}
			f.contents[config.DataID] = config.Content
			return nil
		},
		keep: func(*replaceBatch) error {
			if f.kept++; f.kept == f.failsAt {
				return errNotKept
			}
			return nil
		},
	}
}

func replacing() *replaceBatch {
	item := func(name string) replaceItem {
		return replaceItem{nacosConfigKey: nacosConfigKey{DataID: name}, Before: "a", After: "b", MD5: "md5 of a"}
	}
	return &replaceBatch{Items: []replaceItem{item("x"), item("changed"), item("gone"), item("y")}}
}

func TestReplaceAndTakeBack(t *testing.T) {
	nacos := &fakeNacos{contents: map[string]string{"x": "a", "changed": "c", "y": "a"}}
	server, batch := nacos.server(), replacing()
	if err := server.apply(batch); err != nil || batch.State != batchApplied {
		t.Fatalf("%v, %s", err, batch.State)
	}
	if got := batch.report(); got != "2 replaced, 1 conflicts, 1 failed" || nacos.contents["x"] != "b" || nacos.contents["changed"] != "c" {
		t.Errorf("%s, %v", got, nacos.contents)
	}
	nacos.contents["y"] = "edited since"
	if err := server.undo(batch); err != nil || batch.State != batchUndone {
		t.Fatalf("%v, %s", err, batch.State)
	}
	if got := batch.undone(); got != "Rollback: 1 restored, 1 conflicts, 0 failed" || nacos.contents["x"] != "a" || nacos.contents["y"] != "edited since" {
		t.Errorf("%s, %v", got, nacos.contents)
	}
}

func TestReplaceStopsWhenItCannotBeKept(t *testing.T) {
	// The first save is that of the batch. Then there is one before and one after each item.
	nacos := &fakeNacos{contents: map[string]string{"x": "a", "changed": "a", "gone": "a", "y": "a"}, failsAt: 4}
	server, batch := nacos.server(), replacing()
	if err := server.apply(batch); err == nil {
		t.Fatal("it went on")
	}
	if nacos.contents["x"] != "b" || nacos.contents["changed"] != "a" || batch.Items[1].Uncertain || batch.State != batchApplying {
		t.Errorf("%v, %+v", nacos.contents, batch.Items[1])
	}
	batch.Items[0].Uncertain = true // as a client that ended while it wrote leaves it
	if batch.undoes() {
		t.Error("what is uncertain can be taken back")
	}
}

func TestReplaceTellsAConflictFromAFailure(t *testing.T) {
	for text, want := range map[string]string{"CAS error": itemConflict, "casMd5 does not match": itemConflict, "broadcast failed": itemFailed} {
		nacos := &fakeNacos{contents: map[string]string{"x": "a"}, refuses: errors.New(text)}
		server, batch := nacos.server(), replacing()
		_ = server.apply(batch)
		if batch.Items[0].Status != want {
			t.Errorf("%q is %s", text, batch.Items[0].Status)
		}
	}
}
