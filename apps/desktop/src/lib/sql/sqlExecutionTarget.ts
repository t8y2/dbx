import * as api from "@/lib/backend/api";
import { mongoCommandRangeAtCursor, statementRangeAtCursor } from "@/lib/sql/sqlStatementRanges";
import type { MongoQueryLanguage } from "@/lib/mongo/mongoSql";
import type { SqlStatementSyntaxDialect } from "./sqlParameters";
import type { DatabaseType } from "@/types/database";

export type ExecuteMode = "all" | "current";

export interface SqlExecutionSnapshot {
  fullSql: string;
  selectedSql: string;
  cursorPos: number;
  selectionFrom: number;
  selectionTo: number;
  /** selectionFrom/To bound the ranges, but selectedSql is not a single document slice. */
  disjointSelection?: true;
  /**
   * selectedSql was explicitly selected by the user in the editor rather than
   * resolved as an execution target (cursor statement / picker / whole script).
   * Result naming must then only read comments inside the selection, never the
   * comment line above it in the document (#17237).
   */
  manualSelection?: true;
  syntaxDialect?: SqlStatementSyntaxDialect;
  editorViewportRequestId?: number;
  /** This run must not be stopped by the client-side query deadline. */
  noClientTimeout?: boolean;
}

export type SqlExecutionOverride = string | SqlExecutionSnapshot;

export type SqlExecutionTargetKind = "cursor" | "nested" | "all";

/**
 * A candidate execution target surfaced by the execution target picker.
 * `from`/`to` are offsets into the full document so the editor can highlight
 * the corresponding range as a preview while the picker is open.
 */
export interface SqlExecutionCandidate {
  kind: SqlExecutionTargetKind;
  supportedKinds: SqlExecutionTargetKind[];
  label: string;
  /** 1-based nesting depth for `nested` candidates (1 = innermost). */
  level?: number;
  sql: string;
  from: number;
  to: number;
}

export interface SqlExecutionChoiceRequest {
  fullSql: string;
  selectedSql: string;
  cursorPos: number;
  candidates: SqlExecutionCandidate[];
}

/**
 * Deadline override a snapshot asks for. `noClientTimeout` maps to `0`, which
 * the query store reads as "no client-side deadline for this run"; every other
 * run keeps the configured deadline.
 */
export function executionDeadlineOverride(override?: SqlExecutionOverride): number | undefined {
  return isSqlExecutionSnapshot(override) && override.noClientTimeout === true ? 0 : undefined;
}

export function isSqlExecutionSnapshot(value: SqlExecutionOverride | undefined): value is SqlExecutionSnapshot {
  return typeof value === "object" && value !== null && typeof value.fullSql === "string" && typeof value.selectedSql === "string" && typeof value.cursorPos === "number" && typeof value.selectionFrom === "number" && typeof value.selectionTo === "number";
}

export function executionCandidateForMode(candidates: SqlExecutionCandidate[], mode: ExecuteMode, options: { executeAllOnBlankLine?: boolean } = {}): SqlExecutionCandidate | null {
  if (mode === "current") {
    // "current" keeps its historical meaning: the statement the cursor sits
    // in — the OUTERMOST one. Nested subquery candidates (#15213) sort
    // innermost-first ahead of it, so taking the LAST cursor-kind candidate
    // stays correct for the no-nesting case (exactly one candidate) while the
    // keyboard shortcut never silently starts running an inner query.
    const cursorCandidates = candidates.filter((item) => item.supportedKinds.includes("cursor"));
    const candidate = cursorCandidates.length > 0 ? cursorCandidates[cursorCandidates.length - 1]! : null;
    if (candidate || !options.executeAllOnBlankLine) return candidate;
    return candidates.find((item) => item.supportedKinds.includes("all")) ?? null;
  }
  const candidate = candidates.find((item) => item.supportedKinds.includes("all"));
  if (candidate || !options.executeAllOnBlankLine) return candidate ?? null;
  return null;
}

export interface SqlSelectionRange {
  from: number;
  to: number;
}

export interface SqlSelectionExecution {
  sql: string;
  from: number;
  to: number;
  disjointSelection?: true;
}

/**
 * SQL a manual selection submits, or null when only carets are present.
 * Ranges arrive in document order; disjoint ranges are joined with a newline so
 * the statements still share one session (for example MySQL `SET @var`), the
 * multi-range semantics established for #16633.
 */
export function resolveSelectionExecutionSql(fullSql: string, ranges: ReadonlyArray<SqlSelectionRange>): SqlSelectionExecution | null {
  const selected = ranges.filter((range) => range.to > range.from);
  if (selected.length === 0) return null;
  return {
    sql: selected.map((range) => fullSql.slice(range.from, range.to)).join("\n"),
    from: selected[0]!.from,
    to: selected[selected.length - 1]!.to,
    ...(selected.length > 1 ? { disjointSelection: true as const } : {}),
  };
}

/** SQL Server can run with its own mode, because its tools execute whole scripts by default. */
export function executeModeForDatabase(settings: { executeMode: ExecuteMode; sqlServerExecuteMode: ExecuteMode | "inherit" }, databaseType: DatabaseType | undefined): ExecuteMode {
  return databaseType === "sqlserver" && settings.sqlServerExecuteMode !== "inherit" ? settings.sqlServerExecuteMode : settings.executeMode;
}

export function resolveExecutableSql(fullSql: string, selectedSql: string, options?: { mode?: ExecuteMode; cursorPos?: number }): string {
  const trimmedSelection = selectedSql.trim();
  if (trimmedSelection) return trimmedSelection;

  if (options?.mode === "current" && options.cursorPos !== undefined) {
    return fullSql;
  }

  return fullSql;
}

export async function resolveExecutableSqlWithBackend(fullSql: string, selectedSql: string, options?: { mode?: ExecuteMode; cursorPos?: number; databaseType?: DatabaseType; syntaxDialect?: SqlStatementSyntaxDialect; mongoQueryLanguage?: MongoQueryLanguage }): Promise<string> {
  const trimmedSelection = selectedSql.trim();
  if (trimmedSelection) return trimmedSelection;

  if (options?.databaseType === "mongodb" && options.mongoQueryLanguage === "sql") {
    if (options.mode === "current" && options.cursorPos !== undefined) {
      return statementRangeAtCursor(fullSql, options.cursorPos)?.sql ?? fullSql;
    }
    return fullSql;
  }

  if (options?.databaseType === "mongodb") {
    if (options.mode === "current" && options.cursorPos !== undefined) {
      return mongoCommandRangeAtCursor(fullSql, options.cursorPos)?.sql ?? fullSql;
    }
    return fullSql;
  }

  if (options?.mode === "current" && options.cursorPos !== undefined) {
    return await api.findStatementAtCursor(fullSql, options.cursorPos, options.databaseType, options.syntaxDialect);
  }

  return fullSql;
}
