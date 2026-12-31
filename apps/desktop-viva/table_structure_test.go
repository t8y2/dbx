package main

import (
	"slices"
	"strings"
	"testing"
)

func TestSplitType(t *testing.T) {
	for _, test := range []struct{ name, base, length string }{
		{"integer", "integer", ""},
		{"character varying(40)", "character varying", "40"},
		{"numeric(10,2)", "numeric", "10,2"},
		{"timestamp(3) with time zone", "timestamp with time zone", "3"},
		{"varchar(5)[]", "varchar[]", "5"},
	} {
		if base, length := splitType(test.name); base != test.base || length != test.length {
			t.Errorf("splitType(%q) = %q, %q", test.name, base, length)
		}
	}
	for _, test := range []struct{ base, length, name string }{
		{"text", " ", "text"},
		{"varchar", "40", "varchar(40)"},
		{"time without time zone", "6", "time(6) without time zone"},
	} {
		if name := joinType(test.base, test.length); name != test.name {
			t.Errorf("joinType(%q, %q) = %q", test.base, test.length, name)
		}
	}
}

func TestFreeIndexName(t *testing.T) {
	if name := freeIndexName("pages_test", "is-new", nil); name != "PAGES_TEST_IS_NEW_IDX" {
		t.Error(name)
	}
	taken := []string{"orders_n_idx", "orders_n_idx_2"}
	if name := freeIndexName("orders", "n", taken); name != "ORDERS_N_IDX_3" {
		t.Error(name)
	}
	long := strings.Repeat("a", 70)
	name := freeIndexName(long, "b", nil)
	if len(name) != longestIndexName || !strings.HasSuffix(name, "A_IDX") {
		t.Error(name)
	}
	if next := freeIndexName(long, "b", []string{strings.ToLower(name)}); len(next) != longestIndexName || !strings.HasSuffix(next, "_2") {
		t.Error(next)
	}
	if name := freeIndexName("订单", "编号", nil); name != "" {
		t.Error(name)
	}
}

func TestFreeKeyName(t *testing.T) {
	if name := freeKeyName("order items", nil); name != "fk_order_items_column" {
		t.Error(name)
	}
	if name := freeKeyName("t", []string{"fk_t_column", "fk_t_column_2"}); name != "fk_t_column_3" {
		t.Error(name)
	}
}

func TestTheValuesOfAnEnum(t *testing.T) {
	values := []string{"new", "it's", `a\b`, "x,y", ""}
	written := enumType(values)
	if want := `enum('new','it''s','a\\b','x,y','')`; written != want {
		t.Errorf("written as %s, want %s", written, want)
	}
	_, list := splitType(written)
	if read := enumValues(list); !slices.Equal(read, values) {
		t.Errorf("read as %q, want %q", read, values)
	}
}

func TestTheAttributesOfANumberStayBehindItsLength(t *testing.T) {
	base, length := splitType("decimal(8,2) unsigned zerofill")
	if base != "decimal unsigned zerofill" || length != "8,2" {
		t.Errorf("split into %q and %q", base, length)
	}
	if joined := joinType("int unsigned", "10"); joined != "int(10) unsigned" {
		t.Errorf("joined to %q", joined)
	}
}

func TestIndexNamesOfMysql(t *testing.T) {
	name := func(draft indexDraft, taken ...string) string { return freeMysqlIndexName(&draft, taken) }
	for _, test := range []struct{ got, want string }{
		{name(indexDraft{Columns: []string{"Customer Id", "b"}}), "idx_customer_id"},
		{name(indexDraft{Columns: []string{"a"}, Unique: true}, "uk_a"), "uk_a_2"},
		{name(indexDraft{Columns: []string{"note"}, Type: "FULLTEXT"}), "ft_note"},
		{name(indexDraft{Columns: []string{"!"}}), "idx_column_240c8dec"},
		{name(indexDraft{Columns: []string{strings.Repeat("ab_", 30)}}), "idx_ab_ab_ab_ab_ab_ab_ab_ab_ab_ab_ab_ab_ab_ab_ab_ab_ab_674b70c8"},
	} {
		if test.got != test.want {
			t.Errorf("named %s (%d), want %s", test.got, len(test.got), test.want)
		}
	}
}
