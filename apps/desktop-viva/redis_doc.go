package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

// What the decoders make of bytes, and JSON that was read: nil, bool, json.Number, string,
// []any and *docMap. It is written as the web client's JavaScript would write it.

// docMap is an object whose fields keep their order.
type docMap struct {
	names  []string
	values map[string]any
}

func newDocMap(fields ...any) *docMap {
	m := &docMap{values: map[string]any{}}
	for i := 0; i < len(fields); i += 2 {
		m.set(fields[i].(string), fields[i+1])
	}
	return m
}

func (m *docMap) set(name string, value any) {
	if _, known := m.values[name]; !known {
		m.names = append(m.names, name)
	}
	m.values[name] = value
}

// arrayIndex reports whether a name is a number that JavaScript lists before the others.
func arrayIndex(name string) (uint64, bool) {
	n, err := strconv.ParseUint(name, 10, 32)
	return n, err == nil && n != math.MaxUint32 && strconv.FormatUint(n, 10) == name
}

// ordered are the names as JavaScript lists them: the numbers first.
func (m *docMap) ordered() []string {
	var numbers []uint64
	var others []string
	for _, name := range m.names {
		if n, ok := arrayIndex(name); ok {
			numbers = append(numbers, n)
		} else {
			others = append(others, name)
		}
	}
	slices.Sort(numbers)
	names := make([]string, 0, len(m.names))
	for _, n := range numbers {
		names = append(names, strconv.FormatUint(n, 10))
	}
	return append(names, others...)
}

// docFloat is a number as JavaScript writes it, or nil for one that JSON does not have.
func docFloat(f float64) any {
	switch size := math.Abs(f); {
	case math.IsNaN(f) || math.IsInf(f, 0):
		return nil
	case f == 0:
		return json.Number("0")
	case size >= 1e21 || size < 1e-6:
		text := strconv.FormatFloat(f, 'e', -1, 64)
		return json.Number(regexp.MustCompile(`e([+-])0(\d)$`).ReplaceAllString(text, "e$1$2"))
	}
	return json.Number(strconv.FormatFloat(f, 'f', -1, 64))
}

const safeInteger = 1<<53 - 1

// docInteger is a whole number, in quotes when JavaScript could not hold it.
func docInteger(n int64) any {
	if n > safeInteger || n < -safeInteger {
		return strconv.FormatInt(n, 10)
	}
	return json.Number(strconv.FormatInt(n, 10))
}

func quoteDoc(text string) string {
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(text) // a string always can be
	return strings.TrimSuffix(out.String(), "\n")
}

// docJSON is a value as JSON in lines.
func docJSON(value any) string {
	var out strings.Builder
	var write func(value any, pad string)
	write = func(value any, pad string) {
		inner := pad + "  "
		switch v := value.(type) {
		case bool:
			out.WriteString(strconv.FormatBool(v))
		case json.Number:
			out.WriteString(v.String())
		case string:
			out.WriteString(quoteDoc(v))
		case []any:
			if len(v) == 0 {
				out.WriteString("[]")
				return
			}
			out.WriteByte('[')
			for i, item := range v {
				if i > 0 {
					out.WriteByte(',')
				}
				out.WriteString("\n" + inner)
				write(item, inner)
			}
			out.WriteString("\n" + pad + "]")
		case *docMap:
			if len(v.names) == 0 {
				out.WriteString("{}")
				return
			}
			out.WriteByte('{')
			for i, name := range v.ordered() {
				if i > 0 {
					out.WriteByte(',')
				}
				out.WriteString("\n" + inner + quoteDoc(name) + ": ")
				write(v.values[name], inner)
			}
			out.WriteString("\n" + pad + "}")
		default:
			out.WriteString("null")
		}
	}
	write(value, "")
	return out.String()
}

// isContainer reports whether a value is worth a view of its own.
func isContainer(value any) bool {
	switch value.(type) {
	case []any, *docMap:
		return true
	}
	return false
}

func readDoc(text string) (any, error) {
	decoder := json.NewDecoder(strings.NewReader(text))
	decoder.UseNumber()
	var read func(depth int) (any, error)
	read = func(depth int) (any, error) {
		if depth > 1000 {
			return nil, errors.New("too deep")
		}
		token, err := decoder.Token()
		if err != nil {
			return nil, err
		}
		switch token {
		case json.Delim('['):
			items := []any{}
			for decoder.More() {
				item, err := read(depth + 1)
				if err != nil {
					return nil, err
				}
				items = append(items, item)
			}
			_, err = decoder.Token()
			return items, err
		case json.Delim('{'):
			fields := newDocMap()
			for decoder.More() {
				name, err := decoder.Token()
				if err != nil {
					return nil, err
				}
				value, err := read(depth + 1)
				if err != nil {
					return nil, err
				}
				fields.set(name.(string), value)
			}
			_, err = decoder.Token()
			return fields, err
		}
		return token, nil
	}
	return read(0)
}

// jsonDetail is JSON that is in a value.
type jsonDetail struct {
	formatted string // in lines, with the numbers and escapes of the source
	value     any
	wrapped   int // how often it is a JSON string in a JSON string
}

// indented is JSON in lines, spelled as it was.
func indented(text string) (string, bool) {
	var out bytes.Buffer
	if json.Indent(&out, []byte(strings.TrimSpace(text)), "", "  ") != nil {
		return "", false
	}
	return out.String(), true
}

// parseJSONDetail reads JSON. An object that was written as a string is unwrapped, as
// serializers that run twice leave them.
func parseJSONDetail(text string) *jsonDetail {
	formatted, ok := indented(text)
	if !ok || strings.TrimSpace(text) == "" {
		return nil
	}
	value, err := readDoc(text)
	if err != nil {
		return nil
	}
	detail := &jsonDetail{formatted: formatted, value: value}
	for {
		inner, isText := detail.value.(string)
		inner = strings.TrimSpace(inner)
		if !isText || inner == "" || !strings.ContainsRune(`{["`, rune(inner[0])) {
			return detail
		}
		formatted, ok := indented(inner)
		value, err := readDoc(inner)
		if !ok || err != nil {
			return detail
		}
		if next, isText := value.(string); isText {
			next = strings.TrimSpace(next)
			if next == "" || next[0] != '{' && next[0] != '[' {
				return detail
			}
		}
		detail.formatted, detail.value = formatted, value
		detail.wrapped++
	}
}

// compactJSON is what is stored for JSON that was edited, or false when it is none.
func compactJSON(text string, wrapped int) (string, bool) {
	var out bytes.Buffer
	if json.Compact(&out, []byte(text)) != nil {
		return "", false
	}
	compact := out.String()
	for range wrapped {
		compact = quoteDoc(compact)
	}
	return compact, true
}

var unicodeEscapes = regexp.MustCompile(`(?:\\u[0-9a-fA-F]{4})+|\\.`)

// withoutEscapes writes the letters that JSON has as \u escapes, except those that JSON
// cannot have in another way.
func withoutEscapes(text string) string {
	return unicodeEscapes.ReplaceAllStringFunc(text, func(run string) string {
		if len(run) < 6 {
			return run
		}
		var out strings.Builder
		for i := 0; i < len(run); i += 6 {
			unit := func(at int) rune {
				n, _ := strconv.ParseUint(run[at+2:at+6], 16, 16)
				return rune(n)
			}
			r := unit(i)
			if utf16.IsSurrogate(r) {
				if i+12 <= len(run) {
					if pair := utf16.DecodeRune(r, unit(i+6)); pair != utf8.RuneError {
						out.WriteRune(pair)
						i += 6
						continue
					}
				}
				out.WriteString(run[i : i+6])
				continue
			}
			if r == '"' || r == '\\' || unicode.IsControl(r) || r == 0x2028 || r == 0x2029 {
				out.WriteString(run[i : i+6])
			} else {
				out.WriteRune(r)
			}
		}
		return out.String()
	})
}

// withEscapes takes over what was edited in text that is shown without escapes. The lines
// that were not touched keep the escapes they are stored with.
func withEscapes(stored, edited string) string {
	before, after, kept := strings.Split(withoutEscapes(stored), "\n"), strings.Split(edited, "\n"), strings.Split(stored, "\n")
	first := 0
	for first < min(len(before), len(after)) && before[first] == after[first] {
		first++
	}
	last := 0
	for last < min(len(before), len(after))-first && before[len(before)-1-last] == after[len(after)-1-last] {
		last++
	}
	lines := slices.Concat(kept[:first], after[first:len(after)-last], kept[len(kept)-last:])
	return strings.Join(lines, "\n")
}

var yamlQuoted = regexp.MustCompile(`(?i)^(?:null|true|false|~|-?\d)|[:#{}\[\],&*?|>'"%@` + "`" + `]|\s|^$`)

func yamlScalar(value any) string {
	switch v := value.(type) {
	case bool:
		return strconv.FormatBool(v)
	case json.Number:
		return v.String()
	case string:
		if yamlQuoted.MatchString(v) {
			return quoteDoc(v)
		}
		return v
	}
	return "null"
}

func docYAML(value any) string {
	var lines func(value any, pad string) []string
	lines = func(value any, pad string) (out []string) {
		switch v := value.(type) {
		case []any:
			if len(v) == 0 {
				return []string{pad + "[]"}
			}
			for _, item := range v {
				if !isContainer(item) {
					out = append(out, pad+"- "+yamlScalar(item))
					continue
				}
				nested := lines(item, pad+"  ")
				out = append(append(out, pad+"- "+strings.TrimLeft(nested[0], " ")), nested[1:]...)
			}
			return out
		case *docMap:
			if len(v.names) == 0 {
				return []string{pad + "{}"}
			}
			for _, name := range v.ordered() {
				item := v.values[name]
				head := pad + yamlScalar(name) + ":"
				if nested := lines(item, ""); isContainer(item) && (nested[0] == "[]" || nested[0] == "{}") || !isContainer(item) {
					out = append(out, head+" "+nested[0])
				} else {
					out = append(append(out, head), lines(item, pad+"  ")...)
				}
			}
			return out
		}
		return []string{pad + yamlScalar(value)}
	}
	return strings.Join(lines(value, ""), "\n") + "\n"
}

var xmlNameOthers = regexp.MustCompile(`[^\w.-]`)

func docXML(value any) string {
	tagOf := func(name string) string {
		tag := xmlNameOthers.ReplaceAllString(name, "_")
		switch {
		case tag == "":
			return "item"
		case tag[0] == '-' || tag[0] >= '0' && tag[0] <= '9' || strings.Contains(tag, "."):
			return "_" + tag
		}
		return tag
	}
	escape := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;")
	var nodes func(value any, name, pad string) string
	nodes = func(value any, name, pad string) string {
		tag := tagOf(name)
		var inner []string
		switch v := value.(type) {
		case []any:
			if tag == "root" {
				tag = "item"
			}
			for _, item := range v {
				inner = append(inner, nodes(item, tag, pad))
			}
			return strings.Join(inner, "\n")
		case *docMap:
			for _, name := range v.ordered() {
				inner = append(inner, nodes(v.values[name], name, pad+"  "))
			}
			return pad + "<" + tag + ">\n" + strings.Join(inner, "\n") + "\n" + pad + "</" + tag + ">"
		}
		text := ""
		if value != nil {
			text = escape.Replace(fmt.Sprint(value))
		}
		return pad + "<" + tag + ">" + text + "</" + tag + ">"
	}
	return `<?xml version="1.0" encoding="UTF-8"?>` + "\n" + nodes(value, "root", "")
}

var looseStart = regexp.MustCompile(`^(?:\{[ \n\r\t]*["}]|\[[ \n\r\t]*[\[{"\-\d\]tfn])`)

// looseJSON lays out text that has the form of JSON but is none, such as Fastjson's 1L. It
// is for reading only. It is false for text that is not one closed object or list.
func looseJSON(text string) (string, bool) {
	text = strings.TrimSpace(text)
	if !looseStart.MatchString(text) {
		return "", false
	}
	var out strings.Builder
	var open []byte
	line := func() { out.WriteString("\n" + strings.Repeat("  ", len(open))) }
	next := func(i int) int {
		for i < len(text) && strings.IndexByte(" \n\r\t", text[i]) >= 0 {
			i++
		}
		return i
	}
	for i := 0; i < len(text); {
		if i > 0 && len(open) == 0 {
			return "", false
		}
		switch c := text[i]; c {
		case '"':
			end := i + 1
			for end < len(text) && text[end] != '"' {
				if text[end] == '\\' {
					end++
				}
				end++
			}
			if end >= len(text) {
				return "", false
			}
			out.WriteString(text[i : end+1])
			i = end + 1
		case '{', '[':
			closer := c + 2 // in ASCII
			out.WriteByte(c)
			if i = next(i + 1); i < len(text) && text[i] == closer {
				out.WriteByte(closer)
				i++
			} else {
				open = append(open, closer)
				line()
			}
		case '}', ']':
			if len(open) == 0 || open[len(open)-1] != c {
				return "", false
			}
			open = open[:len(open)-1]
			line()
			out.WriteByte(c)
			i++
		case ',':
			out.WriteByte(',')
			line()
			i = next(i + 1)
		case ':':
			out.WriteString(": ")
			i = next(i + 1)
		default:
			if strings.IndexByte(" \n\r\t", c) < 0 {
				out.WriteByte(c)
			}
			i++
		}
	}
	return out.String(), len(open) == 0
}
