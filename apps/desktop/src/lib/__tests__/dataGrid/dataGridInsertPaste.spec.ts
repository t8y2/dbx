import { describe, expect, it } from "vitest";

import { parseInsertStatementPaste, parseInsertStatementPasteInBatches } from "@/lib/dataGrid/dataGridInsertPaste";
import { DataGridClipboardCapacityError } from "@/lib/dataGrid/dataGridRowPreparation";

describe("parseInsertStatementPaste", () => {
  it("rejects excessive logical tuples in a single SQL line without a spread stack overflow", () => {
    const text = `INSERT INTO t VALUES ${Array.from({ length: 200_000 }, () => "(1)").join(",")}`;
    expect(() => parseInsertStatementPaste(text)).toThrow(DataGridClipboardCapacityError);
  });

  it("bounds cells while parsing a wide tuple and rows across statements", () => {
    expect(() => parseInsertStatementPaste("INSERT INTO t VALUES (1,2,3)", { maxCells: 2 })).toThrow(DataGridClipboardCapacityError);
    expect(() => parseInsertStatementPaste("INSERT INTO t VALUES (1); INSERT INTO t VALUES (2)", { maxRows: 1 })).toThrow(DataGridClipboardCapacityError);
  });

  it("can cancel before allocating rows during a long SQL literal scan", async () => {
    const controller = new AbortController();
    const progress: number[] = [];
    const text = `INSERT INTO t VALUES ('${"a".repeat(1_000_000)}')`;
    const parsed = await parseInsertStatementPasteInBatches(text, {
      signal: controller.signal,
      onProgress: ({ completed, phase }) => {
        expect(phase).toBe("parsing");
        progress.push(completed);
        if (completed > 0) controller.abort();
      },
    });
    expect(parsed).toBeNull();
    expect(progress.at(-1)).toBeLessThan(text.length);
  });

  it("parses a large SQL batch completely through the asynchronous path", async () => {
    const text = `INSERT INTO t (a) VALUES ${Array.from({ length: 5000 }, (_, i) => `(${i})`).join(",")}`;
    const progress: number[] = [];
    const parsed = await parseInsertStatementPasteInBatches(text, { onProgress: ({ completed }) => progress.push(completed) });
    expect(parsed?.rows).toHaveLength(5000);
    expect(parsed?.rows.at(-1)).toEqual(["4999"]);
    expect(progress.length).toBeGreaterThan(2);
  });

  it("returns null for non-INSERT text", () => {
    expect(parseInsertStatementPaste("name\tage\nalice\t30")).toBeNull();
    expect(parseInsertStatementPaste("SELECT * FROM users")).toBeNull();
    expect(parseInsertStatementPaste("")).toBeNull();
  });

  it("parses a single statement with an explicit column list", () => {
    const parsed = parseInsertStatementPaste("INSERT INTO users (name, age, bio) VALUES ('Alice', 30, NULL)");
    expect(parsed).not.toBeNull();
    expect(parsed?.columnNames).toEqual(["name", "age", "bio"]);
    expect(parsed?.rows).toEqual([["Alice", "30", null]]);
  });

  it("parses a statement without a column list", () => {
    const parsed = parseInsertStatementPaste("insert into users values (1, 'bob', NULL)");
    expect(parsed?.columnNames).toBeNull();
    expect(parsed?.rows).toEqual([["1", "bob", null]]);
  });

  it("parses multi-row VALUES tuples", () => {
    const parsed = parseInsertStatementPaste("INSERT INTO t (a, b) VALUES (1, 'x'), (2, 'y'), (3, 'z')");
    expect(parsed?.rows).toEqual([
      ["1", "x"],
      ["2", "y"],
      ["3", "z"],
    ]);
  });

  it("unescapes doubled single quotes inside string literals", () => {
    const parsed = parseInsertStatementPaste("INSERT INTO t (a) VALUES ('it''s ok')");
    expect(parsed?.rows).toEqual([["it's ok"]]);
  });

  it("unescapes MySQL backslash escapes inside string literals", () => {
    const parsed = parseInsertStatementPaste("INSERT INTO t (a, b, c, d) VALUES ('It\\'s', 'line1\\nline2', 'back\\\\slash', 'tab\\there')");
    expect(parsed?.rows).toEqual([["It's", "line1\nline2", "back\\slash", "tab\there"]]);
  });

  it.each(["postgres", "sqlite", "oracle", "dameng", "sqlserver"] as const)("keeps backslashes in plain %s string literals", async (databaseType) => {
    const text = String.raw`INSERT INTO t (a, b, c) VALUES ('C:\temp\new', N'^\d+$', 'C:\logs\'); INSERT INTO t (a, b, c) VALUES ('it''s', '\', 'x')`;
    const rows = [
      [String.raw`C:\temp\new`, String.raw`^\d+$`, "C:\\logs\\"],
      ["it's", "\\", "x"],
    ];
    expect(parseInsertStatementPaste(text, {}, databaseType)?.rows).toEqual(rows);
    expect((await parseInsertStatementPasteInBatches(text, {}, {}, databaseType))?.rows).toEqual(rows);
  });

  it.each([
    [String.raw`E'C:\\temp\\new'`, String.raw`C:\temp\new`],
    [String.raw`e'it''s\'; (ok)'`, "it's'; (ok)"],
    [String.raw`E'a\x1Ab\\x1A\n'`, "a\x1ab\\x1A\n"],
    [String.raw`E'\u4f60'`, String.raw`E'\u4f60'`],
    [String.raw`E'a\n' || 'b'`, String.raw`E'a\n' || 'b'`],
  ])("reads the PostgreSQL escape string %s", (literal, value) => {
    const parsed = parseInsertStatementPaste(String.raw`INSERT INTO t (a, b) VALUES (${literal}, 'a\b')`, {}, "postgres");
    expect(parsed?.rows).toEqual([[value, String.raw`a\b`]]);
  });

  it.each([
    [String.raw`('It\'s', 'Tom\'s', 42)`, [["It's", "Tom's", "42"]]],
    [String.raw`('It\'s'), ('a\\b')`, [["It's"], [String.raw`a\b`]]],
    [String.raw`('f(\')', 'g(\')')`, [["f(')", "g(')"]]],
    [String.raw`('a\', b', 'c\', d')`, [["a', b", "c', d"]]],
    [String.raw`('a\', \'b')`, [["a', 'b"]]],
    [String.raw`('James\'', 'x')`, [["James'", "x"]]],
    [
      String.raw`('a\')/*', 'b'), ('c', 'd')`,
      [
        ["a')/*", "b"],
        ["c", "d"],
      ],
    ],
    [String.raw`('a\') -- b', 'c')`, [["a') -- b", "c"]]],
  ])("still reads MySQL quote escapes pasted into PostgreSQL: %s", (values, rows) => {
    expect(parseInsertStatementPaste(`INSERT INTO t VALUES ${values}`, {}, "postgres")?.rows).toEqual(rows);
  });

  it("keeps backslashes in PostgreSQL statements with expressions and clauses", () => {
    const text = String.raw`INSERT INTO t (a, b) VALUES ('C:\temp\new', CASE WHEN true THEN 'x' ELSE 'y' END) ON CONFLICT (a) DO UPDATE SET b = 'n' WHERE t.a <> ''`;
    expect(parseInsertStatementPaste(text, {}, "postgres")?.rows).toEqual([[String.raw`C:\temp\new`, "CASE WHEN true THEN 'x' ELSE 'y' END"]]);
  });

  it.each(["mysql", "goldendb", "clickhouse", "tdengine"] as const)("unescapes backslashes in %s string literals", (databaseType) => {
    const parsed = parseInsertStatementPaste(String.raw`INSERT INTO t (a, b) VALUES ('C:\\temp\\new', 'It\'s')`, {}, databaseType);
    expect(parsed?.rows).toEqual([[String.raw`C:\temp\new`, "It's"]]);
  });

  it("keeps an escaped quote from merging two values", () => {
    const parsed = parseInsertStatementPaste("INSERT INTO t (a, b) VALUES ('It\\'s', 'ok')");
    expect(parsed?.rows).toEqual([["It's", "ok"]]);
  });

  it("reads double-quoted strings as string values", () => {
    const parsed = parseInsertStatementPaste("INSERT INTO t (a) VALUES (\"plain 'text'\")");
    expect(parsed?.rows).toEqual([["plain 'text'"]]);
  });

  it("strips typed-literal keywords and national prefixes from quoted values", () => {
    const parsed = parseInsertStatementPaste("INSERT INTO t (a, b, c) VALUES (TIMESTAMP '2024-01-01 10:00:00', DATE '2024-01-01', N'nebula')");
    expect(parsed?.rows).toEqual([["2024-01-01 10:00:00", "2024-01-01", "nebula"]]);
  });

  it("supports multiple statements separated by semicolons", () => {
    const parsed = parseInsertStatementPaste("INSERT INTO t (a) VALUES (1); INSERT INTO t (a) VALUES (2);");
    expect(parsed?.rows).toEqual([["1"], ["2"]]);
    expect(parsed?.columnNames).toEqual(["a"]);
  });

  it("drops column alignment when statements disagree on column lists", () => {
    const parsed = parseInsertStatementPaste("INSERT INTO t (a) VALUES (1); INSERT INTO t (b) VALUES (2);");
    expect(parsed?.rows).toEqual([["1"], ["2"]]);
    expect(parsed?.columnNames).toBeNull();
  });

  it("keeps embedded commas, parens, and newlines inside string literals", () => {
    const parsed = parseInsertStatementPaste("INSERT INTO t (a, b) VALUES ('hello, world', 'line1\nline2 (x)')");
    expect(parsed?.rows).toEqual([["hello, world", "line1\nline2 (x)"]]);
  });

  it("keeps function calls and numeric tokens verbatim for cell coercion", () => {
    const parsed = parseInsertStatementPaste("INSERT INTO t (a, b, c) VALUES (NOW(), -12.5, 0xFF)");
    expect(parsed?.rows).toEqual([["NOW()", "-12.5", "0xFF"]]);
  });

  it("skips SQL comments", () => {
    const parsed = parseInsertStatementPaste("-- lead comment\nINSERT INTO t (a) /* block */ VALUES (1) -- trailing");
    expect(parsed?.rows).toEqual([["1"]]);
  });

  it("handles quoted identifiers for table and column names", () => {
    const parsed = parseInsertStatementPaste('INSERT INTO "my table" ("select", `order`) VALUES (1, 2)');
    expect(parsed?.columnNames).toEqual(["select", "order"]);
    expect(parsed?.rows).toEqual([["1", "2"]]);
  });

  it("handles dot-separated quoted table references with and without column lists", () => {
    const backtickQualified = parseInsertStatementPaste("INSERT INTO `db`.`t` (a) VALUES (1)");
    expect(backtickQualified?.columnNames).toEqual(["a"]);
    expect(backtickQualified?.rows).toEqual([["1"]]);

    const doubleQuoteQualified = parseInsertStatementPaste('INSERT INTO "s"."t" (a, b) VALUES (1, 2)');
    expect(doubleQuoteQualified?.columnNames).toEqual(["a", "b"]);
    expect(doubleQuoteQualified?.rows).toEqual([["1", "2"]]);

    const bracketQualified = parseInsertStatementPaste("INSERT INTO [db].[dbo].[t] (a) VALUES (1)");
    expect(bracketQualified?.columnNames).toEqual(["a"]);
    expect(bracketQualified?.rows).toEqual([["1"]]);

    const noColumnsBacktick = parseInsertStatementPaste("INSERT INTO `db`.`t` VALUES (1, 'hello')");
    expect(noColumnsBacktick?.columnNames).toBeNull();
    expect(noColumnsBacktick?.rows).toEqual([["1", "hello"]]);

    const noColumnsDoubleQuote = parseInsertStatementPaste('INSERT INTO "s"."t" VALUES (1, \'hello\')');
    expect(noColumnsDoubleQuote?.columnNames).toBeNull();
    expect(noColumnsDoubleQuote?.rows).toEqual([["1", "hello"]]);

    const spacedDots = parseInsertStatementPaste("INSERT INTO `db` . `t` (a) VALUES (1)");
    expect(spacedDots?.columnNames).toEqual(["a"]);
    expect(spacedDots?.rows).toEqual([["1"]]);

    const multiStatementQualified = parseInsertStatementPaste("INSERT INTO `db`.`t` (a) VALUES (1); INSERT INTO `db`.`t` (a) VALUES (2);");
    expect(multiStatementQualified?.columnNames).toEqual(["a"]);
    expect(multiStatementQualified?.rows).toEqual([["1"], ["2"]]);
  });

  it("returns null for INSERT ... SELECT", () => {
    expect(parseInsertStatementPaste("INSERT INTO t (a) SELECT a FROM other")).toBeNull();
  });

  it("returns null when VALUES tuples are missing", () => {
    expect(parseInsertStatementPaste("INSERT INTO t (a) VALUES")).toBeNull();
  });
});
