import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { history, undo, undoDepth } from "@codemirror/commands";
import { applySqlAliasRenameEdits, buildSqlAliasRenamePlan, resolveSqlAliasRenameTarget } from "@/lib/sql/semantic/aliasRename";
import type { SqlSemanticBuildOptions } from "@/lib/sql/semantic/types";

function renameAt(sql: string, needle: string, newName: string, options: SqlSemanticBuildOptions = {}, occurrenceIndex = 0) {
  let cursor = -1;
  let searchFrom = 0;
  for (let i = 0; i <= occurrenceIndex; i += 1) {
    cursor = sql.indexOf(needle, searchFrom);
    if (cursor < 0) throw new Error(`Needle "${needle}" #${occurrenceIndex} not found in: ${sql}`);
    searchFrom = cursor + 1;
  }
  const target = resolveSqlAliasRenameTarget(sql, cursor, options);
  if (!target) return { target: null, plan: null, output: sql };
  const plan = buildSqlAliasRenamePlan(sql, target, newName, options);
  const output = plan.ok && plan.changed ? applySqlAliasRenameEdits(sql, plan.edits) : sql;
  return { target, plan, output };
}

describe("sql semantic alias rename", () => {
  it("renames a table alias declaration and all qualified column/star references from declaration or qualifier", () => {
    const sql = "SELECT u.id, u.name, u.* FROM users AS u WHERE u.active = 1 ORDER BY u.created_at";

    // Trigger from declaration `u`
    const fromDecl = renameAt(sql, "AS u", "usr");
    // Cursor at `AS u` is on `A`; target exact `u` in `AS u`
    expect(fromDecl.target).toBeNull();

    const declOffset = sql.indexOf("AS u") + 3;
    const declTarget = resolveSqlAliasRenameTarget(sql, declOffset);
    expect(declTarget).not.toBeNull();
    expect(declTarget!.kind).toBe("table_alias");
    expect(declTarget!.currentName).toBe("u");
    expect(declTarget!.occurrences).toHaveLength(6);

    const declPlan = buildSqlAliasRenamePlan(sql, declTarget!, "usr");
    expect(declPlan.ok).toBe(true);
    if (!declPlan.ok) return;
    expect(declPlan.changed).toBe(true);
    expect(applySqlAliasRenameEdits(sql, declPlan.edits)).toBe("SELECT usr.id, usr.name, usr.* FROM users AS usr WHERE usr.active = 1 ORDER BY usr.created_at");

    // Trigger from qualifier `u.active` and via selection covering `u`
    const qualOffset = sql.indexOf("u.active");
    const qualTarget = resolveSqlAliasRenameTarget(sql, { from: qualOffset, to: qualOffset + 1 });
    expect(qualTarget).not.toBeNull();
    const qualPlan = buildSqlAliasRenamePlan(sql, qualTarget!, "usr");
    expect(qualPlan.ok).toBe(true);
    if (!qualPlan.ok) return;
    expect(applySqlAliasRenameEdits(sql, qualPlan.edits)).toBe("SELECT usr.id, usr.name, usr.* FROM users AS usr WHERE usr.active = 1 ORDER BY usr.created_at");
    // Cursor lands at end of renamed `usr` in `usr.active`
    const renamedSql = applySqlAliasRenameEdits(sql, qualPlan.edits);
    expect(renamedSql.slice(qualPlan.nextCursor - 3, qualPlan.nextCursor)).toBe("usr");
    expect(renamedSql.slice(qualPlan.nextCursor, qualPlan.nextCursor + 7)).toBe(".active");
  });

  it("handles multi-JOIN queries without touching sibling aliases or unrelated columns", () => {
    const sql = "SELECT u.id, o.total, COALESCE(p.label, u.name) FROM users u JOIN orders o ON o.user_id = u.id LEFT JOIN profiles p ON p.user_id = u.id GROUP BY u.id, o.total HAVING SUM(o.total) > 0";
    const { output, target } = renameAt(sql, "o.total", "ord");

    expect(target?.occurrences).toHaveLength(5);
    expect(output).toBe("SELECT u.id, ord.total, COALESCE(p.label, u.name) FROM users u JOIN orders ord ON ord.user_id = u.id LEFT JOIN profiles p ON p.user_id = u.id GROUP BY u.id, ord.total HAVING SUM(ord.total) > 0");
  });

  it("renames an unreferenced alias declaration cleanly", () => {
    const sql = "SELECT id FROM users u";
    const target = resolveSqlAliasRenameTarget(sql, sql.length);
    expect(target?.occurrences).toHaveLength(1);
    const plan = buildSqlAliasRenamePlan(sql, target!, "usr");
    expect(plan.ok && applySqlAliasRenameEdits(sql, plan.edits)).toBe("SELECT id FROM users usr");
  });

  it("renames derived table aliases and preserves correlation column lists", () => {
    const sql = "SELECT sub.uid FROM (SELECT u.id FROM users u) AS sub(uid) WHERE sub.uid > 10";
    const { output } = renameAt(sql, "sub.uid", "active_u");
    expect(output).toBe("SELECT active_u.uid FROM (SELECT u.id FROM users u) AS active_u(uid) WHERE active_u.uid > 10");
  });

  it("respects grouped parenthesized join scopes and transparent unaliased parenthesized joins", () => {
    const aliasedGroup = "SELECT g.id FROM (users a JOIN orders b ON a.id = b.user_id) g WHERE g.id > 0";
    expect(renameAt(aliasedGroup, "g.id", "grp").output).toBe("SELECT grp.id FROM (users a JOIN orders b ON a.id = b.user_id) grp WHERE grp.id > 0");
    expect(renameAt(aliasedGroup, "a.id", "usr").output).toBe("SELECT g.id FROM (users usr JOIN orders b ON usr.id = b.user_id) g WHERE g.id > 0");

    const transparentGroup = "SELECT a.id FROM (users a JOIN orders b ON a.id = b.user_id)";
    expect(renameAt(transparentGroup, "a.id", "usr").output).toBe("SELECT usr.id FROM (users usr JOIN orders b ON usr.id = b.user_id)");
  });

  it("isolates shadowed aliases in nested subqueries", () => {
    const sql = "SELECT u.id FROM users u WHERE u.id IN (SELECT u.user_id FROM user_roles u WHERE u.role = 'admin')";

    // Rename outer `u`
    const outer = renameAt(sql, "u.id", "outer_u", {}, 0);
    expect(outer.output).toBe("SELECT outer_u.id FROM users outer_u WHERE outer_u.id IN (SELECT u.user_id FROM user_roles u WHERE u.role = 'admin')");

    // Rename inner `u`
    const inner = renameAt(sql, "u.user_id", "inner_u");
    expect(inner.output).toBe("SELECT u.id FROM users u WHERE u.id IN (SELECT inner_u.user_id FROM user_roles inner_u WHERE inner_u.role = 'admin')");
  });

  it("updates correlated outer alias references inside subqueries and blocks shadowing conflicts in both directions", () => {
    const sql = "SELECT u.id FROM users u WHERE EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id)";

    // Renaming outer `u` updates the correlated `u.id` inside the EXISTS subquery.
    const renamedOuter = renameAt(sql, "u.id", "usr", {}, 0);
    expect(renamedOuter.output).toBe("SELECT usr.id FROM users usr WHERE EXISTS (SELECT 1 FROM orders o WHERE o.user_id = usr.id)");

    // Renaming outer `u` to `o` would be shadowed by inner `orders o` -> must reject!
    const outerConflict = renameAt(sql, "u.id", "o", {}, 0);
    expect(outerConflict.plan).toEqual({ ok: false, reason: "conflict", detail: "o" });

    // Renaming inner `o` to `u` would shadow the correlated outer `u.id` -> must reject!
    const innerConflict = renameAt(sql, "o.user_id", "u");
    expect(innerConflict.plan).toEqual({ ok: false, reason: "conflict", detail: "u" });

    // When outer `u` is NOT referenced inside the subquery, renaming outer `u` to `o` is allowed.
    const uncorrelated = "SELECT u.id FROM users u WHERE u.id IN (SELECT o.user_id FROM orders o)";
    expect(renameAt(uncorrelated, "u.id", "o", {}, 0).output).toBe("SELECT o.id FROM users o WHERE o.id IN (SELECT o.user_id FROM orders o)");
  });

  it("supports CTE names, CTE body aliases, recursive CTEs, and avoids renaming shadowed physical tables", () => {
    // 1. CTE alias vs CTE name
    const cteSql = "WITH active_users AS (SELECT u.id FROM users u) SELECT au.id FROM active_users au WHERE au.id > 0";
    expect(renameAt(cteSql, "u.id", "usr").output).toBe("WITH active_users AS (SELECT usr.id FROM users usr) SELECT au.id FROM active_users au WHERE au.id > 0");
    expect(renameAt(cteSql, "au.id", "a").output).toBe("WITH active_users AS (SELECT u.id FROM users u) SELECT a.id FROM active_users a WHERE a.id > 0");
    expect(renameAt(cteSql, "active_users", "enabled_users").output).toBe("WITH enabled_users AS (SELECT u.id FROM users u) SELECT au.id FROM enabled_users au WHERE au.id > 0");

    // 2. Unaliased CTE references + schema-qualified physical table with same name stays untouched
    const unaliasedCte = "WITH cte AS (SELECT id FROM users) SELECT cte.id, o.id FROM cte JOIN other_schema.cte o ON o.id = cte.id";
    expect(renameAt(unaliasedCte, "cte.id", "base_cte").output).toBe("WITH base_cte AS (SELECT id FROM users) SELECT base_cte.id, o.id FROM base_cte JOIN other_schema.cte o ON o.id = base_cte.id");

    // 3. Non-recursive CTE with same name as physical table inside its body: physical table stays untouched
    const sameNamePhysical = "WITH orders AS (SELECT id FROM orders WHERE status = 'paid') SELECT orders.id FROM orders";
    expect(renameAt(sameNamePhysical, "orders", "paid_orders", {}, 0).output).toBe("WITH paid_orders AS (SELECT id FROM orders WHERE status = 'paid') SELECT paid_orders.id FROM paid_orders");

    // 4. Recursive CTE renames self-reference inside body as well as outer query
    const recursiveCte = "WITH RECURSIVE tree AS (SELECT id, parent_id FROM nodes UNION ALL SELECT n.id, n.parent_id FROM nodes n JOIN tree t ON t.id = n.parent_id) SELECT tree.id FROM tree";
    expect(renameAt(recursiveCte, "tree", "hierarchy", {}, 0).output).toBe("WITH RECURSIVE hierarchy AS (SELECT id, parent_id FROM nodes UNION ALL SELECT n.id, n.parent_id FROM nodes n JOIN hierarchy t ON t.id = n.parent_id) SELECT hierarchy.id FROM hierarchy");

    // 5. Sibling CTE conflict is rejected
    const twoCtes = "WITH a AS (SELECT 1 AS id), b AS (SELECT a.id FROM a) SELECT b.id FROM b";
    expect(renameAt(twoCtes, "a.id", "b").plan).toEqual({ ok: false, reason: "conflict", detail: "b" });
  });

  it("blocks CTE names that would capture unqualified tables anywhere in scope, even when aliased", () => {
    const sql = "WITH src AS (SELECT 1 AS id) SELECT * FROM src s JOIN orders o ON s.id = o.id";
    const conflict = { ok: false, reason: "conflict", detail: "orders" };
    expect(renameAt(sql, "src", "orders").plan).toEqual(conflict);
    expect(renameAt("WITH src AS (SELECT 1 AS id) SELECT * FROM src UNION ALL SELECT * FROM orders", "src", "orders").plan).toEqual(conflict);
    expect(renameAt("WITH src AS (SELECT 1 AS id), q AS (SELECT * FROM orders o) SELECT * FROM src", "src", "orders").plan).toEqual(conflict);

    const qualified = sql.replace("JOIN orders", "JOIN public.orders");
    expect(renameAt(qualified, "src", "orders").output).toBe(qualified.replaceAll("src", "orders"));
    const body = "WITH src AS (SELECT * FROM orders o) SELECT * FROM src";
    expect(renameAt(body, "src", "orders").output).toBe(body.replaceAll("src", "orders"));
  });

  it("isolates UNION branches and multiple statements separated by semicolons", () => {
    const unionSql = "SELECT u.id FROM users u UNION ALL SELECT u.id FROM admins u";
    expect(renameAt(unionSql, "u.id", "usr", {}, 0).output).toBe("SELECT usr.id FROM users usr UNION ALL SELECT u.id FROM admins u");
    expect(renameAt(unionSql, "u.id", "adm", {}, 1).output).toBe("SELECT u.id FROM users u UNION ALL SELECT adm.id FROM admins adm");

    const multiStmt = "SELECT u.id FROM users u; SELECT u.name FROM orders u;";
    expect(renameAt(multiStmt, "u.id", "usr").output).toBe("SELECT usr.id FROM users usr; SELECT u.name FROM orders u;");
    expect(renameAt(multiStmt, "u.name", "ord").output).toBe("SELECT u.id FROM users u; SELECT ord.name FROM orders ord;");
  });

  it("never corrupts string literals, comments, braced parameters, schema qualifiers, or routine calls", () => {
    const sql = ["-- u.id in line comment", "/* u.name in block comment */", "SELECT u.id, 'u.id' AS literal_col, ${u.id} AS param_col, u.fn(u.val)", "FROM u.users u -- trailing u.id", "WHERE u.status = 'u.status'"].join("\n");

    const target = resolveSqlAliasRenameTarget(sql, sql.indexOf("SELECT u.id") + 7, {
      databaseType: "mysql",
      parameterOptions: { dollarBrace: true },
    });
    expect(target).not.toBeNull();
    const plan = buildSqlAliasRenamePlan(sql, target!, "usr", {
      databaseType: "mysql",
      parameterOptions: { dollarBrace: true },
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(applySqlAliasRenameEdits(sql, plan.edits)).toBe(["-- u.id in line comment", "/* u.name in block comment */", "SELECT usr.id, 'u.id' AS literal_col, ${u.id} AS param_col, u.fn(usr.val)", "FROM u.users usr -- trailing u.id", "WHERE usr.status = 'u.status'"].join("\n"));

    // Cursor inside string literal or comment returns null
    expect(resolveSqlAliasRenameTarget(sql, sql.indexOf("'u.id'") + 1)).toBeNull();
    expect(resolveSqlAliasRenameTarget(sql, sql.indexOf("u.id in line"))).toBeNull();
  });

  it("supports UPDATE, DELETE (including MySQL multi-table and T-SQL UPDATE FROM), and MERGE statements", () => {
    const mysqlUpdate = "UPDATE users u JOIN orders o ON o.user_id = u.id SET u.status = 'paid' WHERE o.total > 100";
    expect(renameAt(mysqlUpdate, "u.status", "usr", { databaseType: "mysql" }).output).toBe("UPDATE users usr JOIN orders o ON o.user_id = usr.id SET usr.status = 'paid' WHERE o.total > 100");

    const pgUpdate = "UPDATE users AS u SET name = o.name FROM orders o WHERE o.user_id = u.id RETURNING u.id";
    expect(renameAt(pgUpdate, "u.id", "usr", { databaseType: "postgres" }).output).toBe("UPDATE users AS usr SET name = o.name FROM orders o WHERE o.user_id = usr.id RETURNING usr.id");

    const tsqlUpdate = "UPDATE u SET u.status = 1 FROM users u WHERE u.id = 1";
    expect(renameAt(tsqlUpdate, "u.status", "usr", { databaseType: "sqlserver" }).output).toBe("UPDATE usr SET usr.status = 1 FROM users usr WHERE usr.id = 1");

    const mysqlDelete = "DELETE u FROM users u JOIN orders o ON o.user_id = u.id WHERE o.cancelled = 1";
    expect(renameAt(mysqlDelete, "u.id", "usr", { databaseType: "mysql" }).output).toBe("DELETE usr FROM users usr JOIN orders o ON o.user_id = usr.id WHERE o.cancelled = 1");

    const pgDelete = "DELETE FROM users AS u USING orders o WHERE o.user_id = u.id RETURNING u.id";
    expect(renameAt(pgDelete, "u.id", "usr", { databaseType: "postgres" }).output).toBe("DELETE FROM users AS usr USING orders o WHERE o.user_id = usr.id RETURNING usr.id");

    const mergeSql = "MERGE INTO target t USING source s ON t.id = s.id WHEN MATCHED THEN UPDATE SET t.val = s.val";
    expect(renameAt(mergeSql, "t.val", "tgt", { databaseType: "postgres" }).output).toBe("MERGE INTO target tgt USING source s ON tgt.id = s.id WHEN MATCHED THEN UPDATE SET tgt.val = s.val");
  });

  it("validates empty, invalid, reserved, dialect-quoted, and conflicting identifiers accurately", () => {
    const sql = "SELECT u.id, o.total FROM users u JOIN orders o ON o.user_id = u.id JOIN audit_log ON audit_log.uid = u.id";
    const target = resolveSqlAliasRenameTarget(sql, sql.indexOf("u.id"), { databaseType: "mysql" })!;

    expect(buildSqlAliasRenamePlan(sql, target, "", { databaseType: "mysql" })).toEqual({ ok: false, reason: "empty" });
    expect(buildSqlAliasRenamePlan(sql, target, "   ", { databaseType: "mysql" })).toEqual({ ok: false, reason: "empty" });

    for (const invalid of ["a b", "123", "a.b", "a;DROP", "a@b", "'u'", "``", "`unclosed", '"order"', "[order]"]) {
      expect(buildSqlAliasRenamePlan(sql, target, invalid, { databaseType: "mysql" }), `mysql invalid: ${invalid}`).toEqual({ ok: false, reason: "invalid" });
    }

    for (const reserved of ["select", "ORDER", "where", "from", "join"]) {
      expect(buildSqlAliasRenamePlan(sql, target, reserved, { databaseType: "mysql" })).toEqual({ ok: false, reason: "reserved", detail: reserved });
    }

    // Conflicts with sibling alias `o` (case-insensitive in MySQL) and unaliased table `audit_log`
    expect(buildSqlAliasRenamePlan(sql, target, "o", { databaseType: "mysql" })).toEqual({ ok: false, reason: "conflict", detail: "o" });
    expect(buildSqlAliasRenamePlan(sql, target, "O", { databaseType: "mysql" })).toEqual({ ok: false, reason: "conflict", detail: "O" });
    expect(buildSqlAliasRenamePlan(sql, target, "`O`", { databaseType: "mysql" })).toEqual({ ok: false, reason: "conflict", detail: "`O`" });
    expect(buildSqlAliasRenamePlan(sql, target, "audit_log", { databaseType: "mysql" })).toEqual({ ok: false, reason: "conflict", detail: "audit_log" });

    // Dialect-quoted reserved keyword & spaces succeed in matching dialect
    const mysqlQuoted = buildSqlAliasRenamePlan(sql, target, "`order`", { databaseType: "mysql" });
    expect(mysqlQuoted.ok).toBe(true);
    if (mysqlQuoted.ok) {
      expect(applySqlAliasRenameEdits(sql, mysqlQuoted.edits)).toBe("SELECT `order`.id, o.total FROM users `order` JOIN orders o ON o.user_id = `order`.id JOIN audit_log ON audit_log.uid = `order`.id");
    }

    // PostgreSQL allows double-quoted identifiers and keeps quoted case distinct from unquoted `o`
    const pgTarget = resolveSqlAliasRenameTarget(sql, sql.indexOf("u.id"), { databaseType: "postgres" })!;
    expect(buildSqlAliasRenamePlan(sql, pgTarget, '"order"', { databaseType: "postgres" }).ok).toBe(true);
    expect(buildSqlAliasRenamePlan(sql, pgTarget, '"O"', { databaseType: "postgres" }).ok).toBe(true);
    expect(buildSqlAliasRenamePlan(sql, pgTarget, "O", { databaseType: "postgres" })).toEqual({ ok: false, reason: "conflict", detail: "O" });
    expect(buildSqlAliasRenamePlan(sql, pgTarget, "`order`", { databaseType: "postgres" })).toEqual({ ok: false, reason: "invalid" });

    // SQL Server allows bracket-quoted identifiers
    const mssqlTarget = resolveSqlAliasRenameTarget(sql, sql.indexOf("u.id"), { databaseType: "sqlserver" })!;
    expect(buildSqlAliasRenamePlan(sql, mssqlTarget, "[my alias]", { databaseType: "sqlserver" }).ok).toBe(true);
    expect(buildSqlAliasRenamePlan(sql, mssqlTarget, "`my alias`", { databaseType: "sqlserver" })).toEqual({ ok: false, reason: "invalid" });

    // Unicode identifier succeeds
    expect(buildSqlAliasRenamePlan(sql, target, "用户表", { databaseType: "mysql" }).ok).toBe(true);

    // Same text is a clean no-op; casing change on same alias is allowed
    const noop = buildSqlAliasRenamePlan(sql, target, "u", { databaseType: "mysql" });
    expect(noop).toMatchObject({ ok: true, changed: false, edits: [] });
    const reCase = buildSqlAliasRenamePlan(sql, target, "U", { databaseType: "mysql" });
    expect(reCase).toMatchObject({ ok: true, changed: true });
  });

  it("refuses unsafe or ambiguous SQL and non-SQL dialects", () => {
    expect(resolveSqlAliasRenameTarget("SELECT u.id FROM users u WHERE u.name = 'unclosed", 7, { databaseType: "mysql" })).toBeNull();
    expect(resolveSqlAliasRenameTarget("SELECT /* unclosed u.id FROM users u", 20)).toBeNull();
    expect(resolveSqlAliasRenameTarget("SELECT * FROM (SELECT u.id FROM users u", 22)).toBeNull();
    expect(resolveSqlAliasRenameTarget("SELECT u.id FROM users u JOIN logs u ON u.id = u.id", 7)).toBeNull();
    expect(resolveSqlAliasRenameTarget("SELECT u.id FROM users u", 7, { databaseType: "salesforce" })).toBeNull();
    expect(resolveSqlAliasRenameTarget("SELECT u.id FROM users u", 9)).toBeNull(); // cursor on `id`, not `u`
  });

  it("applies all edits in one atomic CodeMirror transaction that undoes in a single Cmd/Ctrl+Z step", () => {
    const initial = "SELECT u.id, u.name FROM users u WHERE u.active = 1";
    let state = EditorState.create({
      doc: initial,
      extensions: [history()],
    });

    const target = resolveSqlAliasRenameTarget(initial, initial.indexOf("u.name"))!;
    const plan = buildSqlAliasRenamePlan(initial, target, "usr");
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;

    state = state.update({
      changes: plan.edits.map((edit) => ({ from: edit.start, to: edit.end, insert: edit.newText })),
      selection: { anchor: plan.nextCursor },
      userEvent: "input.renameAlias",
    }).state;

    expect(state.doc.toString()).toBe("SELECT usr.id, usr.name FROM users usr WHERE usr.active = 1");
    expect(state.selection.main.head).toBe(plan.nextCursor);
    expect(undoDepth(state)).toBe(1);

    const undone = undo({
      state,
      dispatch: (transaction) => {
        state = transaction.state;
      },
    });
    expect(undone).toBe(true);
    expect(state.doc.toString()).toBe(initial);
    expect(undoDepth(state)).toBe(0);
  });
});
