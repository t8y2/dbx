package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
)

// sqlSnippet is a text that a word typed in the editor stands for.
type sqlSnippet struct {
	ID      string `json:"id"`
	Label   string `json:"label"`
	Prefix  string `json:"prefix"`
	Body    string `json:"body"`
	Enabled *bool  `json:"enabled,omitempty"` // older settings do not have it
}

func (s *sqlSnippet) on() bool { return s.Enabled == nil || *s.Enabled }

// rawSnippets are snippets as the settings store them, which can be compared. Nothing are
// those the client comes with.
type rawSnippets string

func (r rawSnippets) MarshalJSON() ([]byte, error) {
	if r == "" {
		return json.Marshal(usualSnippets())
	}
	return []byte(r), nil
}

func (r *rawSnippets) UnmarshalJSON(data []byte) error {
	var list []sqlSnippet
	if err := json.Unmarshal(data, &list); err != nil {
		return err
	}
	seen := map[string]bool{}
	kept := slices.DeleteFunc(slices.Clone(list), func(s sqlSnippet) bool {
		drop := s.ID == "" || s.Label == "" || s.Prefix == "" || seen[s.Prefix]
		seen[s.Prefix] = true
		return drop
	})
	if *r = ""; list != nil && (len(kept) > 0 || len(list) == 0) {
		*r = rawOfSnippets(kept)
	}
	return nil
}

func rawOfSnippets(list []sqlSnippet) rawSnippets {
	usual, _ := json.Marshal(usualSnippets())
	data, _ := json.Marshal(append([]sqlSnippet{}, list...))
	if string(data) == string(usual) {
		return ""
	}
	return rawSnippets(data)
}

func (r rawSnippets) list() (list []sqlSnippet) {
	if r == "" {
		return usualSnippets()
	}
	_ = json.Unmarshal([]byte(r), &list)
	return list
}

// builtSnippets are those of sqlSnippetTemplates.ts. The names in ${} are what has to be
// filled in, which the stored text does not show.
var builtSnippets = []sqlSnippet{
	{ID: "builtin-sel", Prefix: "sel", Label: "select *", Body: "SELECT *\nFROM ${table}\nLIMIT 100;"},
	{ID: "builtin-ins", Prefix: "ins", Label: "insert into", Body: "INSERT INTO ${table} (${columns})\nVALUES (${values});"},
	{ID: "builtin-upd", Prefix: "upd", Label: "update set", Body: "UPDATE ${table}\nSET ${column} = ${value}\nWHERE ${condition};"},
	{ID: "builtin-cte", Prefix: "cte", Label: "common table expression", Body: "WITH ${name} AS (\n  SELECT ${columns}\n  FROM ${table}\n)\nSELECT *\nFROM ${name};"},
	{ID: "builtin-join", Prefix: "join", Label: "join", Body: "JOIN ${table} ON ${left_column} = ${right_column}"},
	{ID: "builtin-case", Prefix: "case", Label: "case when", Body: "CASE\n  WHEN ${condition} THEN ${value}\n  ELSE ${default}\nEND"},
	{ID: "builtin-ct", Prefix: "ct", Label: "create table", Body: "CREATE TABLE ${table} (\n  ${column} ${type}\n);"},
	{ID: "builtin-ex", Prefix: "ex", Label: "exists", Body: "EXISTS (\n  SELECT 1\n  FROM ${table}\n  WHERE ${condition}\n)"},
	{ID: "builtin-nex", Prefix: "nex", Label: "not exists", Body: "NOT EXISTS (\n  SELECT 1\n  FROM ${table}\n  WHERE ${condition}\n)"},
	{ID: "builtin-at", Prefix: "at", Label: "alter table add column", Body: "ALTER TABLE ${table}\nADD COLUMN ${column} ${type};"},
	{ID: "builtin-ci", Prefix: "ci", Label: "create index", Body: "CREATE INDEX ${idx_name}\nON ${table} (${column});"},
}

func usualSnippets() []sqlSnippet {
	list := slices.Clone(builtSnippets)
	on := true
	for i := range list {
		list[i].Body, list[i].Enabled = placeholder.ReplaceAllString(list[i].Body, "$1"), &on
	}
	return list
}

// template is what the snippet inserts.
func (s *sqlSnippet) template() string {
	for i := range builtSnippets {
		if built := &builtSnippets[i]; built.ID == s.ID && placeholder.ReplaceAllString(built.Body, "$1") == s.Body {
			if !prefs.SnippetsInLine {
				return built.Body
			}
			line := strings.Join(strings.Fields(built.Body), " ")
			return strings.NewReplacer("( ", "(", " )", ")").Replace(line)
		}
	}
	return s.Body
}

var (
	errNoJSON       = errors.New("The file is not valid JSON.")
	errNoSnippetMap = errors.New("The file must be a VS Code snippets map of names to snippet objects.")
	errNoSnippets   = errors.New("No importable snippets found in the file.")
)

const maxSnippetFile = 1 << 20

// readSnippets reads a snippet file of VS Code: names with a prefix and a body each.
func readSnippets(file []byte) ([]sqlSnippet, error) {
	plain := withoutComments(string(file))
	decoder := json.NewDecoder(strings.NewReader(plain))
	if start, err := decoder.Token(); err != nil || !json.Valid([]byte(plain)) {
		return nil, errNoJSON
	} else if start != json.Delim('{') {
		return nil, errNoSnippetMap
	}
	var read []sqlSnippet
	for decoder.More() { // in the order of the file
		name, _ := decoder.Token()
		var value json.RawMessage
		if err := decoder.Decode(&value); err != nil {
			return nil, errNoJSON
		}
		var entry struct{ Prefix, Body json.RawMessage }
		if json.Unmarshal(value, &entry) != nil {
			continue
		}
		label := strings.TrimSpace(fmt.Sprint(name))
		body := strings.Join(oneOrMore(entry.Body), "\n")
		prefix := ""
		for _, word := range oneOrMore(entry.Prefix) {
			if prefix == "" {
				prefix = strings.TrimSpace(word)
			}
		}
		if entry.Prefix == nil {
			prefix = strings.Trim(wordBreaks.ReplaceAllString(strings.ToLower(label), "-"), "-")
		}
		if strings.TrimSpace(body) != "" && prefix != "" {
			if label == "" {
				label = prefix
			}
			read = append(read, sqlSnippet{Label: label, Prefix: prefix, Body: body})
		}
	}
	if len(read) == 0 {
		return nil, errNoSnippets
	}
	return read, nil
}

var wordBreaks = regexp.MustCompile(`[^a-z0-9]+`)

func oneOrMore(data json.RawMessage) (texts []string) {
	var one string
	if json.Unmarshal(data, &one) == nil {
		return []string{one}
	}
	_ = json.Unmarshal(data, &texts)
	return texts
}

// withoutComments is JSON without what VS Code allows in it besides: comments, and a comma
// after the last value.
func withoutComments(text string) string {
	var out strings.Builder
	for i := 0; i < len(text); i++ {
		rest := text[i:]
		switch {
		case text[i] == '"':
			end := 1
			for end < len(rest) && rest[end] != '"' {
				if rest[end] == '\\' {
					end++
				}
				end++
			}
			end = min(end, len(rest)-1)
			out.WriteString(rest[:end+1])
			i += end
		case strings.HasPrefix(rest, "//"):
			end := strings.IndexByte(rest+"\n", '\n')
			i += end - 1
		case strings.HasPrefix(rest, "/*"):
			end := strings.Index(rest[2:]+"*/", "*/")
			i += end + 3
		case text[i] == '}' || text[i] == ']':
			before := strings.TrimRight(out.String(), " \t\r\n")
			if trimmed, comma := strings.CutSuffix(before, ","); comma {
				out.Reset()
				out.WriteString(trimmed)
			}
			out.WriteByte(text[i])
		default:
			out.WriteByte(text[i])
		}
	}
	return out.String()
}

// unused is name, or name with the first number that nothing has yet.
func unused(name string, taken map[string]bool) string {
	free := name
	for n := 2; taken[free]; n++ {
		free = fmt.Sprintf("%s-%d", name, n)
	}
	taken[free] = true
	return free
}

// addSnippets puts snippets of a file after the others. renamed says how many of them have
// a prefix of another.
func addSnippets(list, read []sqlSnippet) (all []sqlSnippet, renamed int) {
	taken := map[string]bool{}
	for _, snippet := range list {
		taken[snippet.Prefix] = true
	}
	all = slices.Clone(list)
	for _, snippet := range read {
		prefix := unused(snippet.Prefix, taken)
		if prefix != snippet.Prefix {
			renamed++
		}
		on := true
		all = append(all, sqlSnippet{ID: randomID(), Label: snippet.Label, Prefix: prefix, Body: snippet.Body, Enabled: &on})
	}
	return all, renamed
}

// writeSnippets is the file that readSnippets reads.
func writeSnippets(list []sqlSnippet) []byte {
	var out strings.Builder
	taken := map[string]bool{}
	for i, snippet := range list {
		name, _ := json.Marshal(unused(snippet.Label, taken))
		body, _ := json.MarshalIndent(map[string]string{"prefix": snippet.Prefix, "body": snippet.Body}, "  ", "  ")
		separator := ","
		if i == len(list)-1 {
			separator = ""
		}
		fmt.Fprintf(&out, "  %s: %s%s\n", name, body, separator)
	}
	return []byte("{\n" + out.String() + "}\n")
}
