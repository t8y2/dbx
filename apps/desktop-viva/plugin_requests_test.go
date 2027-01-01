package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestPageFileNames(t *testing.T) {
	for given, want := range map[string]string{
		"a b.csv": "a b.csv", "../../etc/passwd": "passwd", `C:\x\y.txt`: "y.txt", "": "download.bin", "..": "download.bin", "a<b>\n?.txt": "ab.txt", "dir/": "download.bin",
	} {
		if got := pageFileName(given); got != want {
			t.Errorf("%q became %q", given, got)
		}
	}
}

func TestADownloadOfAPlugin(t *testing.T) {
	path := filepath.Join(t.TempDir(), "a.bin")
	if err := os.WriteFile(path, []byte("before"), 0o600); err != nil {
		t.Fatal(err)
	}
	size, closed := 6, 0
	pieces := []string{"YWJj", "ZGVm"} // abc, def
	get := func(ctx context.Context) error {
		next := 0
		return downloadTo(ctx, path, map[string]any{"downloadId": "1"}, func(method string, _, result any) error {
			answer := map[string]any{"size": size}
			switch method {
			case "close":
				closed++
			case "read":
				answer = map[string]any{"dataBase64": pieces[next], "done": next == 1}
				next++
			}
			data, _ := json.Marshal(answer)
			return json.Unmarshal(data, result)
		}, func(int64, int64) {})
	}
	content := func() string { data, _ := os.ReadFile(path); return string(data) }

	size = 7
	if err := get(context.Background()); err == nil || content() != "before" {
		t.Errorf("a download that is too short: %v, %q", err, content())
	}
	stopped, stop := context.WithCancel(context.Background())
	stop()
	if err := get(stopped); !errors.Is(err, context.Canceled) || content() != "before" {
		t.Errorf("a stopped download: %v, %q", err, content())
	}
	size = 6
	if err := get(context.Background()); err != nil || content() != "abcdef" {
		t.Errorf("a download: %v, %q", err, content())
	}
	if files, _ := os.ReadDir(filepath.Dir(path)); len(files) != 1 || closed != 3 {
		t.Errorf("%d files are left, closed %d times", len(files), closed)
	}
}
