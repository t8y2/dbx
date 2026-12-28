import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorState, type ChangeSet, type Text } from "@codemirror/state";
import * as langSql from "@codemirror/lang-sql";
import { createDbxCodeMirrorSqlDialect, type CodeMirrorSqlDialectName } from "@/lib/editor/codemirrorSqlDialect";
import { shouldParseQueryEditorSyntax } from "@/lib/editor/queryEditorLargeDocument";
import { expandToBoundedSqlStatementWindow } from "@/lib/sql/insertValueHints";
import { sqlWhitespaceCompletionContext, extractCteDefinitions, getSqlCompletionContext, getPostgresSequenceLiteralCompletionContext, isSqlCompletionSuppressedContext, shouldAutoOpenSqlCompletion, type SqlCompletionContext } from "@/lib/sql/sqlCompletion";
import { oracleDatabaseLinkCompletionContext } from "./oracleDatabaseLinkCompletion";
import { resolveSqlServerUseDatabaseCompletion } from "./sqlCompletionLookupTarget";
import { sqlCompletionContextFromSemantic } from "@/lib/sql/semantic/completion";
import { resolveSqlDialectId } from "@/lib/sql/semantic/dialect";
import { buildSqlLocalSchemaOverlay, MAX_LOCAL_SCHEMA_SQL_LENGTH, type SqlLocalSchemaOverlay } from "@/lib/sql/semantic/localSchema";
import { buildSqlSemanticModel } from "@/lib/sql/semantic/model";
import { hasExplicitMyBatisParameterSyntax } from "@/lib/sql/sqlBracedParameter";
import type { SqlParameterOptions } from "@/lib/sql/sqlParameters";
import type { DatabaseType } from "@/types/database";
import type { SqlSemanticBuildOptions } from "./semantic/types";

export interface SqlCompletionAnalysisRequest {
  sql: string;
  cursor: number;
  cursorSyntax?: SqlSemanticBuildOptions["cursorSyntax"];
  databaseType?: DatabaseType;
  dialect?: SqlSemanticBuildOptions["dialect"];
  semanticCompletionEnabled: boolean;
  driverProfile?: string;
  syntaxDialect?: CodeMirrorSqlDialectName;
  parameterOptions?: SqlParameterOptions;
}

export interface SqlCompletionAnalysisResult {
  completionContext: SqlCompletionContext;
  positionalEligible: boolean;
  whitespaceContext: ReturnType<typeof sqlWhitespaceCompletionContext>;
  suppressed: boolean;
  sequenceLiteralContext: ReturnType<typeof getPostgresSequenceLiteralCompletionContext>;
  databaseLinkContext: ReturnType<typeof oracleDatabaseLinkCompletionContext>;
  useDatabaseCompletion: ReturnType<typeof resolveSqlServerUseDatabaseCompletion>;
  cteDefinitions: ReturnType<typeof extractCteDefinitions>;
  localSchema: SqlLocalSchemaOverlay;
}

function minimalDocumentChange(previous: string, next: string): { from: number; to: number; insert: string } | null {
  if (previous === next) return null;
  const sharedLimit = Math.min(previous.length, next.length);
  let from = 0;
  while (from < sharedLimit && previous.charCodeAt(from) === next.charCodeAt(from)) from += 1;

  let previousTo = previous.length;
  let nextTo = next.length;
  while (previousTo > from && nextTo > from && previous.charCodeAt(previousTo - 1) === next.charCodeAt(nextTo - 1)) {
    previousTo -= 1;
    nextTo -= 1;
  }
  return { from, to: previousTo, insert: next.slice(from, nextTo) };
}

export class SqlCompletionAnalysisEngine {
  private state: EditorState | null = null;
  private document = "";
  private dialectKey = "";

  analyze(request: SqlCompletionAnalysisRequest, changes?: ChangeSet, doc?: Text): SqlCompletionAnalysisResult {
    // Once a worker owns a tree it must consume every delta, even when the
    // editor can answer this particular request from its own tree.
    if (!this.state && request.cursorSyntax) return analyzeSqlCompletion(request);
    return analyzeSqlCompletion(request, this.editorStateFor(request, changes, doc));
  }

  private editorStateFor(request: SqlCompletionAnalysisRequest, changes?: ChangeSet, doc?: Text): EditorState | undefined {
    // Past the editor syntax budget, building a full-document Lezer tree in the completion worker
    // allocates hundreds of megabytes and stalls completion; fall back to the bounded scanner.
    if (!shouldParseQueryEditorSyntax(request.sql.length)) {
      this.state = null;
      this.document = "";
      return undefined;
    }
    const dialectName = request.syntaxDialect ?? (request.dialect === "doris" ? "mysql" : request.dialect) ?? "mysql";
    const enabledSyntaxesKey = JSON.stringify(request.parameterOptions);
    const dialectKey = `${request.databaseType ?? ""}:${dialectName}:${request.driverProfile ?? ""}:${enabledSyntaxesKey}`;
    if (!this.state || this.dialectKey !== dialectKey) {
      const dialectParameterOptions: SqlParameterOptions = {
        ...request.parameterOptions,
        databaseType: request.parameterOptions?.databaseType ?? request.databaseType,
        enabledSyntaxes: request.parameterOptions?.enabledSyntaxes ?? [],
      };
      this.state = EditorState.create({
        doc: doc ?? request.sql,
        extensions: [langSql.sql({ dialect: createDbxCodeMirrorSqlDialect(langSql, dialectName, request.databaseType, request.driverProfile, dialectParameterOptions) })],
      });
      this.document = request.sql;
      this.dialectKey = dialectKey;
    } else {
      const change = changes ?? minimalDocumentChange(this.document, request.sql);
      if (change && !changes?.empty) this.state = this.state.update({ changes: change }).state;
      this.document = request.sql;
    }
    let tree = ensureSyntaxTree(this.state, this.state.doc.length, 250);
    while (!tree) tree = ensureSyntaxTree(this.state, this.state.doc.length, 250);
    if (tree !== syntaxTree(this.state)) this.state = this.state.update({}).state;
    return this.state;
  }
}

export function analyzeSqlCompletion(request: SqlCompletionAnalysisRequest, editorState?: EditorState): SqlCompletionAnalysisResult {
  const options = {
    cursorSyntax: editorState ? undefined : request.cursorSyntax,
    databaseType: request.databaseType,
    dialect: request.dialect,
    driverProfile: request.driverProfile,
    editorState,
    parameterOptions: request.parameterOptions,
  };
  const legacyContext = getSqlCompletionContext(request.sql, request.cursor, options);
  const completionContext = request.semanticCompletionEnabled ? sqlCompletionContextFromSemantic(buildSqlSemanticModel(request.sql, request.cursor, options), legacyContext) : legacyContext;
  const cteSource =
    request.sql.length > MAX_LOCAL_SCHEMA_SQL_LENGTH
      ? (() => {
          const window = expandToBoundedSqlStatementWindow(request.sql, request.cursor, request.cursor, resolveSqlDialectId(options), undefined, hasExplicitMyBatisParameterSyntax(request.parameterOptions));
          return request.sql.slice(window.from, window.to);
        })()
      : request.sql;
  return {
    completionContext,
    whitespaceContext: sqlWhitespaceCompletionContext(request.sql, request.cursor, options),
    positionalEligible: shouldAutoOpenSqlCompletion(request.sql, request.cursor, options, legacyContext),
    suppressed: isSqlCompletionSuppressedContext(request.sql, request.cursor, options),
    sequenceLiteralContext: getPostgresSequenceLiteralCompletionContext(request.sql, request.cursor, request.databaseType),
    databaseLinkContext: oracleDatabaseLinkCompletionContext(request.sql, request.cursor, request.databaseType),
    useDatabaseCompletion: resolveSqlServerUseDatabaseCompletion({ sql: request.sql, cursor: request.cursor, databaseType: request.databaseType }),
    cteDefinitions: extractCteDefinitions(cteSource),
    localSchema: buildSqlLocalSchemaOverlay(request.sql, options),
  };
}
