import type { BlobBoundStatement, DataGridRollbackUnavailableReason, DataGridSaveGuard } from "@/lib/backend/tauri";
import { usesSyntheticRowIdKey } from "@/lib/table/tableEditing";
import type { DatabaseType } from "@/types/database";

export const MAX_DATA_GRID_SAVED_REVERT_BATCHES_PER_TAB = 20;

export type DataGridSavedRevertUnavailableReason = DataGridRollbackUnavailableReason | "no_rollback_sql";

export interface DataGridSavedBatchRecord {
  id: string;
  savedAt: number;
  /** Scope fingerprint so a different table/database/connection never matches an old batch. */
  scopeKey: string;
  tableLabel: string;
  connectionId?: string;
  database?: string;
  executionSchema?: string;
  updates: number;
  inserts: number;
  deletes: number;
  /** Forward SQL statements that were committed. */
  statements: string[];
  /** Inverse SQL statements built from pre-commit exact values. */
  rollbackStatements: string[];
  /** Optimistic-concurrency pre-flight guards that must pass before executing inverse SQL. */
  rollbackGuards: DataGridSaveGuard[];
  /** Bound BLOB statements when the dialect requires bound parameters for rollback SQL. */
  rollbackBoundStatements?: BlobBoundStatement[];
  /** Total affected-row count expected when `rollbackStatements` executes cleanly. */
  expectedAffectedRows?: number;
  /** Explicit reason when saved-change revert must be disabled for this batch. */
  unavailableReason?: DataGridSavedRevertUnavailableReason;
}

export interface DataGridSavedRevertScopeInput {
  connectionId?: string;
  database?: string;
  schema?: string;
  tableName?: string;
  joinedTargetLabels?: readonly string[];
}

export function dataGridSavedRevertScopeKey(input: DataGridSavedRevertScopeInput): string {
  const target = input.joinedTargetLabels?.length ? [...new Set(input.joinedTargetLabels)].sort().join(",") : [input.schema ?? "", input.tableName ?? ""].join("\u0000");
  return [input.connectionId ?? "", input.database ?? "", target].join("\u0000");
}

export function resolveSavedRevertUnavailableReason(options: { databaseType?: DatabaseType; primaryKeys: readonly string[]; rollbackStatements: readonly string[]; preparedReason?: DataGridRollbackUnavailableReason }): DataGridSavedRevertUnavailableReason | undefined {
  if (options.preparedReason) return options.preparedReason;
  if (options.databaseType === "clickhouse" || options.primaryKeys.length === 0 || usesSyntheticRowIdKey(options.databaseType, [...options.primaryKeys])) {
    return "missing_primary_key";
  }
  if (options.rollbackStatements.length === 0) return "no_rollback_sql";
  return undefined;
}

export function dataGridSavedRevertReasonKey(
  reason: DataGridSavedRevertUnavailableReason,
): "grid.revertSavedUnavailableMissingPrimaryKey" | "grid.revertSavedUnavailableGeneratedKey" | "grid.revertSavedUnavailableDeletedRow" | "grid.revertSavedUnavailableUnsupportedEngine" | "grid.revertSavedUnavailableNoRollbackSql" {
  switch (reason) {
    case "missing_primary_key":
      return "grid.revertSavedUnavailableMissingPrimaryKey";
    case "generated_insert_key":
      return "grid.revertSavedUnavailableGeneratedKey";
    case "unrestorable_deleted_row":
      return "grid.revertSavedUnavailableDeletedRow";
    case "unsupported_engine":
      return "grid.revertSavedUnavailableUnsupportedEngine";
    case "no_rollback_sql":
      return "grid.revertSavedUnavailableNoRollbackSql";
  }
}

export function canRevertDataGridSavedBatch(batch: DataGridSavedBatchRecord | undefined): boolean {
  return !!batch && !batch.unavailableReason && batch.rollbackStatements.length > 0;
}

/**
 * Tab-scoped runtime registry of saved DataGrid batches.
 *
 * Kept strictly separate from `#13226`'s `pendingChangesCache` so already-saved
 * snapshots never appear as unsaved pending edits across tab switches or remounts.
 */
const savedRevertHistoryByTab = new Map<string, DataGridSavedBatchRecord[]>();

function tabHistoryKeyBelongsToTab(historyKey: string, tabId: string): boolean {
  return historyKey === tabId || historyKey.startsWith(`${tabId}-`);
}

function cloneSavedBatch(batch: DataGridSavedBatchRecord): DataGridSavedBatchRecord {
  return {
    ...batch,
    statements: [...batch.statements],
    rollbackStatements: [...batch.rollbackStatements],
    rollbackGuards: batch.rollbackGuards.map((guard) => ({ ...guard })),
    rollbackBoundStatements: batch.rollbackBoundStatements?.map((statement) => ({
      ...statement,
      blobParameters: [...statement.blobParameters],
    })),
  };
}

export function pushDataGridSavedBatch(tabKey: string, batch: DataGridSavedBatchRecord, maxBatches = MAX_DATA_GRID_SAVED_REVERT_BATCHES_PER_TAB): void {
  if (!tabKey) return;
  const limit = Math.max(1, Math.floor(maxBatches));
  const next = [...(savedRevertHistoryByTab.get(tabKey) ?? []), cloneSavedBatch(batch)];
  if (next.length > limit) {
    next.splice(0, next.length - limit);
  }
  savedRevertHistoryByTab.set(tabKey, next);
}

export function getDataGridSavedBatchesForTab(tabKey: string | undefined, scopeKey?: string): readonly DataGridSavedBatchRecord[] {
  if (!tabKey) return [];
  const entries = savedRevertHistoryByTab.get(tabKey);
  if (!entries?.length) return [];
  if (scopeKey === undefined) return entries;
  return entries.filter((entry) => entry.scopeKey === scopeKey);
}

export function getLatestDataGridSavedBatch(tabKey: string | undefined, scopeKey?: string): DataGridSavedBatchRecord | undefined {
  const entries = getDataGridSavedBatchesForTab(tabKey, scopeKey);
  return entries[entries.length - 1];
}

export function removeDataGridSavedBatch(tabKey: string | undefined, batchId: string): boolean {
  if (!tabKey) return false;
  const entries = savedRevertHistoryByTab.get(tabKey);
  if (!entries?.length) return false;
  const index = entries.findIndex((entry) => entry.id === batchId);
  if (index < 0) return false;
  entries.splice(index, 1);
  if (!entries.length) savedRevertHistoryByTab.delete(tabKey);
  return true;
}

export function clearDataGridSavedRevertHistoryForTab(tabId: string): void {
  if (!tabId) return;
  savedRevertHistoryByTab.delete(tabId);
  for (const key of savedRevertHistoryByTab.keys()) {
    if (tabHistoryKeyBelongsToTab(key, tabId)) {
      savedRevertHistoryByTab.delete(key);
    }
  }
}

export function clearAllDataGridSavedRevertHistory(): void {
  savedRevertHistoryByTab.clear();
}
