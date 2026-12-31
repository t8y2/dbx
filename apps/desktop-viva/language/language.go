// Package language has the texts of the client in the languages of the web client. A text is
// written in English in the code, and that is what it is looked up by: a text without a
// translation is shown as it is written. make.mjs makes the tables from the locale files of
// the web client; texts.json is for what those do not have.
package language

import (
	"bytes"
	"compress/gzip"
	"embed"
	"fmt"
	"io"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
)

// Languages are those of the web client, with the names they have in themselves.
var Languages = []struct{ Code, Name string }{
	{"en", "English"}, {"az", "Azərbaycan"}, {"es", "Español"}, {"fr", "Français"}, {"id", "Bahasa Indonesia"}, {"it", "Italiano"},
	{"ja", "日本語"}, {"ko", "한국어"}, {"pt-BR", "Português"}, {"pl", "Polski"}, {"ru", "Русский"}, {"th", "ภาษาไทย"}, {"tr", "Türkçe"},
	{"zh-CN", "简体中文"}, {"zh-TW", "繁體中文"},
}

//go:embed tables
var tables embed.FS

// value stands for a value in a text, and name for the path of a text in the web client.
// make.mjs writes them.
const value, name = "\x02", "\x01"

type table struct {
	code    string
	texts   map[string]string
	formats sync.Map // of what Format was called with, to format
	fold    sync.Once
	folded  map[string]string // the texts by what they are without capitals
}

// current is the table in use. Work off the UI thread writes messages too.
var current atomic.Pointer[table]

// Code is the language in use.
func Code() string {
	if t := current.Load(); t != nil {
		return t.code
	}
	return "en"
}

// Use switches to a language. English needs no table.
func Use(code string) error {
	if code == Code() {
		return nil
	}
	if code == "en" {
		current.Store(nil)
		return nil
	}
	english, err := lines("en")
	if err != nil {
		return err
	}
	translated, err := lines(code)
	if err != nil {
		return err
	}
	if len(english) != len(translated) {
		return fmt.Errorf("the texts of %s are not those of en", code)
	}
	t := &table{code: code, texts: make(map[string]string, len(english))}
	for i, text := range english {
		if translated[i] == "" {
			translated[i] = text // it is the same in this language, or nobody translated it
			if strings.HasPrefix(text, name) {
				continue
			}
		}
		t.texts[text] = translated[i]
	}
	current.Store(t)
	return nil
}

func lines(code string) ([]string, error) {
	data, err := tables.ReadFile("tables/" + code + ".gz")
	if err != nil {
		return nil, err
	}
	reader, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	text, err := io.ReadAll(reader)
	if err != nil {
		return nil, err
	}
	all := strings.Split(string(text), "\n")
	unescape := strings.NewReplacer(`\\`, `\`, `\n`, "\n")
	for i := range all {
		if strings.Contains(all[i], `\`) {
			all[i] = unescape.Replace(all[i])
		}
	}
	return all, nil
}

// tail is what the client puts after a text of the web client: the keys of a command, or
// the value a word is about.
var tail = regexp.MustCompile(`^(.*[^ ])( \(\x02\)|: \x02)$`)

// find looks for a text, and for what it is put together from: "Refresh (Ctrl+R)" and
// "Copy Name · Full Path" have texts in them, and the web client writes some with other
// capitals or another end.
func (t *table) find(english string) (string, bool) {
	if text, ok := t.texts[english]; ok {
		return text, true
	}
	if parts := strings.Split(english, " · "); len(parts) > 1 && !strings.Contains(english, value) {
		known := false
		for i, part := range parts {
			if text, ok := t.texts[part]; ok {
				parts[i], known = text, true
			}
		}
		if known {
			return strings.Join(parts, " · "), true
		}
	}
	if strings.HasSuffix(english, ": ") { // an error follows, which the web client has in the text
		if text, ok := t.texts[english+value]; ok && strings.HasSuffix(text, value+"A") {
			return strings.TrimSuffix(text, value+"A"), true
		}
	}
	if found := tail.FindStringSubmatch(english); found != nil && !strings.Contains(found[1], value) {
		if text, ok := t.texts[found[1]]; ok {
			return text + found[2][:strings.Index(found[2], value)] + value + "A" + strings.TrimPrefix(found[2][strings.Index(found[2], value):], value), true
		}
	}
	bare := strings.Trim(english, " ·(),:…")
	if text, ok := t.texts[bare]; ok && bare != "" && bare != english {
		return strings.Replace(english, bare, text, 1), true
	}
	if strings.ToUpper(bare) != bare { // OR and TEXT are no words but SQL and names
		t.fold.Do(func() {
			t.folded = make(map[string]string, len(t.texts))
			for text, translated := range t.texts {
				t.folded[strings.ToLower(strings.Trim(text, " ·(),:…."))] = translated
			}
		})
		if text, ok := t.folded[strings.ToLower(strings.Trim(bare, "."))]; ok {
			return strings.Replace(english, strings.Trim(bare, "."), strings.Trim(text, " :….。："), 1), true
		}
	}
	return "", false
}

// Text is an English text in the language in use.
func Text(english string) string {
	if t := current.Load(); t != nil {
		if text, ok := t.find(english); ok {
			return text
		}
	}
	return english
}

// In is Text for a word with several meanings: path is where the web client has the one
// that is meant.
func In(path, english string) string {
	if t := current.Load(); t != nil {
		if text, ok := t.texts[name+path]; ok {
			return text
		}
	}
	return Text(english)
}

// format is a text whose values may be in another order than in English.
type format struct {
	parts []string // around the values
	verbs []string // for each of the values here, and
	from  []int    // which one it is in English
}

var verb = regexp.MustCompile(`%[-+# 0-9.]*[a-zA-Z%]`)

// Format is fmt.Sprintf with a text of the language in use.
func Format(english string, values ...any) string {
	t := current.Load()
	if t == nil {
		return fmt.Sprintf(english, values...)
	}
	known, ok := t.formats.Load(english)
	if !ok {
		known, _ = t.formats.LoadOrStore(english, t.format(english))
	}
	f := known.(*format)
	if f == nil {
		return fmt.Sprintf(english, values...)
	}
	var text strings.Builder
	for i, part := range f.parts {
		text.WriteString(part)
		if i < len(f.verbs) && f.from[i] < len(values) {
			fmt.Fprintf(&text, f.verbs[i], values[f.from[i]])
		}
	}
	return text.String()
}

func (t *table) format(english string) *format {
	// The web client writes "{name}" where the client has %q.
	for _, quote := range []bool{true, false} {
		if !quote && !strings.Contains(english, "%q") {
			break
		}
		var verbs []string
		key := verb.ReplaceAllStringFunc(english, func(found string) string {
			switch {
			case found == "%%":
				return "%"
			case found == "%q" && quote:
				verbs = append(verbs, "%s")
				return `"` + value + `"`
			}
			verbs = append(verbs, found)
			return value
		})
		if text, ok := t.find(key); ok {
			return arrange(key, text, verbs)
		}
	}
	return nil
}

// arrange puts the verbs of an English format in their places in its translation.
func arrange(key, text string, verbs []string) *format {
	f := &format{}
	if text == key { // nothing says which value is which, as they are in the English order
		f.parts = strings.Split(text, value)
		for i := range verbs {
			f.verbs, f.from = append(f.verbs, verbs[i]), append(f.from, i)
		}
		return f
	}
	parts := strings.Split(text, value)
	f.parts = parts[:1:1]
	for _, part := range parts[1:] {
		at := int(part[0] - 'A')
		if at >= len(verbs) {
			return nil
		}
		f.parts, f.verbs, f.from = append(f.parts, part[1:]), append(f.verbs, verbs[at]), append(f.from, at)
	}
	return f
}

// Known reports whether the language in use has a text, which can be one for Format.
func Known(english string) bool {
	t := current.Load()
	if t == nil {
		return true
	}
	_, ok := t.find(english)
	return ok || t.format(english) != nil
}

// Of is the language to use for someone who asked for these, the most wanted first.
func Of(tags []string) string {
	for _, tag := range tags {
		tag = strings.ToLower(strings.ReplaceAll(tag, "_", "-"))
		base, _, _ := strings.Cut(tag, "-")
		switch base {
		case "zh":
			for _, traditional := range []string{"hant", "zh-tw", "zh-hk", "zh-mo"} {
				if strings.Contains(tag, traditional) {
					return "zh-TW"
				}
			}
			return "zh-CN"
		case "pt":
			return "pt-BR"
		}
		if Has(base) {
			return base
		}
	}
	return "en"
}

// Has reports whether there are texts in a language.
func Has(code string) bool {
	for _, language := range Languages {
		if language.Code == code {
			return true
		}
	}
	return false
}
