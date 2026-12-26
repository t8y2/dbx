import { EditorState, Text, type ChangeSet } from "@codemirror/state";
import * as langSql from "@codemirror/lang-sql";
import { ensureSyntaxTree } from "@codemirror/language";
import { createDbxCodeMirrorSqlDialect, sqlRegionDialectSpec, type CodeMirrorSqlDialectName } from "@/lib/editor/codemirrorSqlDialect";
import { computeBlockFoldRanges, sqlTransactionFoldRanges, type FoldRange } from "@/lib/editor/codemirrorSqlBlockFolding";
import type { SqlRegionDialectSpec } from "@/lib/editor/sqlRegionDialectPolicy";
import { sqlRegionDialect } from "@/lib/editor/sqlRegionFoldRanges";
import { executableStatementRangeCacheForDoc, type ExecutableStatementRangeCache } from "./executableStatementRangeCache";
import type { SqlParameterOptions } from "./sqlParameters";
import type { DatabaseType } from "@/types/database";

export interface SqlStatementAnalysisRequest {
  sql: string;
  databaseType?: DatabaseType;
  parameterOptions?: SqlParameterOptions;
  includeFolds?: boolean;
  syntaxDialect?: CodeMirrorSqlDialectName;
  driverProfile?: string;
  regionDialect?: SqlRegionDialectSpec;
}

export type SqlStatementAnalysisResult = Omit<ExecutableStatementRangeCache, "doc"> & { folds?: Map<number, FoldRange> };

export function analyzeSqlStatements(request: SqlStatementAnalysisRequest): SqlStatementAnalysisResult {
  return new SqlStatementAnalysisEngine().analyze(request, Text.of(request.sql.split("\n")));
}

export class SqlStatementAnalysisEngine {
  private state?: EditorState;
  private key = "";
  private dialectKey = "";
  private dialect?: ReturnType<typeof createDbxCodeMirrorSqlDialect>;
  private regionSpec?: SqlRegionDialectSpec;

  analyze(request: SqlStatementAnalysisRequest, doc: Text, changes?: ChangeSet): SqlStatementAnalysisResult {
    const parameterOptions = {
      ...request.parameterOptions,
      ...(request.databaseType === "jdbc" && request.syntaxDialect ? { syntaxDialect: request.syntaxDialect } : {}),
    };
    // Reuse the dialect and its facet across incremental worker edits instead of
    // recreating a grammar or rescanning with a new facet identity on every edit.
    const dialectKey = JSON.stringify([request.syntaxDialect, request.databaseType, request.driverProfile, request.regionDialect]);
    if (!this.dialect || !this.regionSpec || this.dialectKey !== dialectKey) {
      this.dialect = createDbxCodeMirrorSqlDialect(langSql, request.syntaxDialect ?? "mysql", request.databaseType, request.driverProfile);
      this.regionSpec = request.regionDialect ?? sqlRegionDialectSpec(this.dialect, request.syntaxDialect ?? "mysql", request.databaseType);
      this.dialectKey = dialectKey;
    }
    const dialect = this.dialect;
    const spec = this.regionSpec;
    const { doc: _doc, ...result } = executableStatementRangeCacheForDoc(null, doc, request.databaseType, parameterOptions, undefined, spec);
    if (!request.includeFolds) {
      this.state = undefined;
      // Transaction ranges use the statement index even when the Lezer parse is skipped.
      const folds = request.databaseType ? sqlTransactionFoldRanges(doc, result.ranges, request.databaseType) : undefined;
      return folds?.size ? { ...result, folds } : result;
    }
    const key = JSON.stringify([dialectKey, parameterOptions]);
    if (this.state && this.key === key && changes) {
      this.state = this.state.update({ changes }).state;
    } else {
      this.state = EditorState.create({ doc, extensions: [langSql.sql({ dialect }), sqlRegionDialect.of(spec)] });
      this.key = key;
    }
    const state = this.state;
    let tree = ensureSyntaxTree(state, state.doc.length, 1000);
    while (!tree) tree = ensureSyntaxTree(state, state.doc.length, 1000);
    return { ...result, folds: computeBlockFoldRanges(state, request.databaseType, tree, result.ranges) };
  }
}
