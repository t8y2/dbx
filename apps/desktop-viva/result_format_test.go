package main

import (
	"slices"
	"testing"
	"time"
)

func TestFormatsShowValuesAsTheWebClientDoes(t *testing.T) {
	local := time.Local
	time.Local = time.FixedZone("here", 2*3600)
	defer func() { time.Local = local }()
	formats.Templates = map[string]formatTemplate{"a": {ID: "a", Template: "<${upper}:${length}>"}}
	defer func() { formats = columnFormats{} }()
	some := func(n int) *int { return &n }
	yes, no := true, false
	date := func(unit, pattern, zone string) columnFormat {
		return columnFormat{Kind: dateFormat, Unit: unit, Pattern: pattern, Timezone: zone}
	}
	const raw = "(raw)"
	for _, test := range []struct {
		format columnFormat
		v      value
		want   string
	}{
		{date("auto", "", "UTC"), number("1700000000"), "2023-11-14 22:13:20"},
		{date("auto", "", "UTC"), text("1700000000123"), "2023-11-14 22:13:20"},
		{date("auto", "HH:mm:ss.SSS", "Asia/Shanghai"), number("1700000000123"), "06:13:20.123"},
		{date("auto", "", "UTC"), number("17"), raw},
		{date("auto", "", "UTC"), number("9700000000"), raw}, // after 2100
		{date("seconds", "YYYY/M/D", "UTC"), number("17"), "1970/1/1"},
		{date("milliseconds", "", ""), number("0"), "1970-01-01 02:00:00"},
		{date("auto", "DD/MM/YYYY hh:mm A [at] Z", "UTC"), text("2026-12-31T15:04:46.250223+00:00"), "31/12/2026 03:04 PM at +00:00"},
		{date("auto", "HH:mm", "UTC"), text("2026-12-31 15:04:46"), "13:04"},
		{date("auto", "", "UTC"), text("2026-02-30"), raw},
		{date("auto", "", "UTC"), text("2026-12-31 15:04:46+00:00"), raw}, // as in the web client
		{date("auto", "", "UTC"), value{}, raw},
		{columnFormat{Kind: jsonPathFormat, Path: "$.user.names[1]"}, text(`{"user":{"names":["a","b"]}}`), "b"},
		{columnFormat{Kind: jsonPathFormat, Path: "$.user"}, text(`{"user":{"z":1, "a":[2.50]}}`), `{"z":1,"a":[2.50]}`},
		{columnFormat{Kind: jsonPathFormat, Path: "$.nobody.name"}, text(`{"user":1}`), ""},
		{columnFormat{Kind: jsonPathFormat, Path: "$.user"}, text("not JSON"), raw},
		{columnFormat{Kind: jsonPathFormat, Path: "$.a"}, text(`{"a":null}`), "NULL"},
		{columnFormat{Kind: maskFormat, Prefix: some(3), Suffix: some(2)}, text("13800138000"), "138******00"},
		{columnFormat{Kind: maskFormat, Prefix: some(3), Suffix: some(2)}, text("四个字符"), "****"},
		{columnFormat{Kind: numberFormat, Grouping: &yes}, text("-1234567890123456789.10"), "-1,234,567,890,123,456,789.10"},
		{columnFormat{Kind: numberFormat, Grouping: &no, Places: some(2)}, number("99.995"), "100.00"},
		{columnFormat{Kind: numberFormat, Grouping: &no, Places: some(0)}, number("0.5"), "1"},
		{columnFormat{Kind: numberFormat, Grouping: &yes}, number("1.5e6"), "1,500,000"},
		{columnFormat{Kind: numberFormat, Grouping: &no}, number("25e-4"), "0.0025"},
		{columnFormat{Kind: numberFormat, Grouping: &yes}, text("n/a"), raw},
		{columnFormat{Kind: enumFormat, Labels: map[string]string{"1": "Paid"}}, number("1"), "1 (Paid)"},
		{columnFormat{Kind: enumFormat, Labels: map[string]string{"1": "Paid"}}, number("2"), raw},
		{columnFormat{Kind: templateFormat, Template: "ID-${value}"}, number("7"), "ID-7"},
		{columnFormat{Kind: savedFormat, SavedID: "a"}, text("ab"), "<AB:2>"},
	} {
		got, ok := test.format.compile()(test.v)
		if !ok {
			got = raw
		}
		if got != test.want {
			t.Errorf("%+v shows %v as %q, want %q", test.format, test.v, got, test.want)
		}
	}
	for _, unusable := range []*columnFormat{
		nil, {Kind: "foreign-key"}, {Kind: jsonPathFormat, Path: "user"}, {Kind: numberFormat}, {Kind: savedFormat, SavedID: "gone"},
		{Kind: enumFormat, Labels: map[string]string{"1": " "}},
	} {
		if unusable.compile() != nil {
			t.Errorf("%+v is used", unusable)
		}
	}
}

func TestAFormatBelongsToTheColumnOfTheTable(t *testing.T) {
	view := gridOf(t)
	view.at = target{ConnectionID: "c", Database: "shop"}
	view.set.source.Schema, view.set.source.Name = "public", "people"
	keys := view.formatKeys(1)
	if !slices.Equal(keys, []string{"c::shop::public::people::name", "c::shop::::people::name"}) {
		t.Fatalf("the keys are %q", keys)
	}
	formats.Columns = map[string]*columnFormat{keys[1]: {Kind: templateFormat, Template: "-${value}-"}}
	defer func() { formats = columnFormats{} }()
	view.formats = []valueFormat{nil, view.savedFormat(1).compile()}
	if got := view.text(at(0, 1)); got != "-"+view.set.at(at(0, 1)).text+"-" {
		t.Errorf("the grid shows %q", got)
	}
	view.databaseType = "mysql"
	if keys := view.formatKeys(1); keys[0] != "c::shop::::people::name" {
		t.Errorf("MySQL stores it under %q", keys[0])
	}
}
