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
});
