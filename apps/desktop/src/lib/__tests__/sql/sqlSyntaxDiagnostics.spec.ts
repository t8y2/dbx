import { describe, expect, it } from "vitest";
import { appendUniqueSqlSemanticDiagnostics, buildSqlParserErrorDiagnostic, sqlSyntaxDiagnosticToSemantic, sqlTextSpanToOffsetRange } from "@/lib/sql/semantic/diagnostics";
import type { SqlSemanticDiagnostic } from "@/lib/sql/semantic/diagnostics";
import { lineColumnToOffset } from "@/lib/sql/sqlDiagnostics";
import type { SqlSyntaxDiagnostic } from "@/types/database";

const diagnostic: SqlSyntaxDiagnostic = {
  message: "Expected: an expression, found: AND",
  severity: "error",
  span: { start_line: 1, start_column: 8, end_line: 1, end_column: 10 },
  expected: ["an expression"],
  found: "AND",
};

describe("structured SQL syntax diagnostics", () => {
  it("keeps the parser's structured message, severity and range", () => {
    const mapped = sqlSyntaxDiagnosticToSemantic(diagnostic, "SELECT active AND");
    expect(mapped).toEqual({ message: diagnostic.message, severity: "error", span: diagnostic.span });
    expect(sqlTextSpanToOffsetRange("SELECT active AND", mapped.span)).toEqual({ from: 7, to: 10 });
  });

  it("converts parser Unicode columns to the editor's UTF-16 columns", () => {
    // The parser counts one column per Unicode scalar, the editor one per UTF-16
    // unit, so every preceding emoji on the same line shifts the editor column by
    // one. Read the mapped span with the editor's own conversion and the
    // decoration has to cover exactly `AND`.
    for (const [emojiCount, parserColumn] of [
      [1, 34],
      [2, 35],
    ] as const) {
      const sql = `SELECT '${"😀".repeat(emojiCount)}' FROM rules WHERE id = AND id = 1`;
      const mapped = sqlSyntaxDiagnosticToSemantic({ message: "Expected: an expression, found: AND", severity: "error", span: { start_line: 1, start_column: parserColumn, end_line: 1, end_column: parserColumn + 2 } }, sql);
      expect(mapped.span).toEqual({ start_line: 1, start_column: parserColumn + emojiCount, end_line: 1, end_column: parserColumn + emojiCount + 2 });
      const from = lineColumnToOffset(sql, { line: mapped.span.start_line - 1, column: mapped.span.start_column - 1 });
      const to = lineColumnToOffset(sql, { line: mapped.span.end_line - 1, column: mapped.span.end_column });
      expect(from).not.toBeNull();
      expect(to).not.toBeNull();
      expect(sql.slice(from!, to!)).toBe("AND");
    }
  });

  it("keeps EOF visible where the legacy fallback produces no range", () => {
    const sql = "SELECT * FROM users WHERE id =";
    const legacy = buildSqlParserErrorDiagnostic(`sql parser error: Expected: an expression, found: EOF at Line: 1, Column: ${sql.length + 1}`, sql);
    expect(legacy).not.toBeNull();
    expect(sqlTextSpanToOffsetRange(sql, legacy!.span)).toBeNull();
    const eof: SqlSyntaxDiagnostic = {
      message: "Expected: an expression",
      severity: "error",
      span: { start_line: 1, start_column: sql.length + 1, end_line: 1, end_column: sql.length + 1 },
    };
    const mapped = sqlSyntaxDiagnosticToSemantic(eof, sql);
    const range = sqlTextSpanToOffsetRange(sql, mapped.span);
    expect(range).not.toBeNull();
    expect(range!.to).toBeGreaterThan(range!.from);
    expect(range!.to).toBe(sql.length);
  });

  it("deduplicates only the same diagnostic at the same range", () => {
    const target: SqlSemanticDiagnostic[] = [];
    appendUniqueSqlSemanticDiagnostics(target, [sqlSyntaxDiagnosticToSemantic(diagnostic)]);
    appendUniqueSqlSemanticDiagnostics(target, [sqlSyntaxDiagnosticToSemantic(diagnostic)]);
    expect(target).toHaveLength(1);
    appendUniqueSqlSemanticDiagnostics(target, [{ ...target[0], message: "Another error" }]);
    expect(target).toHaveLength(2);
  });
});
