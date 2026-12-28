import { EditorState, Text, type ChangeSet } from "@codemirror/state";
import * as langSql from "@codemirror/lang-sql";
import { ensureSyntaxTree } from "@codemirror/language";
import { createDbxCodeMirrorSqlDialect, sqlRegionDialectSpec, type CodeMirrorSqlDialectName } from "@/lib/editor/codemirrorSqlDialect";
import { computeBlockFoldRanges, sqlTransactionFoldRanges, type FoldRange } from "@/lib/editor/codemirrorSqlBlockFolding";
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
}

export type SqlStatementAnalysisResult = Omit<ExecutableStatementRangeCache, "doc"> & { folds?: Map<number, FoldRange> };

export function analyzeSqlStatements(request: SqlStatementAnalysisRequest): SqlStatementAnalysisResult {
  return new SqlStatementAnalysisEngine().analyze(request, Text.of(request.sql.split("\n")));
}

export class SqlStatementAnalysisEngine {
  private state?: EditorState;
  private key = "";

  analyze(request: SqlStatementAnalysisRequest, doc: Text, changes?: ChangeSet): SqlStatementAnalysisResult {
    const parameterOptions = {
      ...request.parameterOptions,
      ...(request.databaseType === "jdbc" && request.syntaxDialect ? { syntaxDialect: request.syntaxDialect } : {}),
    };
    const { doc: _doc, ...result } = executableStatementRangeCacheForDoc(null, doc, request.databaseType, parameterOptions);
    if (!request.includeFolds) {
      this.state = undefined;
      // Transaction ranges use the statement index even when the Lezer parse is skipped.
      const folds = request.databaseType ? sqlTransactionFoldRanges(doc, result.ranges, request.databaseType) : undefined;
      return folds?.size ? { ...result, folds } : result;
    }
    const key = JSON.stringify([request.syntaxDialect, request.databaseType, request.driverProfile, parameterOptions]);
    if (this.state && this.key === key && changes) {
      this.state = this.state.update({ changes }).state;
    } else {
      const dialect = createDbxCodeMirrorSqlDialect(langSql, request.syntaxDialect ?? "mysql", request.databaseType, request.driverProfile);
      this.state = EditorState.create({ doc, extensions: [langSql.sql({ dialect }), sqlRegionDialect.of(sqlRegionDialectSpec(dialect, request.syntaxDialect ?? "mysql", request.databaseType))] });
      this.key = key;
    }
    const state = this.state;
    let tree = ensureSyntaxTree(state, state.doc.length, 1000);
    while (!tree) tree = ensureSyntaxTree(state, state.doc.length, 1000);
    return { ...result, folds: computeBlockFoldRanges(state, request.databaseType, tree, result.ranges) };
  }
}
