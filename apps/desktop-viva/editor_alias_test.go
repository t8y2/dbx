package main

import (
	"strings"
	"testing"
)

// at is the byte of the n'th needle in sql.
func nthIndex(sql, needle string, n int) int {
	at := strings.Index(sql, needle)
	for ; n > 0 && at >= 0; n-- {
		next := strings.Index(sql[at+1:], needle)
		if next < 0 {
			return -1
		}
		at += 1 + next
	}
	return at
}

// The cases of aliasRename.spec.ts.
func TestAliasRename(t *testing.T) {
	rename := func(database, sql, needle string, n int, name, want string) {
		t.Helper()
		at := nthIndex(sql, needle, n)
		found := findAliasRename(database, sql, at, at)
		if found == nil {
			t.Errorf("%s at %q: nothing to rename", sql, needle)
			return
		}
		if problem := found.check(name); problem != renameFine {
			t.Errorf("%s: %s is refused: %d", sql, name, problem)
			return
		}
		if got, _ := found.renamed(sql, name); got != want {
			t.Errorf("%s at %q:\n got %s\nwant %s", sql, needle, got, want)
		}
	}
	refused := func(database, sql, needle string, name string, want renameProblem) {
		t.Helper()
		at := strings.Index(sql, needle)
		found := findAliasRename(database, sql, at, at)
		if found == nil {
			t.Errorf("%s at %q: nothing to rename", sql, needle)
		} else if got := found.check(name); got != want {
			t.Errorf("%s to %s: problem %d, want %d", sql, name, got, want)
		}
	}
	nothing := func(database, sql string, at int) {
		t.Helper()
		if found := findAliasRename(database, sql, at, at); found != nil {
			t.Errorf("%s at %d renames %s", sql, at, found.name)
		}
	}
	all := func(database, sql, needle, name string) {
		t.Helper()
		rename(database, sql, needle, 0, name, strings.ReplaceAll(sql, needle, name))
	}

	columns := "SELECT u.id, u.name, u.* FROM users AS u WHERE u.active = 1 ORDER BY u.created_at"
	renamed := "SELECT usr.id, usr.name, usr.* FROM users AS usr WHERE usr.active = 1 ORDER BY usr.created_at"
	rename("postgres", columns, "u WHERE", 0, "usr", renamed)
	rename("postgres", columns, "u.active", 0, "usr", renamed)
	nothing("postgres", columns, strings.Index(columns, "AS u"))

	found := findAliasRename("postgres", columns, strings.Index(columns, "u.active"), strings.Index(columns, "u.active")+1)
	if found == nil || len(found.occurrences) != 6 || found.name != "u" {
		t.Fatalf("the selection finds %+v", found)
	}
	if sql, caret := found.renamed(columns, "usr"); sql[caret-3:caret] != "usr" || !strings.HasPrefix(sql[caret:], ".active") {
		t.Errorf("the caret is at %d of %s", caret, sql)
	}

	rename("postgres", "SELECT u.id, o.total, COALESCE(p.label, u.name) FROM users u JOIN orders o ON o.user_id = u.id LEFT JOIN profiles p ON p.user_id = u.id GROUP BY u.id, o.total HAVING SUM(o.total) > 0", "o.total", 0, "ord",
		"SELECT u.id, ord.total, COALESCE(p.label, u.name) FROM users u JOIN orders ord ON ord.user_id = u.id LEFT JOIN profiles p ON p.user_id = u.id GROUP BY u.id, ord.total HAVING SUM(ord.total) > 0")
	rename("postgres", "SELECT id FROM users u", "u", 1, "usr", "SELECT id FROM users usr")
	rename("postgres", "SELECT sub.uid FROM (SELECT u.id FROM users u) AS sub(uid) WHERE sub.uid > 10", "sub.uid", 0, "active_u",
		"SELECT active_u.uid FROM (SELECT u.id FROM users u) AS active_u(uid) WHERE active_u.uid > 10")

	grouped := "SELECT g.id FROM (users a JOIN orders b ON a.id = b.user_id) g WHERE g.id > 0"
	rename("postgres", grouped, "g.id", 0, "grp", "SELECT grp.id FROM (users a JOIN orders b ON a.id = b.user_id) grp WHERE grp.id > 0")
	rename("postgres", grouped, "a.id", 0, "usr", "SELECT g.id FROM (users usr JOIN orders b ON usr.id = b.user_id) g WHERE g.id > 0")
	rename("postgres", "SELECT a.id FROM (users a JOIN orders b ON a.id = b.user_id)", "a.id", 0, "usr", "SELECT usr.id FROM (users usr JOIN orders b ON usr.id = b.user_id)")

	shadowed := "SELECT u.id FROM users u WHERE u.id IN (SELECT u.user_id FROM user_roles u WHERE u.role = 'admin')"
	rename("postgres", shadowed, "u.id", 0, "outer_u", "SELECT outer_u.id FROM users outer_u WHERE outer_u.id IN (SELECT u.user_id FROM user_roles u WHERE u.role = 'admin')")
	rename("postgres", shadowed, "u.user_id", 0, "inner_u", "SELECT u.id FROM users u WHERE u.id IN (SELECT inner_u.user_id FROM user_roles inner_u WHERE inner_u.role = 'admin')")

	correlated := "SELECT u.id FROM users u WHERE EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id)"
	rename("postgres", correlated, "u.id", 0, "usr", "SELECT usr.id FROM users usr WHERE EXISTS (SELECT 1 FROM orders o WHERE o.user_id = usr.id)")
	refused("postgres", correlated, "u.id", "o", renameConflict)
	refused("postgres", correlated, "o.user_id", "u", renameConflict)
	rename("postgres", "SELECT u.id FROM users u WHERE u.id IN (SELECT o.user_id FROM orders o)", "u.id", 0, "o", "SELECT o.id FROM users o WHERE o.id IN (SELECT o.user_id FROM orders o)")

	common := "WITH active_users AS (SELECT u.id FROM users u) SELECT au.id FROM active_users au WHERE au.id > 0"
	rename("postgres", common, "u.id", 0, "usr", "WITH active_users AS (SELECT usr.id FROM users usr) SELECT au.id FROM active_users au WHERE au.id > 0")
	rename("postgres", common, "au.id", 0, "a", "WITH active_users AS (SELECT u.id FROM users u) SELECT a.id FROM active_users a WHERE a.id > 0")
	all("postgres", common, "active_users", "enabled_users")
	rename("postgres", "WITH cte AS (SELECT id FROM users) SELECT cte.id, o.id FROM cte JOIN other_schema.cte o ON o.id = cte.id", "cte.id", 0, "base_cte",
		"WITH base_cte AS (SELECT id FROM users) SELECT base_cte.id, o.id FROM base_cte JOIN other_schema.cte o ON o.id = base_cte.id")
	rename("postgres", "WITH orders AS (SELECT id FROM orders WHERE status = 'paid') SELECT orders.id FROM orders", "orders", 0, "paid_orders",
		"WITH paid_orders AS (SELECT id FROM orders WHERE status = 'paid') SELECT paid_orders.id FROM paid_orders")
	rename("postgres", "WITH RECURSIVE tree AS (SELECT id, parent_id FROM nodes UNION ALL SELECT n.id, n.parent_id FROM nodes n JOIN tree t ON t.id = n.parent_id) SELECT tree.id FROM tree", "tree", 0, "hierarchy",
		"WITH RECURSIVE hierarchy AS (SELECT id, parent_id FROM nodes UNION ALL SELECT n.id, n.parent_id FROM nodes n JOIN hierarchy t ON t.id = n.parent_id) SELECT hierarchy.id FROM hierarchy")
	refused("postgres", "WITH a AS (SELECT 1 AS id), b AS (SELECT a.id FROM a) SELECT b.id FROM b", "a.id", "b", renameConflict)

	captured := "WITH src AS (SELECT 1 AS id) SELECT * FROM src s JOIN orders o ON s.id = o.id"
	refused("postgres", captured, "src", "orders", renameConflict)
	refused("postgres", "WITH src AS (SELECT 1 AS id) SELECT * FROM src UNION ALL SELECT * FROM orders", "src", "orders", renameConflict)
	refused("postgres", "WITH src AS (SELECT 1 AS id), q AS (SELECT * FROM orders o) SELECT * FROM src", "src", "orders", renameConflict)
	all("postgres", strings.Replace(captured, "JOIN orders", "JOIN public.orders", 1), "src", "orders")
	all("postgres", "WITH src AS (SELECT * FROM orders o) SELECT * FROM src", "src", "orders")

	union := "SELECT u.id FROM users u UNION ALL SELECT u.id FROM admins u"
	rename("postgres", union, "u.id", 0, "usr", "SELECT usr.id FROM users usr UNION ALL SELECT u.id FROM admins u")
	rename("postgres", union, "u.id", 1, "adm", "SELECT u.id FROM users u UNION ALL SELECT adm.id FROM admins adm")
	two := "SELECT u.id FROM users u; SELECT u.name FROM orders u;"
	rename("postgres", two, "u.id", 0, "usr", "SELECT usr.id FROM users usr; SELECT u.name FROM orders u;")
	rename("postgres", two, "u.name", 0, "ord", "SELECT u.id FROM users u; SELECT ord.name FROM orders ord;")

	literals := "-- u.id in line comment\n/* u.name in block comment */\nSELECT u.id, 'u.id' AS literal_col, ${u.id} AS param_col, u.fn(u.val)\nFROM u.users u -- trailing u.id\nWHERE u.status = 'u.status'"
	rename("mysql", literals, "u.id, '", 0, "usr", "-- u.id in line comment\n/* u.name in block comment */\nSELECT usr.id, 'u.id' AS literal_col, ${u.id} AS param_col, u.fn(usr.val)\nFROM u.users usr -- trailing u.id\nWHERE usr.status = 'u.status'")
	nothing("mysql", literals, strings.Index(literals, "'u.id'")+1)
	nothing("mysql", literals, strings.Index(literals, "u.id in line"))

	rename("mysql", "UPDATE users u JOIN orders o ON o.user_id = u.id SET u.status = 'paid' WHERE o.total > 100", "u.status", 0, "usr",
		"UPDATE users usr JOIN orders o ON o.user_id = usr.id SET usr.status = 'paid' WHERE o.total > 100")
	rename("postgres", "UPDATE users AS u SET name = o.name FROM orders o WHERE o.user_id = u.id RETURNING u.id", "u.id", 0, "usr",
		"UPDATE users AS usr SET name = o.name FROM orders o WHERE o.user_id = usr.id RETURNING usr.id")
	rename("sqlserver", "UPDATE u SET u.status = 1 FROM users u WHERE u.id = 1", "u.status", 0, "usr", "UPDATE usr SET usr.status = 1 FROM users usr WHERE usr.id = 1")
	rename("mysql", "DELETE u FROM users u JOIN orders o ON o.user_id = u.id WHERE o.cancelled = 1", "u.id", 0, "usr",
		"DELETE usr FROM users usr JOIN orders o ON o.user_id = usr.id WHERE o.cancelled = 1")
	rename("postgres", "DELETE FROM users AS u USING orders o WHERE o.user_id = u.id RETURNING u.id", "u.id", 0, "usr",
		"DELETE FROM users AS usr USING orders o WHERE o.user_id = usr.id RETURNING usr.id")
	rename("postgres", "MERGE INTO target t USING source s ON t.id = s.id WHEN MATCHED THEN UPDATE SET t.val = s.val", "t.val", 0, "tgt",
		"MERGE INTO target tgt USING source s ON tgt.id = s.id WHEN MATCHED THEN UPDATE SET tgt.val = s.val")

	names := "SELECT u.id, o.total FROM users u JOIN orders o ON o.user_id = u.id JOIN audit_log ON audit_log.uid = u.id"
	for name, want := range map[string]renameProblem{
		"": renameEmpty, "a b": renameInvalid, "123": renameInvalid, "a.b": renameInvalid, "a;DROP": renameInvalid, "a@b": renameInvalid,
		"'u'": renameInvalid, "``": renameInvalid, "`unclosed": renameInvalid, `"order"`: renameInvalid, "[order]": renameInvalid,
		"select": renameReserved, "ORDER": renameReserved, "where": renameReserved, "from": renameReserved, "join": renameReserved,
		"o": renameConflict, "O": renameConflict, "`O`": renameConflict, "audit_log": renameConflict,
		"`order`": renameFine, "用户表": renameFine, "u": renameFine, "U": renameFine,
	} {
		refused("mysql", names, "u.id", name, want)
	}
	refused("postgres", names, "u.id", `"order"`, renameFine)
	refused("postgres", names, "u.id", `"O"`, renameFine)
	refused("postgres", names, "u.id", "O", renameConflict)
	refused("postgres", names, "u.id", "`order`", renameInvalid)
	refused("sqlserver", names, "u.id", "[my alias]", renameFine)
	refused("sqlserver", names, "u.id", "`my alias`", renameInvalid)

	nothing("mysql", "SELECT u.id FROM users u WHERE u.name = 'unclosed", 7)
	nothing("postgres", "SELECT /* unclosed u.id FROM users u", 20)
	nothing("postgres", "SELECT * FROM (SELECT u.id FROM users u", 22)
	nothing("postgres", "SELECT u.id FROM users u JOIN logs u ON u.id = u.id", 7)
	nothing("postgres", "SELECT u.id FROM users u", 9)
	// A dollar-quoted body and a parameter are no names.
	rename("postgres", "SELECT u.id, $$ u.id $$, :u, u.at::text FROM users u", "u.id", 0, "x", "SELECT x.id, $$ u.id $$, :u, x.at::text FROM users x")
}

func TestAliasSpans(t *testing.T) {
	sql := "SELECT u.id, u.*, o.id FROM users u JOIN orders o ON o.uid = u.id"
	var marked []string
	for _, at := range aliasSpans(nil, "postgres", sql, 0, strings.Index(sql, "u.id")) {
		marked = append(marked, sql[at.Start:at.End])
	}
	if want := "u.id u.* u u.id"; strings.Join(marked, " ") != want {
		t.Errorf("marked %q, want %q", marked, want)
	}
	common := "WITH c AS (SELECT 1) SELECT c.x FROM c"
	if spans := aliasSpans(nil, "postgres", common, 0, strings.Index(common, "c.x")); len(spans) != 0 {
		t.Errorf("a common table expression is marked: %v", spans)
	}
}

func TestDuplicateLabels(t *testing.T) {
	for sql, want := range map[string]string{
		"select id, name as id from t":                "id",
		"select a.id, b.id from a, b":                 "id",
		"SELECT ID, id FROM t":                        "id",
		"select count(*) n, sum(x) n from t":          "n",
		"select 1 x, 'a' x, case when 1 then 2 end x": "x x",
		`select id, id as "ID" from t`:                "",
		"select distinct a, b from t":                 "",
		"select a + b, c + b from t":                  "",
		"select *, * from t":                          "",
		"select (select 1 as a), 2 as a":              "",
		"select a, b from t where x in (select c, c)": "",
		"select a from t union select b, a":           "",
		"update t set a = 1, a = 2":                   "",
		"select u.name, u.name from users u":          "name",
	} {
		var got []string
		for _, d := range duplicateLabels("postgres", sql) {
			got = append(got, sql[d.span.Start:d.span.End])
		}
		if strings.Join(got, " ") != want {
			t.Errorf("%s: %q, want %q", sql, got, want)
		}
	}
}
