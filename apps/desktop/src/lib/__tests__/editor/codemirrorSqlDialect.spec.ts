import { EditorState } from "@codemirror/state";
import { sqlRegionDialect, sqlRegionFoldRanges } from "@/lib/editor/sqlRegionFoldRanges";
import { computeBlockFoldRanges } from "@/lib/editor/codemirrorSqlBlockFolding";
import { analyzeSqlStatements } from "@/lib/sql/sqlStatementAnalysis";
import { describe, expect, it } from "vitest";
import * as langSql from "@codemirror/lang-sql";
import { createDbxCodeMirrorSqlDialect, sqlRegionDialectSpec, postgresKeywordSyntaxTerms, sqlServerBuiltinSyntaxTerms } from "@/lib/editor/codemirrorSqlDialect";
import type { DatabaseType } from "@/types/database";

function nodeNameAt(dialect: langSql.SQLDialect, statement: string, word: string): string | undefined {
  const cursor = dialect.language.parser.parse(statement).cursor();

  do {
    if (statement.slice(cursor.from, cursor.to) === word) return cursor.name;
  } while (cursor.next());

  return undefined;
}

describe("codemirrorSqlDialect", () => {
  it.each([
    ["oracle", "SELECT NVL(\"name\", 'n/a') FROM t", '"name"', "QuotedIdentifier"],
    ["mysql", "SELECT IFNULL(`name`, 'n/a') FROM t", "`name`", "QuotedIdentifier"],
    ["postgres", "SELECT now(), data #>> '{name}' FROM t", "now", "Builtin"],
    ["sqlserver", "SELECT GETDATE() FROM #temp", "#temp", "SpecialVar"],
  ] as const)("uses the %s lexer for Kingbase without replacing its physical type", (mode, sql, token, expected) => {
    expect(nodeNameAt(createDbxCodeMirrorSqlDialect(langSql, mode, "kingbase"), sql, token)).toBe(expected);
  });

  it.each([
    ["mysql", "`", "`"],
    ["sqlserver", "[", "]"],
    ["postgres", '"', '"'],
    ["oracle", '"', '"'],
  ] as const)("keeps region markers inside Kingbase %s identifiers out of foreground and background folds", (mode, open, close) => {
    const sql = [`SELECT ${open}name`, "-- region hidden", "value", "-- endregion", `${close};`, "-- region visible", "SELECT 1;", "-- endregion"].join("\n");
    const dialect = createDbxCodeMirrorSqlDialect(langSql, mode, "kingbase");
    const state = EditorState.create({ doc: sql, extensions: [langSql.sql({ dialect }), sqlRegionDialect.of(sqlRegionDialectSpec(dialect, mode, "kingbase"))] });
    expect([...sqlRegionFoldRanges(state).keys()]).toEqual([6]);
    const background = analyzeSqlStatements({ sql, databaseType: "kingbase", syntaxDialect: mode, includeFolds: true });
    expect(background.folds?.has(2)).toBe(false);
    expect(background.folds?.get(6)).toEqual(sqlRegionFoldRanges(state).get(6));
  });

  it("folds hash-prefixed markers only outside a Kingbase MySQL quoted identifier", () => {
    const sql = ["SELECT `name", "-- #region hidden", "value", "-- #endregion", "`;", "-- #region visible", "SELECT 1;", "-- #endregion"].join("\n");
    const dialect = createDbxCodeMirrorSqlDialect(langSql, "mysql", "kingbase");
    const state = EditorState.create({ doc: sql, extensions: [langSql.sql({ dialect }), sqlRegionDialect.of(sqlRegionDialectSpec(dialect, "mysql", "kingbase"))] });
    const expected = { from: state.doc.line(6).to, to: state.doc.line(8).to };
    const foreground = computeBlockFoldRanges(state, "kingbase");
    const background = analyzeSqlStatements({ sql, databaseType: "kingbase", syntaxDialect: "mysql", includeFolds: true });
    expect(foreground.has(2)).toBe(false);
    expect(background.folds?.has(2)).toBe(false);
    expect(foreground.get(6)).toEqual(expected);
    expect(background.folds?.get(6)).toEqual(expected);
  });

  it("keeps legal MyBatis placeholders from starting MySQL hash comments", () => {
    const dialect = createDbxCodeMirrorSqlDialect(langSql, "mysql", "mysql");
    const sql = ["SELECT #{value}, 'first line", "-- region A", "SELECT 1;", "-- endregion", "last line';"].join("\n");
    const enabled = EditorState.create({
      doc: sql,
      extensions: [langSql.sql({ dialect }), sqlRegionDialect.of(sqlRegionDialectSpec(dialect, "mysql", "mysql"))],
    });
    const disabled = EditorState.create({
      doc: sql,
      extensions: [langSql.sql({ dialect }), sqlRegionDialect.of(sqlRegionDialectSpec(dialect, "mysql", "mysql", { enabledSyntaxes: [] }))],
    });

    // With MyBatis enabled, the quote after the placeholder opens a multiline string.
    expect([...sqlRegionFoldRanges(enabled).keys()]).toEqual([]);
    // When disabled, #{value} is an ordinary MySQL # comment, so the later region is real.
    expect([...sqlRegionFoldRanges(disabled).keys()]).toEqual([2]);
  });

  it("recognizes multiline MyBatis placeholders and keeps invalid forms as hash comments", () => {
    const dialect = createDbxCodeMirrorSqlDialect(langSql, "mysql", "mysql");
    const multiline = ["SELECT #{", "  value", "}, 'first line", "-- region A", "SELECT 1;", "-- endregion", "last line';"].join("\n");
    const enabled = EditorState.create({
      doc: multiline,
      extensions: [langSql.sql({ dialect }), sqlRegionDialect.of(sqlRegionDialectSpec(dialect, "mysql", "mysql"))],
    });
    expect([...sqlRegionFoldRanges(enabled).keys()]).toEqual([]);

    const invalid = ["SELECT #{not-valid}, 'first line", "-- region A", "SELECT 1;", "-- endregion", "last line';"].join("\n");
    const invalidState = EditorState.create({
      doc: invalid,
      extensions: [langSql.sql({ dialect }), sqlRegionDialect.of(sqlRegionDialectSpec(dialect, "mysql", "mysql"))],
    });
    expect([...sqlRegionFoldRanges(invalidState).keys()]).toEqual([2]);
  });

  it("continues to recognize ordinary MySQL hash comments", () => {
    const dialect = createDbxCodeMirrorSqlDialect(langSql, "mysql", "mysql");
    const sql = ["SELECT 1 # ordinary comment", "-- region A", "SELECT 2;", "-- endregion"].join("\n");
    const state = EditorState.create({
      doc: sql,
      extensions: [langSql.sql({ dialect }), sqlRegionDialect.of(sqlRegionDialectSpec(dialect, "mysql", "mysql"))],
    });
    expect([...sqlRegionFoldRanges(state).keys()]).toEqual([2]);
  });

  it("does not let raw GoogleSQL triple strings swallow following regions", () => {
    const sql = [String.raw`SELECT r'''body\'''`, "-- region visible", "SELECT 1;", "-- endregion"].join("\n");
    const dialect = createDbxCodeMirrorSqlDialect(langSql, "mysql", "bigquery");
    const state = EditorState.create({ doc: sql, extensions: [langSql.sql({ dialect }), sqlRegionDialect.of(sqlRegionDialectSpec(dialect, "mysql", "bigquery"))] });
    expect([...sqlRegionFoldRanges(state).keys()]).toEqual([2]);
  });

  it("does not let raw GoogleSQL rb/br single- or double-quoted strings swallow following regions", () => {
    const sql = [String.raw`SELECT rb'body\', br"body\"`, "-- region visible", "SELECT 1;", "-- endregion"].join("\n");
    const dialect = createDbxCodeMirrorSqlDialect(langSql, "mysql", "bigquery");
    const state = EditorState.create({ doc: sql, extensions: [langSql.sql({ dialect }), sqlRegionDialect.of(sqlRegionDialectSpec(dialect, "mysql", "bigquery"))] });
    expect([...sqlRegionFoldRanges(state).keys()]).toEqual([2]);
  });

  it.each(["doris", "starrocks"] as const)("keeps MySQL-compatible double-dash highlighting while folding compact regions in %s", (databaseType) => {
    const dialect = createDbxCodeMirrorSqlDialect(langSql, "mysql", databaseType);
    expect(dialect.spec.spaceAfterDashes).toBe(true);
    const sql = ["--region compact", "SELECT 1;", "--endregion"].join("\n");
    const state = EditorState.create({ doc: sql, extensions: [langSql.sql({ dialect }), sqlRegionDialect.of(sqlRegionDialectSpec(dialect, "mysql", databaseType))] });
    expect([...sqlRegionFoldRanges(state).keys()]).toEqual([1]);
  });

  it("supports CnosDB region folding with conservative flat block comments", () => {
    const sql = ["/* outer", "/* inner */", "-- region visible", "SELECT 1;", "-- endregion"].join("\n");
    const dialect = createDbxCodeMirrorSqlDialect(langSql, "mysql", "cnosdb");
    const state = EditorState.create({ doc: sql, extensions: [langSql.sql({ dialect }), sqlRegionDialect.of(sqlRegionDialectSpec(dialect, "mysql", "cnosdb"))] });
    expect([...sqlRegionFoldRanges(state).keys()]).toEqual([3]);
    const background = analyzeSqlStatements({ sql, databaseType: "cnosdb", includeFolds: true });
    expect(background.folds?.get(3)).toEqual(sqlRegionFoldRanges(state).get(3));
  });

  it("uses flat block comments for generic JDBC Oracle regions", () => {
    const sql = ["SELECT 1 /* outer /* inner */", "-- region visible", "SELECT 2;", "-- endregion", "*/"].join("\n");
    const dialect = createDbxCodeMirrorSqlDialect(langSql, "oracle", "jdbc");
    const state = EditorState.create({ doc: sql, extensions: [langSql.sql({ dialect }), sqlRegionDialect.of(sqlRegionDialectSpec(dialect, "oracle", "jdbc"))] });
    expect([...sqlRegionFoldRanges(state).keys()]).toEqual([2]);
  });

  it("keeps legacy region scanning aligned with flat execution comments", () => {
    const sql = ["/* outer", "/* inner */", "-- region visible", "SELECT 1;", "-- endregion", "SELECT 2;"].join("\n");
    const dialect = createDbxCodeMirrorSqlDialect(langSql, "mysql", "saphana");
    const state = EditorState.create({ doc: sql, extensions: [langSql.sql({ dialect }), sqlRegionDialect.of(sqlRegionDialectSpec(dialect, "mysql", "saphana"))] });
    expect([...sqlRegionFoldRanges(state).keys()]).toEqual([3]);
    const background = analyzeSqlStatements({ sql, databaseType: "saphana", includeFolds: true });
    expect(background.folds?.get(3)).toEqual(sqlRegionFoldRanges(state).get(3));
  });

  it("keeps InfluxDB 3 nested comments out of region folds", () => {
    const sql = ["/* outer", "/* inner */", "-- region hidden", "SELECT 1;", "*/", "SELECT 2;"].join("\n");
    const dialect = createDbxCodeMirrorSqlDialect(langSql, "mysql", "influxdb3");
    const state = EditorState.create({ doc: sql, extensions: [langSql.sql({ dialect }), sqlRegionDialect.of(sqlRegionDialectSpec(dialect, "mysql", "influxdb3"))] });
    expect([...sqlRegionFoldRanges(state).keys()]).toEqual([]);
    const background = analyzeSqlStatements({ sql, databaseType: "influxdb3", includeFolds: true });
    expect(background.folds?.has(3)).toBe(false);
  });

  it("keeps common PostgreSQL identifier names out of keyword highlighting", () => {
    const keywords = new Set(postgresKeywordSyntaxTerms(langSql.PostgreSQL.spec.keywords || "").split(/\s+/));

    expect(keywords.has("select")).toBe(true);
    expect(keywords.has("from")).toBe(true);
    expect(keywords.has("where")).toBe(true);
    expect(keywords.has("id")).toBe(false);
    expect(keywords.has("name")).toBe(false);
    expect(keywords.has("user")).toBe(false);
    expect(keywords.has("count")).toBe(false);
  });

  it("highlights common functions dropped from Postgres/MySQL keyword lists as builtins", () => {
    const postgresBuiltins = new Set(createDbxCodeMirrorSqlDialect(langSql, "postgres", "postgres").spec.builtin?.split(/\s+/));
    const mysqlBuiltins = new Set(createDbxCodeMirrorSqlDialect(langSql, "mysql", "mysql").spec.builtin?.split(/\s+/));

    expect(postgresBuiltins.has("count")).toBe(true);
    expect(postgresBuiltins.has("to_char")).toBe(true);
    expect(mysqlBuiltins.has("ifnull")).toBe(true);
    expect(mysqlBuiltins.has("date_format")).toBe(true);
  });

  it("adds Dolt routines to highlighting without changing standard MySQL", () => {
    const doltBuiltins = new Set(createDbxCodeMirrorSqlDialect(langSql, "mysql", "mysql", "dolt").spec.builtin?.split(/\s+/));
    const mysqlBuiltins = new Set(createDbxCodeMirrorSqlDialect(langSql, "mysql", "mysql", "mysql").spec.builtin?.split(/\s+/));

    expect(doltBuiltins.has("dolt_branch")).toBe(true);
    expect(doltBuiltins.has("dolt_merge")).toBe(true);
    expect(mysqlBuiltins.has("dolt_branch")).toBe(false);
  });

  it("highlights SQL Server clause words as keywords instead of builtin functions", () => {
    const builtins = new Set(sqlServerBuiltinSyntaxTerms(langSql.MSSQL.spec.builtin || "").split(/\s+/));

    expect(builtins.has("set")).toBe(false);
    expect(builtins.has("next")).toBe(false);
    expect(builtins.has("for")).toBe(false);
    expect(builtins.has("getdate")).toBe(true);
    expect(builtins.has("count")).toBe(true);
    expect(builtins.has("left")).toBe(true);
  });

  it("tokenizes SET as a keyword for SQL Server statements", () => {
    const dialect = createDbxCodeMirrorSqlDialect(langSql, "sqlserver", "sqlserver");
    const statements = ["UPDATE users SET name = 'Alice' WHERE id = 1", "SET NOCOUNT ON", "SET @total = 5"];

    for (const statement of statements) {
      expect(nodeNameAt(dialect, statement, "SET"), statement).toBe("Keyword");
    }

    expect(nodeNameAt(dialect, "SELECT COUNT(*) FROM users", "COUNT")).toBe("Builtin");
    expect(nodeNameAt(dialect, "SELECT GETDATE()", "GETDATE")).toBe("Builtin");
  });

  it("tokenizes T-SQL temp table names instead of erroring on the hash (#8267)", () => {
    const dialect = createDbxCodeMirrorSqlDialect(langSql, "sqlserver", "sqlserver");
    const statement = "select * into #GH_GHMXK from ##global_temp where b.jssjh = @sjh";

    // `#`/`##` prefixes used to fall through to a parser error token, leaving
    // temp table names unhighlighted; they share the SpecialVar channel with
    // @@variables, whose scanner handles the doubled prefix natively.
    expect(nodeNameAt(dialect, statement, "#GH_GHMXK")).toBe("SpecialVar");
    expect(nodeNameAt(dialect, statement, "##global_temp")).toBe("SpecialVar");
    expect(nodeNameAt(dialect, statement, "@sjh")).toBe("SpecialVar");
    expect(nodeNameAt(dialect, statement, "select")).toBe("Keyword");
    expect(nodeNameAt(dialect, statement, "into")).toBe("Keyword");

    // MySQL keeps interpreting `#` as a line comment — its dialect is untouched.
    const mysql = createDbxCodeMirrorSqlDialect(langSql, "mysql", "mysql");
    expect(nodeNameAt(mysql, "SELECT a FROM t -- x\nWHERE b = 1", "WHERE")).toBe("Keyword");
  });

  it("keeps double quotes as identifier delimiters for Oracle-family dialects", () => {
    const databaseTypes: DatabaseType[] = ["oracle", "dameng", "yashandb", "oscar", "oceanbase-oracle"];

    for (const databaseType of databaseTypes) {
      expect(createDbxCodeMirrorSqlDialect(langSql, "mysql", databaseType).spec.doubleQuotedStrings, databaseType).toBe(false);
    }
  });

  it("highlights core keywords for StandardSQL-based dialects (#8123)", () => {
    // IRIS/Caché (and every other StandardSQL-based type) previously resolved
    // with an empty keyword set, so SELECT/FROM/WHERE/AND rendered as plain
    // identifiers — exactly the highlighting the #8123 report shows.
    const reporterStatement = "select di.MR_ADM\nfrom SQLUser.DHCMRInfo di\nwhere di.MR_BAH = 1942487\n  and di.MR_RYRQ >= '2023-01-01'";
    for (const databaseType of ["iris", "jdbc", "h2", "db2", "hive"] as DatabaseType[]) {
      const dialect = createDbxCodeMirrorSqlDialect(langSql, "mysql", databaseType);
      for (const keyword of ["select", "from", "where", "and"]) {
        expect(nodeNameAt(dialect, reporterStatement, keyword), `${databaseType}:${keyword}`).toBe("Keyword");
      }
    }

    // Standard-SQL types gain a vocabulary too, while ClickHouse keeps its
    // pre-existing standard-vocabulary treatment unchanged.
    expect(createDbxCodeMirrorSqlDialect(langSql, "mysql", "iris").spec.types).toBe("array binary bit boolean char character clob date decimal double float int integer interval large national nchar nclob numeric object precision real smallint time timestamp varchar varying");
    const clickhouseDialect = createDbxCodeMirrorSqlDialect(langSql, "mysql", "clickhouse");
    expect(nodeNameAt(clickhouseDialect, "SELECT x FROM t WHERE y > 1", "WHERE")).toBe("Keyword");
  });

  it("enables backslashEscapes for MySQL-family dialects and ClickHouse while keeping it disabled for standard dialects", () => {
    const backslashEscapesTypes: DatabaseType[] = ["mysql", "doris", "starrocks", "manticoresearch", "goldendb", "gbase", "clickhouse", "hive", "spark", "impala", "argo", "databend"];
    for (const databaseType of backslashEscapesTypes) {
      expect(createDbxCodeMirrorSqlDialect(langSql, "mysql", databaseType).spec.backslashEscapes, databaseType).toBe(true);
    }

    const standardTypes: DatabaseType[] = ["postgres", "sqlserver", "sqlite", "oracle", "dameng"];
    for (const databaseType of standardTypes) {
      expect(createDbxCodeMirrorSqlDialect(langSql, "mysql", databaseType).spec.backslashEscapes, databaseType).toBeUndefined();
    }
  });

  it("correctly tokenizes string literals containing escaped quotes in MySQL statements without corrupting trailing code", () => {
    const dialect = createDbxCodeMirrorSqlDialect(langSql, "mysql", "mysql");
    const statement = ["SELECT CONCAT('\\'', sl.id) id, sl.settlement_price_tax '本次结算金额含税',", "CASE sc.`type`", "    WHEN 0 THEN '物资'", "    WHEN 1 THEN '设备'", "    ELSE ''", "END AS '合同类型'"].join("\n");

    expect(nodeNameAt(dialect, statement, "'\\''")).toBe("String");
    expect(nodeNameAt(dialect, statement, "'本次结算金额含税'")).toBe("String");
    expect(nodeNameAt(dialect, statement, "CASE")).toBe("Keyword");
    expect(nodeNameAt(dialect, statement, "`type`")).toBe("QuotedIdentifier");
    expect(nodeNameAt(dialect, statement, "WHEN")).toBe("Keyword");
    expect(nodeNameAt(dialect, statement, "THEN")).toBe("Keyword");
    expect(nodeNameAt(dialect, statement, "'物资'")).toBe("String");
    expect(nodeNameAt(dialect, statement, "'设备'")).toBe("String");
    expect(nodeNameAt(dialect, statement, "''")).toBe("String");
    expect(nodeNameAt(dialect, statement, "END")).toBe("Keyword");
    expect(nodeNameAt(dialect, statement, "'合同类型'")).toBe("String");

    const doubleQuoteStatement = 'SELECT "escaped\\"quote", col FROM tbl';
    expect(nodeNameAt(dialect, doubleQuoteStatement, '"escaped\\"quote"')).toBe("String");
    expect(nodeNameAt(dialect, doubleQuoteStatement, "col")).toBe("Identifier");
  });

  it("tags QuotedIdentifier as tags.name so quoted columns/tables match unquoted identifiers (#12122)", async () => {
    const { highlightTree, tags } = await import("@lezer/highlight");
    const { HighlightStyle } = await import("@codemirror/language");

    const style = HighlightStyle.define([
      { tag: tags.keyword, color: "keyword" },
      { tag: tags.string, color: "string" },
      { tag: tags.name, color: "identifier" },
    ]);

    const mysqlDialect = createDbxCodeMirrorSqlDialect(langSql, "mysql", "mysql");
    const doc = "SELECT `quoted_col`, plain_col, 'literal_string' FROM `tbl`";
    const tree = mysqlDialect.language.parser.parse(doc);
    const classes = new Map<string, string>();
    highlightTree(tree, style, (from, to, cls) => classes.set(doc.slice(from, to), cls));

    expect(classes.get("`quoted_col`")).toBeDefined();
    expect(classes.get("`quoted_col`")).toBe(classes.get("plain_col"));
    expect(classes.get("`quoted_col`")).toBe(classes.get("`tbl`"));
    expect(classes.get("`quoted_col`")).not.toBe(classes.get("'literal_string'"));
  });
});
