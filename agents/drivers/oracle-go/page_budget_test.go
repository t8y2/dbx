package main

import (
	"bytes"
	"database/sql/driver"
	"encoding/json"
	"math"
	"os"
	"strings"
	"testing"
)

func TestPageBudgetPreservesRowsAndStopsAtBoundary(t *testing.T) {
	for _, budget := range []int{500, 440, 1} {
		checkPageBudgetCursor(t, budget)
	}
}

func checkPageBudgetCursor(t *testing.T, budget int) {
	t.Helper()
	values := [][]driver.Value{
		{int64(1), strings.Repeat("中", 40)},
		{int64(2), strings.Repeat("中", 40)},
		{int64(3), strings.Repeat("中", 40)},
	}
	db, _ := openGuardedOracleViewSourceTestDB(t, []oracleViewSourceQueryStep{
		{queryContains: "SELECT ID, PAYLOAD FROM T", args: []driver.Value{}, columns: []string{"ID", "PAYLOAD"}, rows: values},
	})
	rows, err := db.Query("SELECT ID, PAYLOAD FROM T")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	session := &querySession{
		rows: rows, columns: []string{"ID", "PAYLOAD"}, columnTypes: []string{"NUMBER", "VARCHAR2"},
		remaining: 100, maxPageBytes: budget,
	}
	count := 0
	for pageNumber := 0; ; pageNumber++ {
		if pageNumber > 4 {
			t.Fatal("cursor did not finish")
		}
		page, err := readQuerySessionPage(session, 100)
		if err != nil {
			t.Fatal(err)
		}
		if len(page.Rows) > 1 {
			t.Fatalf("budget exceeded with multiple rows: %d", len(page.Rows))
		}
		if budget <= 440 && session.pending != nil {
			t.Fatal("full page read an extra row")
		}
		for _, row := range page.Rows {
			count++
			if row[0] != int64(count) || row[1] != strings.Repeat("中", 40) {
				t.Fatalf("unexpected row: %v", row)
			}
		}
		if !page.HasMore {
			break
		}
	}
	if count != 3 {
		t.Fatalf("got %d rows", count)
	}
}

func TestPageTextBytesCountsInvalidUTF8AndSurrogatePairs(t *testing.T) {
	if got := pageTextBytes("\xff😀"); got != 18 {
		t.Fatalf("got %d bytes for a replacement character and a surrogate pair, want 18", got)
	}
}

func TestPageBudgetSharedVectors(t *testing.T) {
	data, err := os.ReadFile("../../query-page-budget-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var vectors []struct {
		Row   []any `json:"row"`
		Bytes int64 `json:"bytes"`
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	if err := decoder.Decode(&vectors); err != nil {
		t.Fatal(err)
	}
	for _, vector := range vectors {
		if got := pageRowBytes(vector.Row); got != vector.Bytes {
			t.Errorf("row %v: got %d, want %d", vector.Row, got, vector.Bytes)
		}
	}
	if addPageBytes(math.MaxInt64-1, 2) != math.MaxInt64 {
		t.Fatal("budget overflow")
	}
}
