package main

import (
	"testing"

	textedit "github.com/vivaui/viva/text"
)

func TestNextNamingStyle(t *testing.T) {
	for from, want := range map[string]string{
		"userName":     "UserName",
		"UserName":     "user_name",
		"user_name":    "USER_NAME",
		"USER_NAME":    "user-name",
		"user-name":    "userName",
		"HTTPServer":   "http_server",
		"user2Name":    "User2Name",
		"User2Name":    "user2_name",
		"sha256Hash":   "Sha256Hash",
		"__init_value": "__INIT_VALUE",
		"  a_b\t":      "  A_B\t",
		"id":           "Id",
		"two words":    "two words",
		"a.b":          "a.b",
		"名字":           "名字",
		"123":          "123",
		"___":          "___",
		"":             "",
	} {
		if got := nextNamingStyle(from); got != want {
			t.Errorf("%q becomes %q, want %q", from, got, want)
		}
	}
}

func TestNamingStyleOfEveryCursor(t *testing.T) {
	var e sqlEditor
	e.setText("select user_id, 名, order_no from t")
	doc := e.doc()
	doc.SetSelections([]textedit.Range{{Start: 7, End: 14}, {Start: 19, End: 27}}, 1)
	e.toggleNamingStyle()
	if got, want := e.text(), "select USER_ID, 名, ORDER_NO from t"; got != want {
		t.Fatalf("%q, want %q", got, want)
	}
	e.toggleNamingStyle()
	if got, want := e.text(), "select user-id, 名, order-no from t"; got != want {
		t.Fatalf("again %q, want %q", got, want)
	}
	if got := doc.Selections(); len(got) != 2 || got[0] != (textedit.Range{Start: 7, End: 14}) || doc.Selection().Start != 19 {
		t.Errorf("selected %v, the primary %v", got, doc.Selection())
	}
	doc.Undo()
	if got, want := e.text(), "select USER_ID, 名, ORDER_NO from t"; got != want {
		t.Errorf("undone to %q, want %q", got, want)
	}
}
