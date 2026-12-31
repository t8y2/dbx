package main

import (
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
