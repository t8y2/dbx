package language

import (
	"crypto/sha256"
	"encoding/hex"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

func use(t *testing.T, code string) {
	t.Helper()
	if err := Use(code); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = Use("en") })
}

func TestTextsAreThoseOfTheWebClient(t *testing.T) {
	use(t, "zh-CN")
	for english, want := range map[string]string{"Cancel": "取消", "no such text": "no such text", "": ""} {
		if got := Text(english); got != want {
			t.Errorf("%q is %q, not %q", english, got, want)
		}
	}
	if got := Format("%d tables", 3); got != "3 张表" {
		t.Error(got)
	}
	if got := Format("%d of nothing at %s", 3, "x"); got != "3 of nothing at x" {
		t.Error(got)
	}
	for got, want := range map[string]string{
		Format("Refresh (%s)", "F5"): "刷新 (F5)", Text("Copy Name · Name"): "复制名称 · 名称", Format("Theme: %s", "x"): "主题: x", Text("New Group..."): "新建分组...", Text("Failed to save SQL: "): "保存 SQL 失败：",
		Format("Execute procedure %q? You can fill or adjust parameter values first.", "p"): `确认执行存储过程「p」？可先补充或调整参数值。`, Text("copy value"): "复制值", Text(" · Cancel"): " · 取消", Text("TEXT"): "TEXT",
	} {
		if got != want {
			t.Errorf("%q is not %q", got, want)
		}
	}
	use(t, "en")
	if got := Text("Cancel") + Format("%d%%", 5); got != "Cancel5%" {
		t.Error(got)
	}
}

func TestValuesFollowTheOrderOfTheLanguage(t *testing.T) {
	turned := &table{code: "xx", texts: map[string]string{"\x02 of \x02 (100%)": "100% \x02B \x02A"}}
	current.Store(turned)
	defer current.Store(nil)
	if got := Format("%d of %s (100%%)", 2, "all"); got != "100% all 2" {
		t.Fatal(got)
	}
}

func TestTheSystemsLanguageIsFound(t *testing.T) {
	for tags, want := range map[string]string{"de-DE,fr-CA": "fr", "zh-Hans-CN": "zh-CN", "zh-HK": "zh-TW", "zh_TW": "zh-TW", "zh-Hant": "zh-TW", "pt-PT": "pt-BR", "de": "en", "": "en"} {
		if got := Of(strings.Split(tags, ",")); got != want {
			t.Errorf("%s is %s, not %s", tags, got, want)
		}
	}
}

// Every language has a line for each English text, and no value that English does not have.
func TestTablesFitTogether(t *testing.T) {
	english, err := lines("en")
	if err != nil {
		t.Fatal(err)
	}
	for _, language := range Languages[1:] {
		if words := dates[language.Code]; words.Months[11] == "" || words.Weekdays[6] == "" || !strings.Contains(words.Title, "{month}") {
			t.Errorf("%s has no words for a calendar", language.Code)
		}
		translated, err := lines(language.Code)
		if err != nil || len(translated) != len(english) {
			t.Fatal(language.Code, len(translated), len(english), err)
		}
		for i, text := range translated {
			for _, part := range strings.Split(text, value)[min(1, strings.Count(text, value)):] {
				if strings.Contains(text, value) && (part == "" || int(part[0]-'A') >= strings.Count(english[i], value)) && !strings.HasPrefix(english[i], name) {
					t.Errorf("%s: %q for %q", language.Code, text, english[i])
				}
			}
		}
	}
}

func TestTablesAreMadeFromTheLocaleFiles(t *testing.T) {
	locales := "../../desktop/src/i18n/locales"
	var files []string
	err := filepath.WalkDir(locales, func(path string, _ fs.DirEntry, err error) error {
		if strings.HasSuffix(path, ".ts") && !strings.HasSuffix(path, ".spec.ts") {
			files = append(files, filepath.ToSlash(path))
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	slices.Sort(files)
	hash := sha256.New()
	for _, file := range append(files, "texts.json", "make.mjs") {
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		hash.Write(data)
	}
	want, err := tables.ReadFile("tables/sources.sha256")
	if err != nil || strings.TrimSpace(string(want)) != hex.EncodeToString(hash.Sum(nil)) {
		t.Fatalf("a locale file or texts.json changed: run node apps/desktop-viva/language/make.mjs (%v)", err)
	}
	// trIn names a path that make.mjs has to know.
	english, _ := lines("en")
	sources, _ := filepath.Glob("../*.go")
	for _, source := range sources {
		data, _ := os.ReadFile(source)
		for _, use := range regexp.MustCompile(`\btrIn\("([^"]+)"`).FindAllSubmatch(data, -1) {
			if !slices.Contains(english, name+string(use[1])) {
				t.Errorf("%s: %s is not in the tables: run node apps/desktop-viva/language/make.mjs", source, use[1])
			}
		}
	}
}

func BenchmarkUse(b *testing.B) {
	for b.Loop() {
		current.Store(nil)
		if err := Use("zh-CN"); err != nil {
			b.Fatal(err)
		}
	}
	current.Store(nil)
}

func BenchmarkText(b *testing.B) {
	_ = Use("zh-CN")
	defer Use("en")
	for b.Loop() {
		_ = Text("Cancel")
	}
}
