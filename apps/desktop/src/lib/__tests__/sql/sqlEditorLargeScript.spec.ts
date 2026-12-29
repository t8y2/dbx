import { EditorState, Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { executableStatementRangeAtCursor, executableStatementRangeCacheForDoc, matchingStatementCache } from "@/lib/sql/executableStatementRangeCache";
import { buildExecutionCandidates } from "@/lib/sql/sqlStatementRanges";
import { analyzeSqlStatements, SqlStatementAnalysisEngine } from "@/lib/sql/sqlStatementAnalysis";
import { analyzeSqlDiagnosticDocument } from "@/lib/sql/sqlDiagnosticAnalysis";
import { sqlSemanticDiagnosticRangesForViewport } from "@/lib/sql/semantic/diagnostics";
import { SqlCompletionAnalysisEngine } from "@/lib/sql/sqlCompletionAnalysis";

describe("large SQL editor documents", () => {
  it("uses a logarithmic lookup for the last of 5000 statements", () => {
    const doc = Text.of(Array.from({ length: 5000 }, (_, i) => "SELECT " + i + " AS x, 1 AS x;"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql");
    let reads = 0;
    cache.ranges = new Proxy(cache.ranges, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver);
      },
    });
    const cursor = doc.line(5000).from;
    expect(executableStatementRangeAtCursor(cache, cursor)?.sql).toContain("4999");
    const sql = doc.toString();
    const visibleRanges = [{ from: cursor, to: doc.length }];
    const visibleStatements = sqlSemanticDiagnosticRangesForViewport(sql, visibleRanges, "mysql", cache.ranges);
    expect(reads).toBeLessThan(40);
    expect(visibleStatements).toHaveLength(1);
    const request = { sql, cursor, databaseType: "mysql" as const, visibleRanges, duplicateColumnsOnly: true };
    expect(analyzeSqlDiagnosticDocument({ ...request, visibleStatements })).toEqual(analyzeSqlDiagnosticDocument(request));
    expect(matchingStatementCache(cache, doc, "mysql")).toBe(cache);
    expect(matchingStatementCache(cache, doc, "mysql", { enabledSyntaxes: [] })).toBeNull();
    expect(matchingStatementCache(cache, doc, "sqlite")).toBeNull();
    expect(matchingStatementCache(cache, Text.of(sql.split("\n")), "mysql")).toBeNull();
  });

  it.each(["SELECT 1;\n\n SELECT 2;", "SELECT 1\nSELECT 2", "SELECT (SELECT 1) AS x;\nSELECT 2;", "DELIMITER $$\nSELECT 1$$\nDELIMITER ;\nSELECT 2;"])("preserves cached execution targets for %s", (sql) => {
    const cache = executableStatementRangeCacheForDoc(null, Text.of(sql.split("\n")), "mysql");
    for (let pos = 0; pos <= sql.length; pos++) {
      const fresh = buildExecutionCandidates(sql, pos, "mysql");
      expect(buildExecutionCandidates(sql, pos, "mysql", undefined, cache.statements)).toEqual(fresh);
      expect(buildExecutionCandidates(sql, pos, "mysql", undefined, cache.statements, false)).toEqual(fresh.filter((c) => c.kind !== "nested"));
    }
  });

  it("keeps incremental folds and completion equivalent to a fresh parse across edits and dialect changes", () => {
    let state = EditorState.create({ doc: "SELECT (\n  SELECT 1\n);\nSELECT * FROM orders o WHERE o." });
    const statements = new SqlStatementAnalysisEngine();
    const completion = new SqlCompletionAnalysisEngine();
    for (const databaseType of ["mysql", "mysql", "postgres"] as const) {
      const next = state.update({ changes: { from: 0, insert: "-- comment\n" } });
      const sql = next.newDoc.toString();
      const input = { sql, databaseType, syntaxDialect: databaseType, includeFolds: true };
      expect(statements.analyze(input, next.newDoc, next.changes)).toEqual(analyzeSqlStatements(input));
      const request = { ...input, cursor: sql.length, semanticCompletionEnabled: true };
      expect(completion.analyze(request, next.changes)).toEqual(new SqlCompletionAnalysisEngine().analyze(request));
      state = next.state;
    }
  });
});
