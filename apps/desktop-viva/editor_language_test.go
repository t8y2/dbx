package main

import (
	"compress/gzip"
	"encoding/json"
	"os"
	"slices"
	"strings"
	"testing"
)

// languageItems are the completions at the caret, as the web client names their kinds.
func languageItems(databaseType, text string, caret int, index *databaseIndex) (place *languagePlace, items []completion) {
	at := target{ConnectionID: "c"}
	w := &workspace{metadata: metadata{databases: map[target]*databaseIndex{at: index}, names: map[string][]string{"c": {"basketball", "my space"}}}}
	if place = dialectFor(databaseType).language.place(text, caret); place == nil {
		return nil, nil
	}
	s := &languageSuggester{workspace: w, at: at, index: index, place: place, replaced: text[place.typed.Start:place.typed.End]}
	place.items(s)
	s.sorted()
	return place, s.items
}

func languageIndex(kinds map[string]string, columns map[string][]string) *databaseIndex {
	index := &databaseIndex{columns: map[string]*tableColumns{}}
	for name, kind := range kinds {
		index.objects = append(index.objects, databaseObject{Name: name, Kind: kind})
		details := &tableColumns{loaded: true}
		for _, column := range columns[name] {
			details.Columns = append(details.Columns, columnDetails{Name: column, DataType: "string", Nullable: true})
		}
		index.columns["."+name] = details
	}
	return index
}

// testdata/graph_completion.json.gz has what the web client completes at every place of some
// queries: where the word starts and ends, whether the list opens by itself, and the list.
func TestGraphCompletionIsThatOfTheWebClient(t *testing.T) {
	file, err := os.Open("testdata/graph_completion.json.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	unpacked, err := gzip.NewReader(file)
	if err != nil {
		t.Fatal(err)
	}
	var data struct {
		Lists [][]string
		Texts []struct {
			Database, Text string
			Places         [][4]int
		}
	}
	if err := json.NewDecoder(unpacked).Decode(&data); err != nil {
		t.Fatal(err)
	}
	index := languageIndex(map[string]string{"Person": "table", "Movie Star": "table", "player": "table", "KNOWS": "view", "follow": "view"},
		map[string][]string{"Person": {"name", "age"}, "player": {"name", "rank"}, "Movie Star": {"title"}, "follow": {"degree"}, "KNOWS": {"since"}})
	letters := map[completionKind]string{keywordCompletion: "k", functionCompletion: "f", schemaCompletion: "s", tableCompletion: "t", columnCompletion: "c"}
	failures := 0
	for _, text := range data.Texts {
		for i, want := range text.Places {
			place, items := languageItems(text.Database, text.Text, i+1, index)
			var got []string
			for _, item := range items {
				apply := item.apply
				if item.kind == keywordCompletion {
					apply = "undefined"
				}
				got = append(got, letters[item.kind]+":"+item.label+"="+apply)
			}
			expected := slices.Clone(data.Lists[want[3]])
			for i, item := range expected {
				expected[i] = strings.Replace(item, "v:", "c:", min(1, max(0, 1-strings.Index(item, "v:"))))
			}
			slices.Sort(expected)
			slices.Sort(got)
			expected, got = slices.Compact(expected), slices.Compact(got)
			wrong := !slices.Equal(got, expected)
			if place != nil && len(expected) > 0 {
				// The web client puts the closing quote in separately, and takes all that follows an
				// open one for the name.
				end := place.typed.End
				if start := place.typed.Start; start > 0 && text.Text[start-1] == '`' {
					end = want[1]
				}
				wrong = wrong || place.typed.Start != want[0] || end != want[1] || place.opens != (want[2] == 1)
			}
			if wrong {
				if failures++; failures > 12 {
					t.Fatal("and more")
				}
				missing := slices.DeleteFunc(slices.Clone(expected), func(item string) bool { return slices.Contains(got, item) })
				extra := slices.DeleteFunc(slices.Clone(got), func(item string) bool { return slices.Contains(expected, item) })
				t.Errorf("%s: %q | %q\n  place %+v, want %v\n  missing %.120q\n  more %.120q", text.Database, text.Text[:i+1], text.Text[i+1:], place, want, missing, extra)
			}
		}
	}
}

func TestMetricCompletion(t *testing.T) {
	index := languageIndex(map[string]string{"http_requests_total": "table", "node:cpu": "table", "odd-name": "table"},
		map[string][]string{"http_requests_total": {"job", "code"}, "node:cpu": {"instance"}})
	for query, want := range map[string]string{ // the first of the list, or nothing
		"|":                                        "http_requests_total",
		"ht|":                                      "http_requests_total",
		"odd|":                                     `{__name__="odd-name"}`,
		"rat|":                                     "rate(${metric}[${5m}])",
		"rate(ht|":                                 "http_requests_total",
		"rate(http_requests_total{|":               "code",
		`http_requests_total{job="a", |`:           "code",
		`http_requests_total{job="a" or |`:         "code",
		`http_requests_total{job|}`:                "job",
		`http_requests_total{job=|`:                "",
		`http_requests_total{job="|`:               "",
		`http_requests_total{job="a|"}`:            "",
		`{__name__="http_requests_total", |`:       "code",
		"rate(http_requests_total[|":               "1m",
		"rate(http_requests_total[5|":              "5m",
		"rate(http_requests_total[5m:|":            "1m",
		"http_requests_total offset 1|":            "1m",
		"sum |":                                    "by (${label}) ",
		"sum by (|) (rate(http_requests_total))":   "__name__",
		"sum(rate(http_requests_total[5m])) by (|": "code",
		"node:cpu * on(|":                          "instance",
		"node:cpu * ig|":                           "ignoring (${label}) ",
		"node:cpu of|":                             "offset ",
		"node:cpu unl|":                            "unless ",
		"# ht|":                                    "",
		"12|":                                      "",
		"quantile_o|":                              `quantile_over_time(${phi}, ${metric}[${5m}])`,
		"label_r|":                                 `label_replace(${q}, "${dst_label}", "${replacement}", "${src_label}", "${regex}")`,
	} {
		before, after, _ := strings.Cut(query, "|")
		_, items := languageItems("victoriametrics", before+after, len(before), index)
		got := ""
		if len(items) > 0 {
			got = items[0].apply
		}
		if got != want {
			t.Errorf("%s completes with %q, want %q", query, got, want)
		}
	}
}

func TestLanguagesAreColored(t *testing.T) {
	for _, test := range []struct {
		databaseType, text string
		want               []codeInk
	}{
		{"neo4j", "MATCH (n) // it's", []codeInk{keywordInk, plainInk, identifierInk, plainInk, noteInk}},
		{"neo4j", `"a\"b" 'c' count`, []codeInk{stringInk, stringInk, builtinInk}},
		{"nebula", "GO # one", []codeInk{keywordInk, noteInk}},
		{"victoriametrics", `rate(a:b{c="d"}[5m]) # x`, []codeInk{builtinInk, plainInk, identifierInk, plainInk, identifierInk, operatorInk, stringInk, plainInk, plainInk, numberInk, plainInk, plainInk, noteInk}},
	} {
		var h highlighter
		if h.update(dialectFor(test.databaseType), test.text); !slices.Equal(h.inks, test.want) {
			t.Errorf("%s is colored %v, want %v", test.text, h.inks, test.want)
		}
	}
}
