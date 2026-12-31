package main

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestLayoutIsKeptBetweenRuns(t *testing.T) {
	file := newLayoutFile(t.TempDir())
	first, err := file.load()
	if err != nil || first.SidebarWidth != sidebarDefault || first.ResultShare != resultDefault || first.TabSort != manualOrder {
		t.Fatalf("a first run starts with %+v, %v", first, err)
	}
	first.SidebarWidth, first.SidebarHidden, first.TabSort = 320, true, sortByTitle
	first.TabGroups = map[string]tabGroupLook{"connection:a": {Name: "Live"}}
	file.set(first)
	if err := file.write(); err != nil {
		t.Fatal(err)
	}
	if again, err := newLayoutFile(filepath.Dir(file.path)).load(); err != nil || !reflect.DeepEqual(again, first) {
		t.Fatalf("read back %+v, %v, want %+v", again, err, first)
	}
}

func TestLayoutFromAnotherVersionIsBroughtIntoRange(t *testing.T) {
	file := newLayoutFile(t.TempDir())
	if err := os.WriteFile(file.path, []byte(`{"sidebarWidth": 9000, "resultShare": 0.01, "tabSort": "size", "tabMaxWidth": -4, "tabGroupMode": "size"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	got, err := file.load()
	want := layout{SidebarWidth: sidebarMax, ResultShare: resultMin, TabSort: manualOrder, TabGrouping: noGrouping, Chart: chartLooks{Unit: autoUnit}}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("read %+v, %v, want %+v", got, err, want)
	}
}
