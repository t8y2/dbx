import * as langSql from "@codemirror/lang-sql";
import { Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { createDbxCodeMirrorSqlDialect } from "@/lib/editor/codemirrorSqlDialect";
import { sqlFunctionNameRanges } from "@/lib/editor/codemirrorSqlFunctionHighlight";

type TestDatabaseType = "oracle" | "mysql" | "postgres";

function functionNames(doc: string, databaseType: TestDatabaseType = "oracle"): string[] {
  const dialect = createDbxCodeMirrorSqlDialect(langSql, databaseType, databaseType);
  const tree = dialect.language.parser.parse(doc);
  return sqlFunctionNameRanges(tree, Text.of(doc.split("\n"))).map((range) => doc.slice(range.from, range.to));
}

describe("sqlFunctionNameRanges", () => {
  it("handles deep indentation before punctuation and comments between names", () => {
    const indent = " ".repeat(64);
    expect(functionNames(`SELECT type\n${indent}, upper(col) FROM t`, "mysql")).toEqual(["upper"]);
    expect(functionNames(`INSERT INTO /* target */ -- table\n${indent}t (a) VALUES (1)`, "mysql")).toEqual([]);
  });

  it("recovers function calls that lang-sql tags as keywords or identifiers", () => {
    // #16791: `count`/`cast` are Keyword tokens (so they took the keyword colour) and
    // `nvl`/`upper` are Identifier tokens (so they took the field colour). The grammar
    // never emits tags.function, so the "function" theme colour was unreachable.
    expect(functionNames("SELECT count(*), nvl(a, b), upper(c) FROM t")).toEqual(["count", "nvl", "upper"]);
    expect(functionNames("SELECT cast(a AS int) FROM dual")).toEqual(["cast"]);
  });

  it("does not treat clause keywords followed by parentheses as functions", () => {
    expect(functionNames("SELECT a FROM t WHERE id IN (1, 2)")).toEqual([]);
    expect(functionNames("INSERT INTO t (a, b) VALUES (1, 2)")).toEqual([]);
    expect(functionNames("SELECT * FROM t WHERE EXISTS (SELECT 1 FROM u) AND NOT (a = b)")).toEqual([]);
    expect(functionNames("SELECT x FROM (SELECT y FROM z)")).toEqual([]);
  });

  it("does not treat table/object names followed by a column list as functions", () => {
    expect(functionNames("CREATE TABLE t (a int, b varchar(10))")).toEqual([]);
    expect(functionNames("INSERT INTO t(a, b) VALUES (1, 2)")).toEqual([]);
  });

  it("keeps dotted object names before a column list out of function calls", () => {
    expect(functionNames("INSERT INTO hr.employees (employee_id, last_name) VALUES (207, 'Gregory')")).toEqual([]);
    expect(functionNames("CREATE TABLE IF NOT EXISTS db.t (a int)", "mysql")).toEqual([]);
    expect(functionNames("CREATE OR REPLACE PROCEDURE p_owner.p_name (p_in IN NUMBER)")).toEqual([]);
    expect(functionNames("CREATE TABLE t (id INT, KEY idx_id (id), UNIQUE KEY uk (id))", "mysql")).toEqual([]);
  });

  it("still colours calls that follow a keyword-shaped column name", () => {
    expect(functionNames("SELECT type, count(*) FROM t GROUP BY type")).toEqual(["count"]);
    expect(functionNames("UPDATE t SET type = upper(type) WHERE id = 1")).toEqual(["upper"]);
    expect(functionNames("SELECT t.count(x), a.type, max(y) FROM t")).toEqual(["count", "max"]);
  });

  it("does not treat constraint, sampling and locking clauses followed by parentheses as functions", () => {
    expect(functionNames("CREATE TABLE t (id INT PRIMARY KEY (id))")).toEqual([]);
    expect(functionNames("ALTER TABLE t ADD (a INT)")).toEqual([]);
    expect(functionNames("CREATE TABLE p PARTITION BY RANGE (a) (PARTITION p1 VALUES LESS THAN (10))")).toEqual([]);
    expect(functionNames("INSERT INTO t (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET a = excluded.a", "postgres")).toEqual([]);
    expect(functionNames("WITH RECURSIVE cte (n) AS (SELECT 1) SELECT * FROM cte", "postgres")).toEqual([]);
    expect(functionNames("SELECT * FROM t TABLESAMPLE (10)", "postgres")).toEqual([]);
  });

  it("treats only a directly preceding word as introducing table position", () => {
    expect(functionNames("INSERT INTO /* target */ hr.employees (id) SELECT f(id) FROM s")).toEqual(["f"]);
    expect(functionNames("CREATE TABLE t (a int, b numeric(10, 2), c f(a))")).toEqual(["f"]);
  });

  it("ignores window/pivot modifiers that precede parentheses", () => {
    expect(functionNames("SELECT row_number() OVER (PARTITION BY a) FROM t")).toEqual(["row_number"]);
    expect(functionNames("SELECT count(*) FILTER (WHERE a > 1) FROM t")).toEqual(["count"]);
    expect(functionNames("SELECT listagg(name, ',') WITHIN GROUP (ORDER BY name) FROM t")).toEqual(["listagg"]);
  });

  it("handles qualified calls and whitespace before the parenthesis", () => {
    expect(functionNames("SELECT schema.func(x) FROM t")).toEqual(["func"]);
    expect(functionNames("SELECT count (*) FROM t")).toEqual(["count"]);
    expect(functionNames("UPDATE t SET a = f(b, g(c))")).toEqual(["f", "g"]);
  });

  it("works for other dialects that also lack function tokens", () => {
    // Dialect `Builtin` words are intentionally handled by the builtin token instead.
    expect(functionNames("SELECT my_udf(a) FROM t", "mysql")).toEqual(["my_udf"]);
    expect(functionNames("SELECT my_udf(a) FROM t", "postgres")).toEqual(["my_udf"]);
  });

  it("checks what separates two names in linear time", () => {
    // A wrapped PL/SQL line (`                             || ' -> ' || x`) puts a run of
    // spaces between two names. The separation test used to allow a run of spaces inside
    // a repetition, so a slice ending in `||` backtracked exponentially: ~30 spaces froze
    // the editor for seconds on every decoration rebuild (paste, typing, scrolling).
    const doc = `SELECT aaa\n${" ".repeat(200)}|| ' -> ' || bbb(1)\nFROM t`;
    const startedAt = performance.now();
    expect(functionNames(doc)).toEqual(["bbb"]);
    // Linear scanning needs well under a millisecond here; the old regex never returned.
    expect(performance.now() - startedAt).toBeLessThan(1000);
  });
});
