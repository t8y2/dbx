import { EditorState, Text } from "@codemirror/state";
import * as langSql from "@codemirror/lang-sql";
import { ensureSyntaxTree } from "@codemirror/language";
import { createDbxCodeMirrorSqlDialect, sqlRegionDialectSpec, type CodeMirrorSqlDialectName } from "@/lib/editor/codemirrorSqlDialect";
import { computeBlockFoldRanges, type FoldRange } from "@/lib/editor/codemirrorSqlBlockFolding";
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
  /** Exact facet installed by the editor; keeps background scans on the same region rules. */
  regionDialect?: SqlRegionDialectSpec;
}

export type SqlStatementAnalysisResult = Omit<ExecutableStatementRangeCache, "doc"> & { folds?: Map<number, FoldRange> };

// Region folds and code blocks use the same lexer spec the editor installs in its facet.
const regionDialects = new Map<string, ReturnType<typeof createDbxCodeMirrorSqlDialect>>();

function sqlParameterSyntaxKey(options: SqlParameterOptions | undefined): string {
  return `${options?.enabledSyntaxes ? options.enabledSyntaxes.join(",") : "*"}|compat=${options?.compatibilityMode?.trim().toUpperCase() ?? ""}|dialect=${options?.syntaxDialect ?? ""}`;
}

function sqlDialectFor(request: SqlStatementAnalysisRequest, parameterOptions: SqlParameterOptions) {
  const syntaxDialect = request.syntaxDialect ?? "mysql";
  const key = `${syntaxDialect}|${request.databaseType}|${request.driverProfile}|${sqlParameterSyntaxKey(parameterOptions)}`;
  let dialect = regionDialects.get(key);
  if (!dialect) {
    dialect = createDbxCodeMirrorSqlDialect(langSql, syntaxDialect, request.databaseType, request.driverProfile);
    regionDialects.set(key, dialect);
  }
  return { dialect, spec: request.regionDialect ?? sqlRegionDialectSpec(dialect, syntaxDialect, request.databaseType, parameterOptions) };
}

export function analyzeSqlStatements(request: SqlStatementAnalysisRequest): SqlStatementAnalysisResult {
  const parameterOptions = {
    ...request.parameterOptions,
    ...(request.databaseType === "jdbc" && request.syntaxDialect ? { syntaxDialect: request.syntaxDialect } : {}),
  };
  const { dialect, spec } = sqlDialectFor(request, parameterOptions);
  const { doc: _doc, ...result } = executableStatementRangeCacheForDoc(null, Text.of(request.sql.split("\n")), request.databaseType, parameterOptions, undefined, spec);
  if (request.includeFolds) {
    const state = EditorState.create({ doc: request.sql, extensions: [langSql.sql({ dialect }), sqlRegionDialect.of(spec)] });
    let tree = ensureSyntaxTree(state, state.doc.length, 1000);
    while (!tree) tree = ensureSyntaxTree(state, state.doc.length, 1000);
    return { ...result, folds: computeBlockFoldRanges(state, request.databaseType, tree) };
  }
  return result;
}
