package main

import (
	"slices"
	"strings"
	"testing"
	"time"
)

func TestKeyPatternsMatchAsTheServerDoes(t *testing.T) {
	for _, test := range []struct {
		pattern, name string
		want          bool
	}{
		{"*", "", true}, {"user:*", "user:1", true}, {"user:*", "users", false}, {"h?llo", "hello", true}, {"h?llo", "hllo", false},
		{"h[ae]llo", "hallo", true}, {"h[^e]llo", "hello", false}, {"h[a-c]llo", "hbllo", true}, {"h[c-a]llo", "hbllo", true},
		{`a\*`, "a*", true}, {`a\*`, "ab", false}, {"*a*b*c", "xaybzbc", true}, {"*a*b*c", "xaybzb", false}, {"", "a", false},
		{"用户:*", "用户:张三", true}, {"a[", "a", false}, {"**b", "ab", true}, {`[\]]`, "]", true},
	} {
		if got := compileKeyPattern(test.pattern).matches(test.name); got != test.want {
			t.Errorf("%q matches %q: %v", test.pattern, test.name, got)
		}
	}
}

func TestSearchTextBecomesAPattern(t *testing.T) {
	if got := searchPattern(" a[1]* ", true); got != `*a\[1\]**` {
		t.Errorf("fuzzy text is %q", got)
	}
	if got := searchPattern(" ", true); got != everyKey {
		t.Errorf("no text is %q", got)
	}
	if got := subtreePattern([]string{"a*", "b"}, ":"); got != `a\*:b:*` {
		t.Errorf("a folder is %q", got)
	}
}

func testKeys(names ...string) []*redisKey {
	keys := make([]*redisKey, len(names))
	for i, name := range names {
		keys[i] = &redisKey{Display: name, Raw: rawKey(name), Type: "string", TTL: noExpiry}
	}
	return keys
}

func rowText(rows []keyRow) string {
	lines := make([]string, len(rows))
	for i, row := range rows {
		lines[i] = strings.Repeat(" ", row.depth) + row.label
	}
	return strings.Join(lines, "\n")
}

func TestTheTreePutsFoldersFirst(t *testing.T) {
	tree := newKeyTree(":").with(testKeys("b", "a:2", "a:10:x", "B", "a", "a:10:y", "a:_"))
	expanded := map[string]bool{"a:": true}
	if got := rowText(tree.rows(expanded, false)); got != "a\n 10\n _\n 2\na\nb\nB" {
		t.Errorf("the tree is\n%s", got)
	}
	folder := tree.folders["a:"]
	if folder.count != 4 {
		t.Errorf("the folder has %d keys", folder.count)
	}
	tree.choose(rawKey("a:10:x"), true)
	tree.choose(rawKey("a:10:x"), true)
	if folder.chosen != 1 || tree.folders["a:10:"].chosen != 1 || tree.root.chosen != 1 {
		t.Errorf("%d keys of the folder are chosen", folder.chosen)
	}
	tree.choose(rawKey("a:10:x"), false)
	if folder.chosen != 0 {
		t.Error("a key stays chosen")
	}
	list := newKeyTree("").with(testKeys("b:1", "a:1"))
	if got := rowText(list.rows(nil, false)); got != "b:1\na:1" {
		t.Errorf("the list is\n%s", got)
	}
}

func TestACompactTreeJoinsFoldersWithOneEntry(t *testing.T) {
	tree := newKeyTree(":").with(testKeys("a:b:c:1", "a:b:c:2", "x:y"))
	if got := rowText(tree.rows(map[string]bool{"a:b:c:": true}, true)); got != "a:b:c\n 1\n 2\nx:y" {
		t.Errorf("the tree is\n%s", got)
	}
}

func TestNamesSortAsInABrowser(t *testing.T) {
	names := []string{"a10", "A2", "b", "a_", "a-", "a2", "é", "中", "a:"}
	slices.SortFunc(names, compareLocale)
	if got := strings.Join(names, " "); got != "a_ a- a: a10 a2 A2 b é 中" {
		t.Errorf("sorted as %s", got)
	}
}

func TestATTLCountsDown(t *testing.T) {
	key := &redisKey{TTL: 100, seen: time.Unix(0, 0)}
	if got := key.left(time.Unix(40, 0)); got != 60 {
		t.Errorf("%d seconds are left", got)
	}
	if got := key.left(time.Unix(400, 0)); got != 0 {
		t.Errorf("%d seconds are left after the end", got)
	}
	for seconds, want := range map[int64]string{45: "45s", 3661: "1h 1m", 93784: "1d 2h", 3601: "1h 1s"} {
		if got := ttlText(seconds); got != want {
			t.Errorf("%d seconds are %q", seconds, got)
		}
	}
}
