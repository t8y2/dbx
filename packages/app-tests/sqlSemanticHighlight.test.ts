import { strict as assert } from "node:assert";
import { test } from "vitest";
import * as langSql from "@codemirror/lang-sql";
import { createDbxCodeMirrorSqlDialect } from "../../apps/desktop/src/lib/editor/codemirrorSqlDialect.ts";
import { sqlSemanticHighlightSpansForSyntaxTree, sqlSemanticTableNameSpansForSyntaxTree } from "../../apps/desktop/src/lib/editor/codemirrorSqlSemanticHighlight.ts";
import { expandToSqlStatementWindow } from "../../apps/desktop/src/lib/sql/insertValueHints.ts";

test.each([
  ["string", `'${"x".repeat(40 * 1024)} FROM fake.tbl f WHERE f.id = 1'`],
  ["block comment", `/* ${"x".repeat(40 * 1024)} FROM fake.tbl f WHERE f.id = 1 */`],
])("preserves %s context when the highlight window starts inside it", (_name, suppressedSql) => {
  const sql = `SELECT ${suppressedSql} AS payload;\nSELECT pga.aggkind FROM pg_catalog.pg_aggregate pga;`;
  const realTable = sql.indexOf("pg_aggregate");
  const window = expandToSqlStatementWindow(sql, realTable, realTable + "pg_aggregate".length);
  const tree = langSql.PostgreSQL.language.parser.parse(sql);

  assert.ok(window.from > sql.indexOf(suppressedSql));
  assert.deepEqual(
    sqlSemanticTableNameSpansForSyntaxTree(sql, window, tree, { databaseType: "postgres" }).map((span) => sql.slice(span.start, span.end)),
    ["pg_aggregate"],
  );
  assert.deepEqual(
    sqlSemanticHighlightSpansForSyntaxTree(sql, window, tree, { databaseType: "postgres" }).map((span) => [span.kind, sql.slice(span.start, span.end)]),
    [
      ["alias", "pga"],
      ["schema", "pg_catalog"],
      ["table", "pg_aggregate"],
      ["alias", "pga"],
    ],
  );
});

test("masks MyBatis SqlParameter tokens so they neither miscolor aliases nor truncate MySQL lines", () => {
  const sql = "SELECT u.id FROM app.users u WHERE u.id = #{u.id} AND u.active = 1;";
  const dialect = createDbxCodeMirrorSqlDialect(langSql, "mysql", "mysql");
  const tree = dialect.language.parser.parse(sql);

  assert.deepEqual(
    sqlSemanticHighlightSpansForSyntaxTree(sql, { from: 0, to: sql.length }, tree, { databaseType: "mysql" }).map((span) => [span.kind, sql.slice(span.start, span.end)]),
    [
      ["alias", "u"],
      ["schema", "app"],
      ["table", "users"],
      ["alias", "u"],
      ["alias", "u"],
      ["alias", "u"],
    ],
  );
});
