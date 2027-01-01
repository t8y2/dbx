import type { DatabaseType, QueryTab } from "@/types/database";
import { isQueryExecutionErrorResult } from "@/lib/query/queryResultError";
import { classifySqlRisk } from "@/lib/sql/sqlRisk";

export const SQL_FILE_NEW_TABS_LARGE_BATCH_THRESHOLD = 15;
export const INHERIT_DEFAULT_TARGET_OPTION = "__dbx_inherit_default_target__";

export interface SqlFileTargetConfig {
  connectionId: string;
  database: string;
  schema?: string;
}

export interface SqlFilePerFileTargetOverride {
  connectionId?: string;
  database?: string;
  schema?: string;
}

export interface ResolvedSqlFileTarget extends SqlFileTargetConfig {
  isOverridden: boolean;
  connectionOverridden: boolean;
  databaseOverridden: boolean;
  schemaOverridden: boolean;
}

export interface SqlFileTargetBatchItem<TFile> {
  fileIndex: number;
  file: TFile;
  target: SqlFileTargetConfig;
}

export interface SqlFileTargetBatchGroup<TFile> {
  target: SqlFileTargetConfig;
  items: SqlFileTargetBatchItem<TFile>[];
}

export type SqlFileQueueItemStatus = "pending" | "running" | "done" | "error" | "cancelled" | "skipped";

export interface SqlFileQueueItemState {
  index: number;
  filePath: string;
  fileName: string;
  target: SqlFileTargetConfig;
  status: SqlFileQueueItemStatus;
  tabId?: string;
  statementCount: number;
  successCount: number;
  failureCount: number;
  affectedRows: number;
  elapsedMs: number;
  error?: string;
}

export interface SqlFileNewTabItemOutcome {
  status: "done" | "error" | "cancelled";
  tabId?: string;
  statementCount?: number;
  successCount?: number;
  failureCount?: number;
  affectedRows?: number;
  elapsedMs?: number;
  error?: string;
}

export interface SqlFileNewTabQueueOptions<TItem> {
  items: readonly TItem[];
  continueOnError: boolean;
  isCancelled: () => boolean;
  getItemMeta: (item: TItem, index: number) => { filePath: string; fileName: string; target: SqlFileTargetConfig };
  executeItem: (item: TItem, index: number) => Promise<SqlFileNewTabItemOutcome>;
  onItemUpdate?: (state: SqlFileQueueItemState, allStates: readonly SqlFileQueueItemState[]) => void;
}

export interface SqlFileNewTabQueueResult {
  status: "done" | "error" | "cancelled";
  items: SqlFileQueueItemState[];
  completedFiles: number;
  statementCount: number;
  successCount: number;
  failureCount: number;
  affectedRows: number;
  elapsedMs: number;
  firstError?: string;
}

export interface ExecutedQueryTabSummary {
  statementCount: number;
  successCount: number;
  failureCount: number;
  affectedRows: number;
  firstError?: string;
}

const ARCHIVE_SQL_FILE_RE = /\.(gz|zip|nb3)$/i;
const DANGEROUS_BATCH_SQL_KEYWORDS = new Set(["drop", "delete", "truncate", "alter", "update", "merge", "replace"]);

export function shouldConfirmLargeNewTabBatch(fileCount: number, threshold = SQL_FILE_NEW_TABS_LARGE_BATCH_THRESHOLD): boolean {
  return fileCount > threshold;
}

export function isNewTabExecutableSqlFile(file: { fileName: string; packageFilePaths?: readonly string[] }): boolean {
  if ((file.packageFilePaths?.length ?? 0) > 0) return false;
  return !ARCHIVE_SQL_FILE_RE.test(file.fileName.trim());
}

export function normalizeSqlFileTarget(target: SqlFileTargetConfig): SqlFileTargetConfig {
  const connectionId = target.connectionId.trim();
  const database = target.database.trim();
  const schema = target.schema?.trim() || undefined;
  return schema ? { connectionId, database, schema } : { connectionId, database };
}

export function sqlFileTargetKey(target: SqlFileTargetConfig): string {
  const normalized = normalizeSqlFileTarget(target);
  return `${normalized.connectionId}\0${normalized.database}\0${normalized.schema ?? ""}`;
}

export function isSqlFileTargetEqual(a: SqlFileTargetConfig, b: SqlFileTargetConfig): boolean {
  return sqlFileTargetKey(a) === sqlFileTargetKey(b);
}

export function resolveSqlFileTarget(filePath: string, globalTarget: SqlFileTargetConfig, overrides: Readonly<Record<string, SqlFilePerFileTargetOverride | undefined>>): ResolvedSqlFileTarget {
  const base = normalizeSqlFileTarget(globalTarget);
  const override = overrides[filePath];
  if (!override) {
    return {
      ...base,
      isOverridden: false,
      connectionOverridden: false,
      databaseOverridden: false,
      schemaOverridden: false,
    };
  }

  const explicitConnectionId = override.connectionId?.trim() || "";
  const hasDifferentConnection = explicitConnectionId !== "" && explicitConnectionId !== base.connectionId;
  const connectionId = explicitConnectionId || base.connectionId;

  const database = hasDifferentConnection ? (override.database?.trim() ?? "") : override.database !== undefined ? override.database.trim() : base.database;

  const hasDifferentDatabase = hasDifferentConnection || (override.database !== undefined && database !== base.database);

  const rawSchema = hasDifferentDatabase ? override.schema?.trim() : override.schema !== undefined ? override.schema.trim() : base.schema;
  const schema = rawSchema || undefined;

  const connectionOverridden = hasDifferentConnection;
  const databaseOverridden = hasDifferentConnection ? database !== "" : override.database !== undefined && database !== base.database;
  const schemaOverridden = hasDifferentDatabase ? Boolean(schema) : override.schema !== undefined && (schema ?? "") !== (base.schema ?? "");
  const isOverridden = connectionOverridden || databaseOverridden || schemaOverridden;

  return {
    connectionId,
    database,
    ...(schema ? { schema } : {}),
    isOverridden,
    connectionOverridden,
    databaseOverridden,
    schemaOverridden,
  };
}

export function setPerFileConnectionOverride(overrides: Readonly<Record<string, SqlFilePerFileTargetOverride | undefined>>, filePath: string, nextConnectionId: string, globalTarget: SqlFileTargetConfig, defaultDatabaseForConnection = ""): Record<string, SqlFilePerFileTargetOverride> {
  const next: Record<string, SqlFilePerFileTargetOverride> = {};
  for (const [key, value] of Object.entries(overrides)) {
    if (value) next[key] = { ...value };
  }
  const normalizedGlobal = normalizeSqlFileTarget(globalTarget);
  const trimmed = nextConnectionId.trim();
  if (!trimmed || trimmed === INHERIT_DEFAULT_TARGET_OPTION || trimmed === normalizedGlobal.connectionId) {
    delete next[filePath];
    return next;
  }
  next[filePath] = {
    connectionId: trimmed,
    database: defaultDatabaseForConnection.trim(),
    schema: undefined,
  };
  return next;
}

export function setPerFileDatabaseOverride(overrides: Readonly<Record<string, SqlFilePerFileTargetOverride | undefined>>, filePath: string, nextDatabase: string, globalTarget: SqlFileTargetConfig, inheritOption = INHERIT_DEFAULT_TARGET_OPTION): Record<string, SqlFilePerFileTargetOverride> {
  const next: Record<string, SqlFilePerFileTargetOverride> = {};
  for (const [key, value] of Object.entries(overrides)) {
    if (value) next[key] = { ...value };
  }
  const normalizedGlobal = normalizeSqlFileTarget(globalTarget);
  const existing = next[filePath];
  const trimmed = nextDatabase.trim();
  const explicitConnectionId = existing?.connectionId?.trim() || "";
  const isDifferentConnection = explicitConnectionId !== "" && explicitConnectionId !== normalizedGlobal.connectionId;

  if (!isDifferentConnection) {
    if (!trimmed || trimmed === inheritOption || trimmed === normalizedGlobal.database) {
      delete next[filePath];
      return next;
    }
    next[filePath] = {
      database: trimmed,
      schema: undefined,
    };
    return next;
  }

  next[filePath] = {
    connectionId: explicitConnectionId,
    database: trimmed === inheritOption ? "" : trimmed,
    schema: undefined,
  };
  return next;
}

export function setPerFileSchemaOverride(overrides: Readonly<Record<string, SqlFilePerFileTargetOverride | undefined>>, filePath: string, nextSchema: string, globalTarget: SqlFileTargetConfig, inheritOption = INHERIT_DEFAULT_TARGET_OPTION): Record<string, SqlFilePerFileTargetOverride> {
  const next: Record<string, SqlFilePerFileTargetOverride> = {};
  for (const [key, value] of Object.entries(overrides)) {
    if (value) next[key] = { ...value };
  }
  const normalizedGlobal = normalizeSqlFileTarget(globalTarget);
  const existing = next[filePath];
  const trimmed = nextSchema.trim();
  const explicitConnectionId = existing?.connectionId?.trim() || "";
  const isDifferentConnection = explicitConnectionId !== "" && explicitConnectionId !== normalizedGlobal.connectionId;
  const hasDatabaseOverride = existing?.database !== undefined && (isDifferentConnection || existing.database.trim() !== normalizedGlobal.database);

  if (trimmed === inheritOption) {
    if (!isDifferentConnection && !hasDatabaseOverride) {
      delete next[filePath];
    } else if (existing) {
      const updated: SqlFilePerFileTargetOverride = { ...existing };
      delete updated.schema;
      next[filePath] = updated;
    }
    return next;
  }

  if (!isDifferentConnection && !hasDatabaseOverride && trimmed === (normalizedGlobal.schema ?? "")) {
    delete next[filePath];
    return next;
  }

  next[filePath] = {
    ...existing,
    schema: trimmed,
  };
  return next;
}

export function clearPerFileOverride(overrides: Readonly<Record<string, SqlFilePerFileTargetOverride | undefined>>, filePath: string): Record<string, SqlFilePerFileTargetOverride> {
  const next: Record<string, SqlFilePerFileTargetOverride> = {};
  for (const [key, value] of Object.entries(overrides)) {
    if (value && key !== filePath) next[key] = { ...value };
  }
  return next;
}

/**
 * When the dialog's global connection switches to another connection, rows that
 * inherited the global connection must drop stale database/schema overrides
 * picked against the previous connection, while rows pinned to an explicit
 * connection keep their overrides intact.
 */
export function pruneInheritedOverridesOnConnectionChange(overrides: Readonly<Record<string, SqlFilePerFileTargetOverride | undefined>>, previousGlobalConnectionId: string, nextGlobalConnectionId: string): Record<string, SqlFilePerFileTargetOverride> {
  const prev = previousGlobalConnectionId.trim();
  const nextConn = nextGlobalConnectionId.trim();
  const result: Record<string, SqlFilePerFileTargetOverride> = {};
  for (const [filePath, override] of Object.entries(overrides)) {
    if (!override) continue;
    const pinnedConn = override.connectionId?.trim() || "";
    if (!pinnedConn && prev && nextConn && prev !== nextConn) continue;
    result[filePath] = { ...override };
  }
  return result;
}

export function deriveInitialPerFileOverrides(filePaths: readonly string[], globalTarget: SqlFileTargetConfig, lookupRememberedTarget: (filePath: string) => SqlFileTargetConfig | undefined): Record<string, SqlFilePerFileTargetOverride> {
  const normalizedGlobal = normalizeSqlFileTarget(globalTarget);
  const overrides: Record<string, SqlFilePerFileTargetOverride> = {};
  for (const filePath of filePaths) {
    const remembered = lookupRememberedTarget(filePath);
    if (!remembered) continue;
    const normalizedRemembered = normalizeSqlFileTarget(remembered);
    if (!normalizedRemembered.connectionId) continue;
    if (isSqlFileTargetEqual(normalizedRemembered, normalizedGlobal)) continue;
    if (normalizedRemembered.connectionId === normalizedGlobal.connectionId) {
      overrides[filePath] = {
        ...(normalizedRemembered.database !== normalizedGlobal.database ? { database: normalizedRemembered.database } : {}),
        // 跨库时不能继承全局schema，同名也要保留，空串表示使用目标库的默认schema。
        ...(normalizedRemembered.schema || normalizedGlobal.schema ? { schema: normalizedRemembered.schema ?? "" } : {}),
      };
    } else {
      overrides[filePath] = {
        connectionId: normalizedRemembered.connectionId,
        database: normalizedRemembered.database,
        ...(normalizedRemembered.schema ? { schema: normalizedRemembered.schema } : {}),
      };
    }
  }
  return overrides;
}

export function groupBatchFilesByTarget<TFile>(files: readonly TFile[], getTarget: (file: TFile, index: number) => SqlFileTargetConfig): SqlFileTargetBatchGroup<TFile>[] {
  const groups: SqlFileTargetBatchGroup<TFile>[] = [];
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index]!;
    const target = normalizeSqlFileTarget(getTarget(file, index));
    const last = groups[groups.length - 1];
    if (last && isSqlFileTargetEqual(last.target, target)) {
      last.items.push({ fileIndex: index, file, target });
    } else {
      groups.push({ target, items: [{ fileIndex: index, file, target }] });
    }
  }
  return groups;
}

export function hasDistinctExecutionTargets(targets: readonly SqlFileTargetConfig[]): boolean {
  const keys = new Set<string>();
  for (const target of targets) {
    keys.add(sqlFileTargetKey(target));
    if (keys.size > 1) return true;
  }
  return false;
}

export function isDangerousBatchSql(sql: string, databaseType?: DatabaseType): boolean {
  if (!sql.trim()) return false;
  const assessment = classifySqlRisk(sql, { dialect: databaseType });
  return assessment.statements.some((statement) => {
    const keyword = statement.firstKeyword?.toLowerCase() ?? "";
    if (DANGEROUS_BATCH_SQL_KEYWORDS.has(keyword)) return true;
    return keyword === "with" && statement.risk !== "read";
  });
}

export function summarizeExecutedQueryTab(tab: Pick<QueryTab, "result" | "results"> | undefined | null): ExecutedQueryTabSummary {
  const results = tab?.results?.length ? tab.results : tab?.result ? [tab.result] : [];
  let successCount = 0;
  let failureCount = 0;
  let affectedRows = 0;
  let firstError: string | undefined;

  for (const result of results) {
    if (isQueryExecutionErrorResult(result)) {
      failureCount += 1;
      if (!firstError) {
        const rowMessage = result.rows?.[0]?.[0];
        const raw = typeof rowMessage === "string" && rowMessage.trim() ? rowMessage : result.error?.detail || result.error?.code || "Query execution failed";
        firstError = String(raw);
      }
    } else {
      successCount += 1;
      if (Number.isFinite(result.affected_rows) && result.affected_rows > 0) {
        affectedRows += result.affected_rows;
      }
    }
  }

  return {
    statementCount: results.length,
    successCount,
    failureCount,
    affectedRows,
    ...(firstError ? { firstError } : {}),
  };
}

export async function runSqlFileNewTabQueue<TItem>(options: SqlFileNewTabQueueOptions<TItem>): Promise<SqlFileNewTabQueueResult> {
  const startedAt = Date.now();
  const states: SqlFileQueueItemState[] = options.items.map((item, index) => {
    const meta = options.getItemMeta(item, index);
    return {
      index,
      filePath: meta.filePath,
      fileName: meta.fileName,
      target: normalizeSqlFileTarget(meta.target),
      status: "pending",
      statementCount: 0,
      successCount: 0,
      failureCount: 0,
      affectedRows: 0,
      elapsedMs: 0,
    };
  });

  let stoppedByError = false;
  let cancelled = false;
  let firstError: string | undefined;

  const emitUpdate = (state: SqlFileQueueItemState) => {
    options.onItemUpdate?.(
      { ...state },
      states.map((entry) => ({ ...entry })),
    );
  };

  for (let index = 0; index < options.items.length; index += 1) {
    const state = states[index]!;
    if (options.isCancelled()) {
      cancelled = true;
      for (let rest = index; rest < states.length; rest += 1) {
        states[rest]!.status = "cancelled";
      }
      emitUpdate(state);
      break;
    }

    state.status = "running";
    emitUpdate(state);
    const itemStartedAt = Date.now();

    try {
      const outcome = await options.executeItem(options.items[index]!, index);
      state.tabId = outcome.tabId ?? state.tabId;
      state.statementCount = outcome.statementCount ?? 0;
      state.successCount = outcome.successCount ?? 0;
      state.failureCount = outcome.failureCount ?? 0;
      state.affectedRows = outcome.affectedRows ?? 0;
      state.elapsedMs = outcome.elapsedMs ?? Math.max(0, Date.now() - itemStartedAt);

      if (outcome.status === "cancelled" || options.isCancelled()) {
        cancelled = true;
        state.status = "cancelled";
        state.error = outcome.error;
        for (let rest = index + 1; rest < states.length; rest += 1) {
          states[rest]!.status = "cancelled";
        }
        emitUpdate(state);
        break;
      }

      if (outcome.status === "error" || state.failureCount > 0) {
        state.status = "error";
        state.failureCount = Math.max(1, state.failureCount);
        state.error = outcome.error || "SQL execution failed";
        if (!firstError) firstError = state.error;
        emitUpdate(state);

        if (!options.continueOnError) {
          stoppedByError = true;
          for (let rest = index + 1; rest < states.length; rest += 1) {
            states[rest]!.status = "skipped";
          }
          emitUpdate(state);
          break;
        }
      } else {
        state.status = "done";
        emitUpdate(state);
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      state.elapsedMs = Math.max(0, Date.now() - itemStartedAt);
      if (options.isCancelled()) {
        cancelled = true;
        state.status = "cancelled";
        for (let rest = index + 1; rest < states.length; rest += 1) {
          states[rest]!.status = "cancelled";
        }
        emitUpdate(state);
        break;
      }
      state.status = "error";
      state.failureCount = Math.max(1, state.failureCount);
      state.error = message;
      if (!firstError) firstError = message;
      emitUpdate(state);

      if (!options.continueOnError) {
        stoppedByError = true;
        for (let rest = index + 1; rest < states.length; rest += 1) {
          states[rest]!.status = "skipped";
        }
        emitUpdate(state);
        break;
      }
    }
  }

  let completedFiles = 0;
  let statementCount = 0;
  let successCount = 0;
  let failureCount = 0;
  let affectedRows = 0;
  for (const state of states) {
    if (state.status === "done" || state.status === "error") completedFiles += 1;
    statementCount += state.statementCount;
    successCount += state.successCount;
    failureCount += state.failureCount;
    affectedRows += state.affectedRows;
  }

  return {
    status: cancelled ? "cancelled" : stoppedByError ? "error" : "done",
    items: states,
    completedFiles,
    statementCount,
    successCount,
    failureCount,
    affectedRows,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    ...(firstError ? { firstError } : {}),
  };
}
