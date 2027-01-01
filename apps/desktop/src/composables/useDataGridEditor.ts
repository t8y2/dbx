import { createGridEditHistory, restoreDirtyRow, type GridEditEntry, type GridHistorySnapshot } from "@/lib/dataGrid/dataGridEditHistory";
import { rowWithChanges } from "@/lib/dataGrid/gridRowChanges";
import { joinedSaveOptions } from "@/lib/dataGrid/joinedRowChanges";
import { isAiPromptImeCompositionEvent } from "@/lib/ai/aiPromptKeyboard";
import { ref, shallowRef, triggerRef, computed, nextTick, watch, getCurrentInstance, onActivated, onBeforeUnmount, onDeactivated, onMounted, toRaw, type ComputedRef, type Ref } from "vue";
import * as api from "@/lib/backend/api";
import type { DataGridSaveGuard } from "@/lib/backend/tauri";
import type { MysqlBinaryTextDraft } from "@/lib/dataGrid/binaryCellDownload";
import type { CellValue } from "@/lib/dataGrid/cellValue";
import { coerceDataGridCellValue, dataGridCellEditorText } from "@/lib/dataGrid/dataGridCellCoercion";
import { focusDataGridEditorWithoutScrolling, preserveDataGridScrollPosition } from "@/lib/dataGrid/dataGridEditorFocus";
import {
  canRevertDataGridSavedBatch,
  clearDataGridSavedRevertHistoryForTab,
  dataGridSavedRevertReasonKey,
  dataGridSavedRevertScopeKey,
  getDataGridSavedBatchesForTab,
  pushDataGridSavedBatch,
  removeDataGridSavedBatch,
  resolveSavedRevertUnavailableReason,
  type DataGridSavedBatchRecord,
  type DataGridSavedRevertUnavailableReason,
} from "@/lib/dataGrid/dataGridSavedRevertHistory";
import { normalizeDataGridSaveError, type GridCellValue } from "@/lib/dataGrid/dataGridSql";
import { isOpaqueAggregateStateColumnType } from "@/lib/dataGrid/binaryCellDownload";
import { findColumnIndexByName, findColumnMetadata } from "@/lib/dataGrid/columnNameMatch";
import { rowStatusFilterAfterAddingRow, type RowStatusFilter } from "@/lib/dataGrid/gridRowStatus";
import type { GridNewRowMeta, GridNewRowPlacement } from "@/lib/dataGrid/gridNewRowPlacement";
import { dataGridPendingRowLimit, dataGridPreparationBatchSize, finishDataGridRowPreparation, runDataGridRowPreparation, type DataGridRowPreparationOptions, type DataGridRowPreparationProgress } from "@/lib/dataGrid/dataGridRowPreparation";
import { supportsDataGridTransaction } from "@/lib/table/tableEditing";
import { mysqlUtf8Literal, quoteMysqlTableIdentifier } from "@/lib/table/mysqlTableEngine";
import { useConnectionStore } from "@/stores/connectionStore";
import { useHistoryStore } from "@/stores/historyStore";
import { useProductionSafetyStore } from "@/stores/productionSafetyStore";
import { assessProductionSql, productionContextForDatabase } from "@/lib/database/productionSafety";
import { ensureReadOnlyWriteAccess, isWriteUnlockActive } from "@/lib/database/readOnlyWriteAccess";
import { mysqlDataCharsetEnabled } from "@/lib/connection/mysqlDataCharset";
import { isNativePostgresProfile } from "@/lib/connection/postgresProfile";
import { usesLightweightMysqlBrowser } from "@/lib/database/mysqlBrowserLoading";
import type { ColumnInfo, DatabaseType, QueryResult } from "@/types/database";
import { DBX_NEO4J_ELEMENT_ID_COLUMN, DBX_ROWID_COLUMN, isComputedOrGeneratedColumnInfo, usesSyntheticRowIdKey } from "@/lib/table/tableEditing";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { normalizeBackendError } from "@/lib/backend/errorUtils";
import { uuid } from "@/lib/common/utils";
import { readQualifiedName } from "@/lib/sql/insertValueHints";
import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";
import i18n from "@/i18n";

const KEYLESS_GUARD_UNVERIFIED_ERROR = "Cannot safely update or delete this row: the table has no primary key, and DBX could not check on the server whether the row can be targeted uniquely. Add a primary key or unique index before editing.";

interface RowItem {
  id: number;
  sourceIndex?: number;
  newIndex?: number;
  data: CellValue[];
  isNew: boolean;
  isDraft?: boolean;
  isDeleted: boolean;
  isDirtyCol: boolean[];
  status: string;
}

export const DATA_GRID_QUICK_ENTRY_DRAFT_ROW_ID = Number.MIN_SAFE_INTEGER;

type RowKind = "none" | "existing" | "new" | "draft";
type ConditionalUpdateOutcome = "not-started" | "running" | "completed" | "failed" | "unknown";

interface ConditionalUpdateExecution {
  executionId: string;
  dispatched: boolean;
  cancelRequested: boolean;
  cancelling: boolean;
  terminalCheckScheduled: boolean;
  outcome: ConditionalUpdateOutcome;
}

export type DataGridAppendPastedRowsResult = { ok: true; rowCount: number } | { ok: false; reason: "not-editable" | "invalid-target" | "target-not-empty" | "empty-paste" | "readonly-column" | "no-matching-columns" | "capacity-exceeded" | "cancelled" };

// Options for appending pasted rows. `skipUndoSnapshot` lets a caller that has
// already captured an undo snapshot (e.g. a mixed overwrite + append paste)
// avoid pushing a second, separate undo entry.
export interface DataGridPasteAppendOptions {
  skipUndoSnapshot?: boolean;
}

type CommitEditResult =
  | {
      changed: false;
      rowKind: RowKind;
    }
  | {
      changed: true;
      rowKind: Exclude<RowKind, "none">;
    };

interface CommitEditOptions {
  promoteDraft?: boolean;
  explicitValue?: CellValue;
}

type GridScrollerRef =
  | HTMLElement
  | {
      $el?: HTMLElement;
      el?: HTMLElement | { value?: HTMLElement };
      scrollToItem?: (index: number) => void;
      scrollToPosition?: (position: number) => void;
    };

export interface CustomSaveHandler {
  save: (changes: { dirtyRows: Map<number, Map<number, CellValue>>; newRows: CellValue[][]; newRowMeta: GridNewRowMeta[]; deletedRows: Set<number>; columns: string[]; rows: CellValue[][] }) => Promise<void>;
  applySavedChanges?: (changes: { dirtyRows: Map<number, Map<number, CellValue>>; columns: string[] }) => void;
  preview?: (changes: { dirtyRows: Map<number, Map<number, CellValue>>; newRows: CellValue[][]; newRowMeta: GridNewRowMeta[]; deletedRows: Set<number>; columns: string[]; rows: CellValue[][] }) => Promise<string[]>;
  /** Optional per-existing-row safety gate used before a deletion can be staged. */
  canDeleteRow?: (sourceIndex: number, row: readonly CellValue[]) => boolean;
  /** Selects an unconditional, statement-previewing confirmation before save. */
  confirmation?: "influxdb-v1-delete";
  /** Refresh after an execution error when a non-transactional batch may have partially succeeded. */
  reloadOnFailure?: boolean;
  canInsert?: boolean;
  canUpdate?: boolean;
  canDelete?: boolean;
  readonlyColumns?: string[];
  supportsInsert?: boolean;
  targetLabel?: string;
}

/** Summary handed to `confirmSaveRequest` for a final mutation review. */
export interface DataGridSaveConfirmationRequest {
  /** Rows with edited cells (one write per row). */
  updates: number;
  inserts: number;
  deletes: number;
  /** Save target name (table / sObject), when known. */
  targetLabel?: string;
  /** The SQL or pseudo-statements about to be executed. */
  statements: string[];
}

export interface DataGridRevertConfirmationRequest {
  batch: DataGridSavedBatchRecord;
}

export type DataGridRevertSavedChangeResult = { status: "reverted"; batch: DataGridSavedBatchRecord; affectedRows?: number } | { status: "cancelled" } | { status: "blocked"; reason: string } | { status: "conflict"; message: string } | { status: "error"; message: string };

export { clearDataGridSavedRevertHistoryForTab, getDataGridSavedBatchesForTab, type DataGridSavedBatchRecord, type DataGridSavedRevertUnavailableReason };

export interface SavedRowRefreshRequest {
  isCurrent: () => boolean;
  dirtyRows: ReadonlyMap<number, ReadonlyMap<number, CellValue>>;
  columns: readonly string[];
  rows: readonly (readonly CellValue[])[];
}

export interface UseDataGridEditorOptions {
  result: ComputedRef<Pick<QueryResult, "columns" | "rows" | "column_types" | "appended_from_row_count" | "raw_blob_cells">>;
  editable: ComputedRef<boolean | undefined>;
  databaseType: ComputedRef<DatabaseType | undefined>;
  connectionId: ComputedRef<string | undefined>;
  database: ComputedRef<string | undefined>;
  tableMeta: ComputedRef<
    | {
        schema?: string;
        tableName: string;
        columns: ColumnInfo[];
        primaryKeys: string[];
      }
    | undefined
  >;
  sourceColumns?: ComputedRef<Array<string | undefined> | undefined>;
  joinedWriteTargets?: ComputedRef<import("@/types/database").QueryTab["queryWriteTargets"]>;
  readonlyColumnIndexes?: ComputedRef<ReadonlySet<number> | undefined>;
  canEditExistingRows?: ComputedRef<boolean>;
  onExecuteSql: ComputedRef<((sql: string) => Promise<void>) | undefined>;
  customSaveHandler?: ComputedRef<CustomSaveHandler | undefined>;
  manualTransactionSessionId?: ComputedRef<string | undefined>;
  ensureManualTransactionSession?: ComputedRef<(() => Promise<string>) | undefined>;
  onManualTransactionMutation?: () => void;
  onSaveConflict?: (message: string) => void;
  sql: ComputedRef<string | undefined>;
  searchText: Ref<string>;
  whereFilterInput: Ref<string>;
  currentWhereInput: ComputedRef<string | undefined>;
  orderByInput: Ref<string>;
  rowStatusFilter: Ref<RowStatusFilter>;
  dataGridQuickEntryEnabled?: ComputedRef<boolean>;
  confirmDangerousRowDeletion?: ComputedRef<boolean>;
  /** Optional operator review before a save is executed. Auto-save never bypasses it. */
  confirmSaveRequest?: ComputedRef<((request: DataGridSaveConfirmationRequest) => Promise<boolean>) | undefined>;
  /** Optional operator review before reverting an already-saved batch. */
  confirmRevertSavedChange?: ComputedRef<((request: DataGridRevertConfirmationRequest) => Promise<boolean>) | undefined>;
  /** `生成 SQL 时包含数据库名` — qualify saved tables with their database. */
  includeDatabaseNameInSaveSql?: ComputedRef<boolean>;
  /** `生成 SQL 时为标识符添加引号` — false omits optional identifier quotes in saved statements (#17794). */
  quoteIdentifiersInSaveSql?: ComputedRef<boolean>;
  initialEditColumn?: ComputedRef<number>;
  /** Converts a grid value to the text presented by the cell editor. */
  cellEditorText?: (value: CellValue, columnIndex: number) => string;
  /** Normalizes user-entered editor text before cell type coercion. */
  normalizeEditorInput?: (value: string, columnIndex: number) => string;
  getRowItem: (rowId: number) => RowItem | undefined;
  pageSize: Ref<number>;
  currentPage: Ref<number>;
  cacheKey?: ComputedRef<string | undefined>;
  /**
   * Tab that owns the displayed result. A tab switch unmounts the grid while a
   * save is still running, so the in-flight save must be tracked per tab
   * (issue #13226).
   */
  tabId?: ComputedRef<string | undefined>;
  /** Identity of the displayed result payload; a new payload never inherits a running save. */
  resultViewGeneration?: ComputedRef<string | undefined>;
  /** 保存成功后结果负载被原地修改时通知宿主，使缓存的字节估算失效。 */
  onResultPayloadMutated?: () => void;
  prepareSaveBaseline?: (changes: { dirtyRows: ReadonlyMap<number, ReadonlyMap<number, CellValue>>; deletedRows: ReadonlySet<number> }) => Promise<void>;
  refreshSavedRows?: (request: SavedRowRefreshRequest) => Promise<boolean>;
  onCellValueChanged?: (rowId: number, columnIndex: number) => void;
  prepareFullReload?: () => void;
  /** The adopted save (started by a previous grid instance that is gone) finished and the host grid refreshed. */
  onAdoptedSaveCompleted?: () => void;
  hasPendingEditorDraft?: () => boolean;
  onChangesDiscarded?: () => void;
  emit: (event: "reload", sql?: string, searchText?: string, whereInput?: string, orderBy?: string, limit?: number, offset?: number) => void;
}

interface EditingCell {
  rowId: number;
  col: number;
  binaryText?: MysqlBinaryTextDraft;
}

export function snapshotEditingCell(cell: EditingCell): EditingCell {
  return cell.binaryText ? { ...cell, binaryText: { ...cell.binaryText } } : { ...cell };
}

interface PendingChangesSnapshot {
  manualSaveRequired?: boolean;
  newRows: CellValue[][];
  newRowMeta: GridNewRowMeta[];
  quickEntryDraftRow?: CellValue[];
  dirtyRows: Map<number, Map<number, CellValue>>;
  deletedRows: Set<number>;
  editingCell?: EditingCell | null;
  editValue?: string;
  hasPendingEditorDraft?: boolean;
  transactionActive?: boolean;
  scroll?: { top: number; left: number };
  // True only when this snapshot was written because the user navigated away from
  // this grid's own tab. A scroll-only snapshot may be replayed on remount only
  // with that provenance (#8524); every other remount reason — refresh,
  // re-execute, sort, paginate, eviction reload — still starts at the first row
  // (#7341).
  scrollFromTabSwitch?: boolean;
  // Written while this instance's save was in flight. The save already owns
  // those changes, so a remount must not restore them as pending (#13226).
  saving?: boolean;
  columnCount: number;
  rowCount: number;
}

interface PendingSaveSnapshot {
  newRows: CellValue[][];
  newRowRefs: CellValue[][];
  newRowMeta: GridNewRowMeta[];
  dirtyRows: Map<number, Map<number, CellValue>>;
  deletedRows: Set<number>;
}

interface SaveChangesOptions {
  autoSave?: boolean;
}

interface QueuedAutoSaveChange {
  sourceIndex: number;
  col: number;
  value: CellValue;
}

const pendingChangesCache = new Map<string, PendingChangesSnapshot>();
const closingPendingSnapshotTabs = new Set<string>();
const livePendingChanges = new Map<object, { cacheKey: () => string | undefined; state: () => "saving" | "pending" | undefined }>();

function isUntouchedGridNewRow(row: readonly CellValue[], meta: GridNewRowMeta | undefined): boolean {
  return meta?.untouched === true && row.every((value) => value === null);
}

function hasPendingChangesSnapshot(cached: PendingChangesSnapshot): boolean {
  return cached.dirtyRows.size > 0 || cached.newRows.some((row, index) => !isUntouchedGridNewRow(row, cached.newRowMeta[index])) || cached.deletedRows.size > 0 || cached.hasPendingEditorDraft === true || !!cached.quickEntryDraftRow?.some((value) => value !== null && String(value).trim() !== "");
}

/** Check the result being replaced, including drafts cached while its grid is hidden. */
export function dataGridPendingChangesState(cacheKey: string, tabId: string, revision?: string): "saving" | "pending" | undefined {
  if (adoptablePendingSave(saveRegistryKey(tabId, revision)) || adoptablePendingSave(saveRegistryKey(cacheKey, revision))) return "saving";
  let hasLiveEditor = false;
  let pending = false;
  for (const editor of livePendingChanges.values()) {
    if (editor.cacheKey() !== cacheKey) continue;
    hasLiveEditor = true;
    const state = editor.state();
    if (state === "saving") return state;
    pending ||= state === "pending";
  }
  if (hasLiveEditor) return pending ? "pending" : undefined;
  const cached = pendingChangesCache.get(cacheKey);
  if (!cached || cached.saving) return undefined;
  return hasPendingChangesSnapshot(cached) ? "pending" : undefined;
}

/**
 * In-flight saves, keyed by tab and result payload.
 *
 * A save keeps running after the grid that started it is unmounted (tab switch,
 * summary view), because the columns of a result key are the same for every
 * instance of that grid. Its side effects — `isSaving`, clearing the saved
 * pending changes, refreshing the viewer — all lived on the unmounted instance,
 * so returning to the tab showed the stale "498" badge, kept the commit button
 * enabled and never refreshed or reported the result (issue #13226).
 *
 * The next instance of the same tab and result adopts the save: it views
 * `isSaving` from here and reloads its result once the save settles. A record
 * outlives a save that settled while no grid was mounted, so that grid still
 * gets the refresh it missed; it is released once a grid consumed it, when the
 * tab closes, or when the tab's result is replaced.
 */
interface PendingSaveRecord {
  /** Id of this record: a settling save only ever settles its own record. */
  id: number;
  key: string;
  running: boolean;
  /** Number of edits in the dispatched snapshot. A returning grid has no staged edits while it waits. */
  changeCount: number;
  /** The instance that started the save: only another instance reports it. */
  owner: object;
  /** A grid that was unmounted mid-save asked to reload its result afterwards. */
  refreshAfter: boolean;
  /** The completion was already reported, so a remount never repeats it. */
  reported: boolean;
  /** The grid currently showing this result, if any: it reloads and reports. */
  live?: PendingSaveWatcher;
}

/** What a grid of the same tab and result can do for the save it adopted. */
interface PendingSaveWatcher {
  isMounted: () => boolean;
  /** The save failed: show its changes again so the user can retry. */
  restore: (snapshot: PendingSaveSnapshot) => void;
  refresh: () => void;
  reportSaved: () => void;
  /** The save it adopted settled: stop showing it as running. */
  settled: () => void;
}

/**
 * Saves grouped by key. Several grids can show the same tab and result payload
 * (split view); each save keeps its own record, and only a record that is still
 * running is adoptable.
 */
const pendingSaves = new Map<string, PendingSaveRecord[]>();
let saveInstanceSeq = 0;
let saveRecordSeq = 0;
/** Bumped on every registry change: grids read the non-reactive map through it. */
const pendingSavesVersion = ref(0);
const savedRevertHistoryVersion = ref(0);

function touchPendingSaves() {
  pendingSavesVersion.value++;
}

function touchSavedRevertHistory() {
  savedRevertHistoryVersion.value++;
}

/** Removes one record, keeping the other saves of the same grid alive. */
function dropPendingSave(record: PendingSaveRecord) {
  const list = pendingSaves.get(record.key);
  if (!list) return;
  const index = list.indexOf(record);
  if (index < 0) return;
  list.splice(index, 1);
  if (!list.length) pendingSaves.delete(record.key);
  touchPendingSaves();
}

/**
 * Reads registry state through the reactive version: the registry itself is a
 * module-level Map, so computeds must subscribe to the version to follow it.
 */
function readingPendingSaves<T>(value: T): T {
  void pendingSavesVersion.value;
  return value;
}

/** The save a returning grid adopts: the one still running for this grid. */
function adoptablePendingSave(key: string | undefined): PendingSaveRecord | undefined {
  if (!key) return undefined;
  return pendingSaves.get(key)?.find((record) => record.running);
}

/** The save whose reload is still owed to a returning grid. */
function owedPendingSave(key: string | undefined): PendingSaveRecord | undefined {
  if (!key) return undefined;
  return pendingSaves.get(key)?.find((record) => record.refreshAfter);
}

function saveRegistryKey(tabId: string, revision?: string) {
  return revision ? `${tabId}\u0000${revision}` : tabId;
}

const BEFORE_TAB_SWITCH_EVENT = "dbx:before-tab-switch";

function dataGridRowsIdentityChanged(previousRows: CellValue[][] | undefined, nextRows: CellValue[][], appendedFromRowCount?: number): boolean {
  if (!previousRows) return true;
  if (appendedFromRowCount !== previousRows.length || previousRows.length > nextRows.length) {
    if (previousRows.length !== nextRows.length) return true;
    return previousRows.some((row, index) => toRaw(row) !== toRaw(nextRows[index]));
  }
  // Infinite scrolling appends rows without changing existing source indexes.
  // Preserve pending edits only when every previously loaded row is the same object.
  return previousRows.some((row, index) => toRaw(row) !== toRaw(nextRows[index]));
}

function cacheKeyBelongsToTab(cacheKey: string, tabId: string) {
  return cacheKey === tabId || cacheKey.startsWith(`${tabId}-`);
}

function closedTabIdForCacheKey(cacheKey: string): string | undefined {
  for (const tabId of closingPendingSnapshotTabs) {
    if (cacheKeyBelongsToTab(cacheKey, tabId)) return tabId;
  }
  return undefined;
}

export function clearDataGridPendingSnapshotsForTab(tabId: string) {
  closingPendingSnapshotTabs.add(tabId);
  if (typeof window !== "undefined") {
    window.setTimeout(() => closingPendingSnapshotTabs.delete(tabId), 5000);
  } else {
    setTimeout(() => closingPendingSnapshotTabs.delete(tabId), 5000);
  }
  pendingChangesCache.delete(tabId);
  for (const key of pendingChangesCache.keys()) {
    if (cacheKeyBelongsToTab(key, tabId)) pendingChangesCache.delete(key);
  }
  // Its saves cannot be adopted any more either (#13226). Save keys are
  // `tabId\u0000revision` (or a cache key), so compare the part before it.
  const staleSaveKeys: string[] = [];
  for (const key of pendingSaves.keys()) {
    if (cacheKeyBelongsToTab(key.split("\u0000")[0] ?? key, tabId)) staleSaveKeys.push(key);
  }
  staleSaveKeys.forEach((key) => pendingSaves.delete(key));
  touchPendingSaves();
  clearDataGridSavedRevertHistoryForTab(tabId);
  touchSavedRevertHistory();
}

/** Exposed for tests: how many in-flight save records the registry holds. */
export function pendingDataGridSaveCount(): number {
  let count = 0;
  for (const records of pendingSaves.values()) count += records.length;
  return count;
}

export function clearDataGridPendingSnapshot(cacheKey: string) {
  pendingChangesCache.delete(cacheKey);
}

export function useDataGridEditor(options: UseDataGridEditorOptions) {
  const connectionStore = useConnectionStore();
  const historyStore = useHistoryStore();
  const productionSafetyStore = useProductionSafetyStore();

  const {
    result,
    editable,
    databaseType,
    connectionId,
    database,
    tableMeta,
    sourceColumns = computed(() => undefined),
    joinedWriteTargets = computed(() => undefined),
    readonlyColumnIndexes = computed(() => undefined),
    canEditExistingRows = computed(() => true),
    onExecuteSql,
    customSaveHandler,
    manualTransactionSessionId = computed(() => undefined),
    sql,
    searchText,
    orderByInput,
    rowStatusFilter,
    dataGridQuickEntryEnabled = computed(() => false),
    confirmDangerousRowDeletion = computed(() => true),
    includeDatabaseNameInSaveSql = computed(() => false),
    quoteIdentifiersInSaveSql = computed(() => true),
    initialEditColumn,
    cellEditorText,
    normalizeEditorInput,
    getRowItem,
    pageSize,
    currentPage,
    cacheKey,
    tabId,
    resultViewGeneration,
    onCellValueChanged,
    onAdoptedSaveCompleted,
  } = options;

  const editingCell = ref<EditingCell | null>(null);
  const editValue = ref("");
  const scrollerRef = ref<GridScrollerRef | null>(null);
  const dirtyRows = shallowRef<Map<number, Map<number, CellValue>>>(new Map());
  const newRows = ref<CellValue[][]>([]);
  const availableInsertRows = computed(() => Math.max(0, dataGridPendingRowLimit(result.value.columns.length) - newRows.value.length));

  function canAllocateNewRows(count: number): boolean {
    if (count <= availableInsertRows.value) return true;
    saveError.value = i18n.global.t("grid.insertRowsCapacityExceeded", { max: availableInsertRows.value });
    return false;
  }

  function rowPreparationIsCurrent(): () => boolean {
    const version = pendingChangesVersion.value;
    const rows = newRows.value;
    const sourceRows = result.value.rows;
    const columns = result.value.columns;
    return () => !!editable.value && !isSaving.value && !isConditionalUpdateActive.value && pendingChangesVersion.value === version && newRows.value === rows && result.value.rows === sourceRows && result.value.columns === columns;
  }
  // Parallel to newRows: one stable token + display placement per pending row.
  // Kept in lockstep with every structural mutation of newRows.
  const newRowMeta = ref<GridNewRowMeta[]>([]);
  let nextNewRowToken = 1;
  // Structural edits replace the metadata array. Cell edits keep each token
  // stable, so undo can reuse the maximum across the entire edit sequence.
  const restoredNextToken = computed(() => toRaw(newRowMeta.value).reduce((next, item) => Math.max(next, item.token + 1), 1));
  function allocateNewRowMeta(placement: GridNewRowPlacement | null, sourceIndex?: number, editedColumns?: readonly number[]): GridNewRowMeta {
    return { token: nextNewRowToken++, placement, sourceIndex, editedColumns: editedColumns?.length ? [...editedColumns] : undefined };
  }
  function cloneNewRowMeta(meta: readonly GridNewRowMeta[]): GridNewRowMeta[] {
    return toRaw(meta).map((entry) => {
      const item = toRaw(entry);
      const cloned: GridNewRowMeta = { token: item.token, placement: item.placement ? { ...toRaw(item.placement) } : null, sourceIndex: item.sourceIndex, editedColumns: item.editedColumns ? [...toRaw(item.editedColumns)] : undefined };
      if (item.untouched === true) cloned.untouched = true;
      return cloned;
    });
  }

  function updateNewRowEditedColumns(newIndex: number, col: number, value: CellValue) {
    const meta = newRowMeta.value[newIndex];
    if (meta) delete meta.untouched;
    if (!meta || meta.sourceIndex === undefined) return;
    const baseline = result.value.rows[meta.sourceIndex]?.[col];
    const edited = new Set(meta.editedColumns);
    if (value === baseline) edited.delete(col);
    else edited.add(col);
    meta.editedColumns = edited.size > 0 ? [...edited].sort((left, right) => left - right) : undefined;
  }

  function clonedRowMeta(item: RowItem, row: readonly CellValue[]): GridNewRowMeta {
    const inherited = item.newIndex === undefined ? undefined : newRowMeta.value[item.newIndex];
    const sourceIndex = item.sourceIndex ?? inherited?.sourceIndex;
    const edited = new Set(inherited?.editedColumns);
    if (item.sourceIndex !== undefined) {
      for (const column of dirtyRows.value.get(item.sourceIndex)?.keys() ?? []) edited.add(column);
    }
    if (sourceIndex !== undefined) {
      const baseline = result.value.rows[sourceIndex] ?? [];
      row.forEach((value, column) => {
        if (value !== baseline[column]) edited.add(column);
      });
    }
    const placement = item.isNew && item.newIndex !== undefined ? (inherited ? { anchorId: -inherited.token, position: "below" as const } : null) : sourceIndex === undefined ? null : { anchorId: sourceIndex, position: "below" as const };
    return allocateNewRowMeta(placement, sourceIndex, [...edited]);
  }
  // Restore a metadata snapshot and resume token allocation past its maximum so
  // newly created rows never collide with tokens held by restored rows (a fresh
  // composable instance starts the counter at 1 again).
  function restoreNewRowMeta(meta: readonly GridNewRowMeta[]) {
    newRowMeta.value = cloneNewRowMeta(meta);
    nextNewRowToken = restoredNextToken.value;
  }
  const deletedRows = ref<Set<number>>(new Set());
  const quickEntryDraftRow = ref<CellValue[]>([]);
  // History must respect the same lock as direct edits: restoring a snapshot
  // would replace the row references used to retire successful INSERTs.
  const savingNewRows = new WeakSet<CellValue[]>();
  const savingStructure = ref(false);
  const history = createGridEditHistory(inverseEdit, restoreEdit, (entry) => {
    if (!savingStructure.value || entry.kind === "existing") return true;
    return entry.kind === "insert" && !savingNewRows.has(newRows.value[entry.index]!);
  });
  const { canUndoPendingChange, canRedoPendingChange, undoPendingChange, redoPendingChange, clearPendingChangeHistory } = history;
  const pendingChangesVersion = ref(0);
  const manualSaveRequired = ref(false);
  let restoredEditingCell = false;
  let restoredTransactionActive = false;
  let suppressNextBlurCommit = false;
  let pendingAutoSaveRequested = false;
  const queuedAutoSaveChanges = new Map<string, QueuedAutoSaveChange>();
  let draftPromotionScheduled = false;
  let pendingScrollRestore: PendingChangesSnapshot["scroll"] | undefined;
  // Instance-scoped so it survives the second save: a tab switch saves once from
  // onBeforeTabSwitch and again from onBeforeUnmount on this same instance.
  let scrollSnapshotFromTabSwitch = false;
  let saveScrollSnapshotTimer = 0;
  let componentActive = true;
  // Without a component instance (plain unit usage) there is no lifecycle to
  // follow: the editor is the live grid from the start.
  const componentInstance = getCurrentInstance();
  let mounted = !componentInstance;

  // A save belongs to the grid of a tab and result payload, so the grid that
  // replaces it finds it and views its busy state until it settles (#13226).
  // A grid without either identity can only be replaced by itself.
  const instanceSaveKey = `instance-${++saveInstanceSeq}`;
  const saveOwner = {};
  const currentSaveKey = () => {
    const tab = tabId?.value;
    if (tab) return saveRegistryKey(tab, resultViewGeneration?.value);
    const key = cacheKey?.value;
    return key ? saveRegistryKey(key, resultViewGeneration?.value) : instanceSaveKey;
  };
  let pendingSaveKey = currentSaveKey();
  // The save this instance shows: started here or adopted from the registry.
  // Tracked per instance, so a grid never settles or consumes another grid's
  // save on the same result (split view).
  let currentRecord: PendingSaveRecord | undefined;
  const isAdoptedRunning = () => readingPendingSaves(currentRecord?.running) === true;

  // Restore cached pending changes from a previous instance (e.g. after result eviction + reload)
  const key = cacheKey?.value;
  if (key) {
    const cached = pendingChangesCache.get(key);
    // A snapshot written while a save was in flight belongs to that save. Once
    // the save is gone (and this instance did not adopt it) restoring it would
    // resurrect changes the server already has (#13226).
    const savedByGoneSave = cached?.saving === true && !isAdoptedRunning();
    if (cached && !savedByGoneSave && cached.columnCount === result.value.columns.length && cached.rowCount === result.value.rows.length) {
      newRows.value = cached.newRows;
      restoreNewRowMeta(cached.newRowMeta ?? []);
      quickEntryDraftRow.value = cached.quickEntryDraftRow ? [...cached.quickEntryDraftRow] : [];
      dirtyRows.value = cached.dirtyRows;
      deletedRows.value = cached.deletedRows;
      manualSaveRequired.value = cached.manualSaveRequired === true;
      editingCell.value = cached.editingCell ?? null;
      editValue.value = cached.editValue ?? "";
      restoredEditingCell = !!cached.editingCell;
      restoredTransactionActive = cached.transactionActive === true;
      // A scroll-only snapshot (no pending edits, draft row, or active cell editor)
      // must not drag a remounted grid back to the previous viewport unless we know
      // why the previous instance went away. Two reasons justify replaying it: the
      // snapshot carries edit state the user must land back on, or the previous
      // instance was torn down by a tab switch (#8524) — data tabs render a single
      // active pane keyed by tab id, so returning to a tab remounts the grid. A
      // fresh or reloaded result still starts at the first row (#7341).
      const snapshotHasEditState = cached.newRows.length > 0 || cached.dirtyRows.size > 0 || cached.deletedRows.size > 0 || !!cached.editingCell || !!cached.quickEntryDraftRow;
      pendingScrollRestore = snapshotHasEditState || cached.scrollFromTabSwitch === true ? cached.scroll : undefined;
      pendingChangesCache.delete(key);
    } else {
      pendingChangesCache.delete(key);
    }
  }

  const dirtyRowCount = computed(() => dirtyRows.value.size);
  // Untouched blank rows are layout placeholders. They remain available for
  // editing, but do not represent a change that can be submitted.
  const newRowCount = computed(() => newRows.value.reduce((count, row, index) => count + (isUntouchedNewRow(row, index) ? 0 : 1), 0));
  const deletedRowCount = computed(() => deletedRows.value.size);
  const pendingChangeCount = computed(() => dirtyRowCount.value + newRowCount.value + deletedRowCount.value);
  const hasPendingChanges = computed(() => pendingChangeCount.value > 0);
  const resolvedDatabaseType = computed(() => databaseType.value ?? effectiveDatabaseTypeForConnection(connectionStore.getConfig(connectionId.value ?? "")));

  // --- Transaction state ---
  const transactionActive = ref(false);
  // True while this instance saves or while it adopted the save of a previous
  // instance for the same tab and result. It stays a plain writable ref: the
  // registry mirrors an adopted save into it, and hosts (and tests) may pin it.
  const isSaving = ref(false);
  // Busy state this instance owns itself, so mirroring an adopted save never
  // clears a save this instance is running.
  let localSaveBusy = false;
  const setLocalSaveBusy = (busy: boolean) => {
    localSaveBusy = busy;
    if (!busy) savingStructure.value = false;
    isSaving.value = busy || isAdoptedRunning();
  };
  const adoptedSave = computed(() => isAdoptedRunning());
  const adoptedSaveChangeCount = computed(() => {
    if (!isSaving.value) return 0;
    const record = readingPendingSaves(currentRecord);
    return record?.running && record.owner !== saveOwner ? record.changeCount : 0;
  });
  const isRevertingSavedChange = ref(false);
  const saveError = ref("");
  const previewValidationMessage = ref("");
  const conditionalUpdateExecution = shallowRef<ConditionalUpdateExecution>();
  const isConditionalUpdateActive = computed(() => conditionalUpdateExecution.value !== undefined);

  const currentSavedHistoryKey = () => tabId?.value ?? cacheKey?.value ?? instanceSaveKey;
  const currentSavedRevertScopeKey = computed(() =>
    dataGridSavedRevertScopeKey({
      connectionId: connectionId.value,
      database: database.value,
      schema: tableMeta.value?.schema,
      tableName: tableMeta.value?.tableName,
      joinedTargetLabels: joinedWriteTargets.value?.map(({ tableMeta: target }) => [target.database, target.schema, target.tableName].filter(Boolean).join(".")),
    }),
  );
  const savedRevertHistory = computed<readonly DataGridSavedBatchRecord[]>(() => {
    void savedRevertHistoryVersion.value;
    return getDataGridSavedBatchesForTab(currentSavedHistoryKey(), currentSavedRevertScopeKey.value);
  });
  const latestSavedBatch = computed<DataGridSavedBatchRecord | undefined>(() => savedRevertHistory.value[savedRevertHistory.value.length - 1]);
  const hasPendingRevertEdits = computed(() => hasPendingChanges.value || !!editingCell.value || hasLivePendingEditorDraft());
  const revertSavedDisabledReason = computed<string | undefined>(() => {
    const latest = latestSavedBatch.value;
    if (!latest) return undefined;
    if (latest.unavailableReason) return i18n.global.t(dataGridSavedRevertReasonKey(latest.unavailableReason));
    if (latest.rollbackStatements.length === 0) return i18n.global.t(dataGridSavedRevertReasonKey("no_rollback_sql"));
    if (hasPendingRevertEdits.value) return i18n.global.t("grid.revertSavedPendingChangesFirst");
    return undefined;
  });
  const canRevertSavedChange = computed(() => {
    return !!editable.value && canRevertDataGridSavedBatch(latestSavedBatch.value) && !hasPendingRevertEdits.value && !isSaving.value && !isRevertingSavedChange.value;
  });

  const hasBackendSaveTarget = computed(() => !!connectionId.value && !!tableMeta.value);
  // External JDBC drivers have no batch-transaction path even when their dialect
  // is inferred as a transactional engine (e.g. a driver reporting itself as H2),
  // so the raw connection type decides whether saves run in a transaction (#12657).
  const transactionDatabaseType = computed(() => (connectionStore.getConfig(connectionId.value ?? "")?.db_type === "jdbc" ? "jdbc" : resolvedDatabaseType.value));
  const useTransaction = computed(() => editable.value && supportsDataGridTransaction(transactionDatabaseType.value) && (!!customSaveHandler?.value || hasBackendSaveTarget.value));

  if (hasPendingChanges.value && useTransaction.value) {
    transactionActive.value = true;
  }
  if (restoredTransactionActive && useTransaction.value) transactionActive.value = true;
  if (restoredEditingCell) {
    focusEditInput();
  }

  function focusEditInput(select = true) {
    // `selectText` is tri-state: true selects the full value once when the
    // editor opens, false places the caret at the end, and undefined only
    // refocuses without touching the selection. The requestAnimationFrame
    // retry below uses the undefined mode so a user who starts typing or
    // moving the caret immediately after the editor opens is not clobbered by
    // a second select-all on a later frame.
    const focusInput = (selectText?: boolean) => {
      if (typeof document === "undefined") return;
      const scroller = getScrollerElement();
      const root = scroller?.closest("[data-grid-root]");
      const input = (root ?? document).querySelector(".cell-edit-input") as HTMLInputElement | HTMLTextAreaElement | null;
      if (input) focusDataGridEditorWithoutScrolling(input, scroller);
      if (selectText === undefined) return;
      if (selectText && input) {
        if (input instanceof HTMLTextAreaElement && input.dataset.expandedCellEditor === "true") {
          // Expanded editors must match single-line editors: a double-click selects the whole value.
          input.select();
          input.setSelectionRange?.(0, input.value.length);
          input.scrollTop = 0;
        } else {
          input.select();
          input.setSelectionRange?.(0, input.value.length);
        }
      } else if (input) {
        input.setSelectionRange?.(input.value.length, input.value.length);
      }
    };
    nextTick(() => {
      focusInput(select);
      if (typeof requestAnimationFrame === "undefined") return;
      let attempts = 0;
      const focusNextFrame = () => {
        focusInput(undefined);
        attempts += 1;
        if (attempts < 3) requestAnimationFrame(focusNextFrame);
      };
      requestAnimationFrame(focusNextFrame);
    });
  }

  function enterTransaction() {
    transactionActive.value = true;
  }

  function exitTransaction() {
    transactionActive.value = false;
  }

  function touchPendingChanges() {
    // Save errors describe the previous pending snapshot; edits, undo/redo, and rollback make them stale.
    saveError.value = "";
    previewValidationMessage.value = "";
    pendingChangesVersion.value++;
    clearCachedPendingChangesIfClean();
  }

  function pendingChangesSnapshot(): GridHistorySnapshot {
    return finishDataGridRowPreparation(preparePendingChangesSnapshot());
  }

  function* preparePendingChangesSnapshot(): Generator<DataGridRowPreparationProgress, GridHistorySnapshot> {
    const sourceRows = toRaw(newRows.value);
    const sourceMeta = toRaw(newRowMeta.value);
    const rows: CellValue[][] = [];
    const meta: GridNewRowMeta[] = [];
    const batchSize = dataGridPreparationBatchSize(result.value.columns.length);
    if (sourceRows.length > batchSize) yield { completed: 0, total: sourceRows.length };
    let cellCount = 0;
    for (let index = 0; index < sourceRows.length; index++) {
      const row = toRaw(sourceRows[index]!);
      rows.push([...row]);
      cellCount += row.length;
      if (sourceMeta[index]) meta.push(...cloneNewRowMeta([sourceMeta[index]!]));
      if (sourceRows.length > batchSize && ((index + 1) % batchSize === 0 || index + 1 === sourceRows.length)) yield { completed: index + 1, total: sourceRows.length };
    }
    const changes = new Map([...toRaw(dirtyRows.value)].map(([rowIndex, values]) => [rowIndex, new Map(toRaw(values))]));
    for (const values of changes.values()) cellCount += values.size;
    cellCount += deletedRows.value.size + quickEntryDraftRow.value.length;
    return {
      kind: "snapshot",
      cellCount,
      manualSaveRequired: manualSaveRequired.value,
      newRows: rows,
      newRowMeta: meta,
      quickEntryDraftRow: quickEntryDraftRow.value.length > 0 ? [...toRaw(quickEntryDraftRow.value)] : undefined,
      dirtyRows: changes,
      deletedRows: new Set(toRaw(deletedRows.value)),
      transactionActive: transactionActive.value,
    };
  }

  function pushUndoSnapshot(snapshot = pendingChangesSnapshot()) {
    history.push(snapshot);
  }

  function captureRowEdit(kind: "insert" | "existing", index: number, position?: number): GridEditEntry {
    const state = { transactionActive: transactionActive.value, manualSaveRequired: manualSaveRequired.value };
    if (kind === "insert") {
      const row = [...toRaw(newRows.value[index]!)];
      const meta = cloneNewRowMeta([newRowMeta.value[index]!])[0]!;
      return { ...state, kind, index, row, meta, cellCount: row.length };
    }
    const current = dirtyRows.value.get(index);
    return { ...state, kind, index, position, changes: current ? new Map(current) : undefined, cellCount: current?.size ?? 0 };
  }

  function inverseEdit(entry: GridEditEntry): GridEditEntry {
    if (entry.kind === "snapshot") return pendingChangesSnapshot();
    return captureRowEdit(entry.kind, entry.index, entry.kind === "existing" ? entry.position : undefined);
  }

  // Inserts/deletes, draft promotion and mixed pastes can change row indexes.
  // Keep one full checkpoint for those operations. A normal edit only needs
  // the affected row, including its insertion metadata or dirty-column order.
  function recordCellEdit(item: RowItem, removingLastChange = false) {
    if (isBatching) {
      if (!batchUndoSnapshotPushed) pushUndoSnapshot();
      batchUndoSnapshotPushed = true;
    } else if (draftPromotionScheduled || item.isDraft) {
      pushUndoSnapshot();
    } else if (item.isNew && item.newIndex !== undefined && newRowMeta.value[item.newIndex]) {
      history.push(captureRowEdit("insert", item.newIndex));
    } else if (item.sourceIndex !== undefined) {
      const position = removingLastChange ? [...dirtyRows.value.keys()].indexOf(item.sourceIndex) : undefined;
      history.push(captureRowEdit("existing", item.sourceIndex, position));
    } else pushUndoSnapshot();
  }

  function restoreEdit(entry: GridEditEntry) {
    if (entry.kind !== "snapshot") nextNewRowToken = restoredNextToken.value;
    const previous = dirtyRows.value;
    manualSaveRequired.value = entry.manualSaveRequired;
    transactionActive.value = entry.transactionActive && useTransaction.value === true;
    queuedAutoSaveChanges.clear();
    editingCell.value = null;
    if (entry.kind === "existing") {
      const previousRow = previous.get(entry.index);
      const restored = restoreDirtyRow(previous, entry);
      if (previous === restored) triggerRef(dirtyRows);
      else dirtyRows.value = restored;
      notifyChangedCells(entry.index, previousRow, entry.changes);
    } else if (entry.kind === "insert") {
      newRows.value[entry.index] = entry.row;
      newRowMeta.value[entry.index] = entry.meta;
    } else {
      // The popped checkpoint is now owned by the editor. Its inverse was
      // captured before restoring, so the two stacks never share live data.
      newRows.value = entry.newRows;
      restoreNewRowMeta(entry.newRowMeta);
      quickEntryDraftRow.value = entry.quickEntryDraftRow ?? emptyDraftRow();
      dirtyRows.value = entry.dirtyRows;
      deletedRows.value = entry.deletedRows;
      for (const index of new Set([...previous.keys(), ...entry.dirtyRows.keys()])) {
        notifyChangedCells(index, previous.get(index), entry.dirtyRows.get(index));
      }
    }
    touchPendingChanges();
  }

  function notifyChangedCells(rowIndex: number, before: Map<number, CellValue> | undefined, after: Map<number, CellValue> | undefined) {
    if (!onCellValueChanged) return;
    for (const columnIndex of new Set([...(before?.keys() ?? []), ...(after?.keys() ?? [])])) {
      if ((before?.has(columnIndex) ?? false) !== (after?.has(columnIndex) ?? false) || before?.get(columnIndex) !== after?.get(columnIndex)) onCellValueChanged(rowIndex, columnIndex);
    }
  }

  // --- Scroll helpers ---
  let isCancelling = false;
  let isCommitting = false;
  let cancelScrollRestoreFrame = 0;
  let resetScrollFrame = 0;
  let resetScrollAfterResult = false;

  function getScrollerElement(): HTMLElement | null {
    const scroller = scrollerRef.value;
    if (!scroller) return null;
    if (scroller instanceof HTMLElement) return scroller;
    if (scroller.$el instanceof HTMLElement) return scroller.$el;
    if (scroller.el instanceof HTMLElement) return scroller.el;
    if (scroller.el?.value instanceof HTMLElement) return scroller.el.value;
    return null;
  }

  function scrollGridToTop() {
    const scroller = scrollerRef.value;
    if (scroller && !(scroller instanceof HTMLElement)) {
      scroller.scrollToItem?.(0);
      scroller.scrollToPosition?.(0);
    }
    const el = getScrollerElement();
    if (el) el.scrollTop = 0;
  }

  // Every caller below expresses an explicit "new viewport" intent (sort, filter,
  // paginate, refresh, result identity change). Drop the tab-switch provenance so a
  // snapshot written earlier cannot drag the next mount back to the old offset.
  // The already-written cache entry is fixed up in place because a switch can be
  // dispatched without completing, and with split groups the global activeTabId
  // watcher can name a tab belonging to another still-mounted grid.
  function clearTabSwitchScrollProvenance() {
    scrollSnapshotFromTabSwitch = false;
    const k = cacheKey?.value;
    const cached = k ? pendingChangesCache.get(k) : undefined;
    if (cached?.scrollFromTabSwitch) cached.scrollFromTabSwitch = false;
  }

  function resetGridVerticalScroll(afterResult = false) {
    if (afterResult) resetScrollAfterResult = true;
    clearTabSwitchScrollProvenance();
    if (resetScrollFrame) cancelAnimationFrame(resetScrollFrame);
    scrollGridToTop();
    nextTick(() => {
      scrollGridToTop();
      resetScrollFrame = requestAnimationFrame(() => {
        scrollGridToTop();
        resetScrollFrame = 0;
      });
    });
  }

  function preserveScrollPosition() {
    return preserveDataGridScrollPosition(getScrollerElement());
  }

  function readScrollPosition(): PendingChangesSnapshot["scroll"] | undefined {
    const el = getScrollerElement();
    if (!el) return undefined;
    const top = Math.max(0, el.scrollTop);
    const left = Math.max(0, el.scrollLeft);
    if (top === 0 && left === 0) return undefined;
    return { top, left };
  }

  function applyScrollPosition(scroll: PendingChangesSnapshot["scroll"] | undefined) {
    if (!scroll) return;
    const restoreScroll = () => {
      const scroller = scrollerRef.value;
      if (scroller && !(scroller instanceof HTMLElement)) {
        scroller.scrollToPosition?.(scroll.top);
      }
      const el = getScrollerElement();
      if (!el) return;
      el.scrollTo?.({ top: scroll.top, left: scroll.left });
      el.scrollTop = scroll.top;
      el.scrollLeft = scroll.left;
    };
    restoreScrollAcrossFrames(restoreScroll);
  }

  function clearScrollSnapshotTimer() {
    if (!saveScrollSnapshotTimer) return;
    if (typeof window !== "undefined") window.clearTimeout(saveScrollSnapshotTimer);
    else clearTimeout(saveScrollSnapshotTimer);
    saveScrollSnapshotTimer = 0;
  }

  function recordScrollPosition(scroll = readScrollPosition()) {
    pendingScrollRestore = scroll;
    const k = cacheKey?.value;
    if (!k || typeof window === "undefined") return;
    clearScrollSnapshotTimer();
    saveScrollSnapshotTimer = window.setTimeout(() => {
      saveScrollSnapshotTimer = 0;
      if (!mounted || isSaving.value) return;
      savePendingSnapshot(true, true);
    }, 120);
  }

  function focusScrollerWithoutScrolling() {
    const el = getScrollerElement();
    if (!el) return;
    if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "-1");
    el.focus({ preventScroll: true });
  }

  function restoreScrollAcrossFrames(restoreScroll: () => void) {
    if (cancelScrollRestoreFrame) cancelAnimationFrame(cancelScrollRestoreFrame);
    restoreScroll();
    nextTick(() => {
      restoreScroll();
      if (typeof requestAnimationFrame !== "function") {
        isCancelling = false;
        return;
      }
      let attempts = 0;
      const restoreNextFrame = () => {
        restoreScroll();
        attempts += 1;
        if (attempts >= 8) {
          cancelScrollRestoreFrame = 0;
          isCancelling = false;
          return;
        }
        cancelScrollRestoreFrame = requestAnimationFrame(restoreNextFrame);
      };
      cancelScrollRestoreFrame = requestAnimationFrame(restoreNextFrame);
    });
  }

  function getResetScrollAfterResult() {
    return resetScrollAfterResult;
  }

  function clearResetScrollAfterResult() {
    resetScrollAfterResult = false;
  }

  function cleanupFrames() {
    if (resetScrollFrame) cancelAnimationFrame(resetScrollFrame);
    if (cancelScrollRestoreFrame) cancelAnimationFrame(cancelScrollRestoreFrame);
    clearScrollSnapshotTimer();
  }

  // --- Cell value coercion ---
  interface ApplyCellValueOptions {
    binaryFileImport?: boolean;
    preserveEmptyString?: boolean;
    emptyStringAsNull?: boolean;
  }

  function coerceCellValue(value: string, oldValue: CellValue | undefined, columnIndex: number, options: ApplyCellValueOptions = {}): CellValue {
    return coerceDataGridCellValue({
      binaryFileImport: options.binaryFileImport,
      value: options.binaryFileImport ? value : (normalizeEditorInput?.(value, columnIndex) ?? value),
      oldValue,
      databaseType: resolvedDatabaseType.value,
      columnInfo: tableColumnForGridColumn(columnIndex),
      preserveEmptyString: options.preserveEmptyString,
      emptyStringAsNull: options.emptyStringAsNull,
    }) as CellValue;
  }

  function coerceCommittedCellValue(value: string, currentValue: CellValue | undefined, oldValue: CellValue | undefined, columnIndex: number): CellValue {
    const editorText =
      cellEditorText?.(currentValue ?? null, columnIndex) ??
      dataGridCellEditorText({
        value: currentValue,
        databaseType: resolvedDatabaseType.value,
        columnInfo: tableColumnForGridColumn(columnIndex),
      });
    // Keep the original CellValue when the editor text was not changed. This
    // avoids turning a displayed value such as number 1 into string "1" when
    // result and table metadata use different representations.
    if (value === editorText) return currentValue ?? null;
    return coerceCellValue(value, oldValue, columnIndex);
  }

  let isBatching = false;
  let batchUndoSnapshotPushed = false;
  let batchMutated = false;
  let batchColumnInfoCache: Map<number, ColumnInfo | undefined> | null = null;

  function beginBatch(options: { captureUndo?: boolean } = {}) {
    if (isBatching) return;
    isBatching = true;
    // A mixed overwrite + append paste captures one undo snapshot up front so
    // the subsequent INSERT does not add a second, separate undo entry.
    batchUndoSnapshotPushed = options.captureUndo === true;
    if (batchUndoSnapshotPushed) pushUndoSnapshot();
    batchMutated = false;
    batchColumnInfoCache = new Map();
  }

  function commitBatch() {
    if (!isBatching) return;
    isBatching = false;
    batchColumnInfoCache = null;
    if (!batchMutated) return;
    triggerRef(dirtyRows);
    touchPendingChanges();
  }

  function markBatchMutated() {
    if (isBatching) batchMutated = true;
  }

  function tableColumnForGridColumn(columnIndex: number): ColumnInfo | undefined {
    if (isBatching && batchColumnInfoCache) {
      if (batchColumnInfoCache.has(columnIndex)) {
        return batchColumnInfoCache.get(columnIndex);
      }
    }
    const columnName = sourceColumns.value?.[columnIndex] ?? result.value.columns[columnIndex];
    const sourceTarget = joinedWriteTargets.value?.find((target) => target.sourceColumns[columnIndex] !== undefined);
    const metadata = sourceTarget?.tableMeta ?? tableMeta.value;
    const info = columnName ? findColumnMetadata(metadata?.columns, columnName) : undefined;
    if (isBatching && batchColumnInfoCache) {
      batchColumnInfoCache.set(columnIndex, info);
    }
    return info;
  }

  function canEditColumn(columnIndex: number): boolean {
    const sources = sourceColumns.value;
    if (isConditionalUpdateActive.value || (sources && sources[columnIndex] === undefined) || readonlyColumnIndexes.value?.has(columnIndex)) {
      return false;
    }
    if (sources?.[columnIndex] === DBX_ROWID_COLUMN && resolvedDatabaseType.value === "oracle" && usesSyntheticRowIdKey("oracle", tableMeta.value?.primaryKeys ?? [])) return false;
    return !isComputedOrGeneratedColumnInfo(tableColumnForGridColumn(columnIndex));
  }

  // --- Row data helpers ---
  function rowDataWithChanges(row: CellValue[], sourceIndex: number): CellValue[] {
    return rowWithChanges(row, dirtyRows.value.get(sourceIndex));
  }

  function editingSourceRowItem(rowId: number): RowItem | undefined {
    if (!dataGridQuickEntryEnabled.value || rowId < 0) return undefined;
    const row = result.value.rows[rowId];
    if (!row || deletedRows.value.has(rowId)) return undefined;
    const dirty = dirtyRows.value.get(rowId);
    return {
      id: rowId,
      sourceIndex: rowId,
      data: rowDataWithChanges(row, rowId),
      isNew: false,
      isDeleted: false,
      isDirtyCol: result.value.columns.map((_, colIdx) => !!dirty?.has(colIdx)),
      status: dirty?.size ? "edited" : "clean",
    };
  }

  function emptyDraftRow(): CellValue[] {
    return result.value.columns.map(() => null);
  }

  function ensureQuickEntryDraftRow() {
    if (quickEntryDraftRow.value.length !== result.value.columns.length) {
      quickEntryDraftRow.value = emptyDraftRow();
    }
  }

  function draftRowHasValue(row = quickEntryDraftRow.value): boolean {
    return row.some((value) => value !== null && String(value).trim() !== "");
  }

  function hasPendingInlineEditDraft(): boolean {
    const cell = editingCell.value;
    if (!cell) return false;
    const item = getRowItem(cell.rowId) ?? editingSourceRowItem(cell.rowId);
    if (!item || item.isDeleted) return false;
    const currentValue = item.data[cell.col] ?? null;
    const originalText =
      cellEditorText?.(currentValue, cell.col) ??
      dataGridCellEditorText({
        value: currentValue,
        databaseType: resolvedDatabaseType.value,
        columnInfo: tableColumnForGridColumn(cell.col),
      });
    return editValue.value !== originalText;
  }

  function hasLivePendingEditorDraft(): boolean {
    return options.hasPendingEditorDraft ? options.hasPendingEditorDraft() : hasPendingInlineEditDraft();
  }

  function clearCachedPendingChanges(preserveScroll = true) {
    const k = cacheKey?.value;
    if (!k) return;
    const cached = pendingChangesCache.get(k);
    if (!cached) return;
    if (!preserveScroll || !cached.scroll) {
      pendingChangesCache.delete(k);
      return;
    }
    Object.assign(cached, {
      newRows: [],
      newRowMeta: [],
      dirtyRows: new Map<number, Map<number, CellValue>>(),
      deletedRows: new Set<number>(),
      quickEntryDraftRow: undefined,
      editingCell: null,
      editValue: "",
      hasPendingEditorDraft: false,
      transactionActive: false,
      manualSaveRequired: false,
      saving: false,
    });
  }

  function hasLivePendingGridChanges(): boolean {
    return dirtyRows.value.size > 0 || deletedRows.value.size > 0 || newRows.value.some((row, index) => !isUntouchedNewRow(row, index));
  }

  function clearCachedPendingChangesIfClean() {
    if (!hasLivePendingGridChanges() && !draftRowHasValue() && !hasLivePendingEditorDraft()) {
      clearCachedPendingChanges(true);
    }
  }

  function isSavingNewRow(item: Pick<RowItem, "isNew" | "data"> | undefined): boolean {
    return !!item?.isNew && savingNewRows.has(item.data);
  }

  function queuedAutoSaveKey(sourceIndex: number, col: number): string {
    return `${sourceIndex}:${col}`;
  }

  function rememberQueuedAutoSaveChange(sourceIndex: number, col: number, value: CellValue) {
    queuedAutoSaveChanges.set(queuedAutoSaveKey(sourceIndex, col), { sourceIndex, col, value });
  }

  function applyQueuedAutoSaveChanges(savedSnapshot?: PendingSaveSnapshot) {
    if (queuedAutoSaveChanges.size === 0) return false;
    let applied = false;
    for (const change of queuedAutoSaveChanges.values()) {
      if (deletedRows.value.has(change.sourceIndex) || !canEditExistingRows.value) continue;
      const oldVal = result.value.rows[change.sourceIndex]?.[change.col];
      const savedChanges = savedSnapshot?.dirtyRows.get(change.sourceIndex);
      const baseline = savedChanges?.has(change.col) ? savedChanges.get(change.col) : oldVal;
      if (change.value !== baseline) {
        if (!dirtyRows.value.has(change.sourceIndex)) dirtyRows.value.set(change.sourceIndex, new Map());
        dirtyRows.value.get(change.sourceIndex)!.set(change.col, change.value);
        applied = true;
      } else {
        const rowChanges = dirtyRows.value.get(change.sourceIndex);
        rowChanges?.delete(change.col);
        if (rowChanges?.size === 0) dirtyRows.value.delete(change.sourceIndex);
      }
    }
    queuedAutoSaveChanges.clear();
    dirtyRows.value = new Map(dirtyRows.value);
    return applied;
  }

  async function promoteQuickEntryDraftRow() {
    draftPromotionScheduled = false;
    ensureQuickEntryDraftRow();
    if (!draftRowHasValue()) {
      quickEntryDraftRow.value = emptyDraftRow();
      return;
    }
    if (!canAllocateNewRows(1)) return;
    rowStatusFilter.value = rowStatusFilterAfterAddingRow(rowStatusFilter.value);
    newRows.value = [...newRows.value, [...quickEntryDraftRow.value]];
    newRowMeta.value = [...newRowMeta.value, allocateNewRowMeta(null)];
    quickEntryDraftRow.value = emptyDraftRow();
    if (useTransaction.value && !transactionActive.value) {
      enterTransaction();
    }
    if (dataGridQuickEntryEnabled.value) {
      await saveChanges({ autoSave: true });
    }
  }

  function scheduleQuickEntryDraftPromotion() {
    if (draftPromotionScheduled) return;
    draftPromotionScheduled = true;
    void Promise.resolve().then(promoteQuickEntryDraftRow);
  }

  // --- Inline editing ---
  function startEdit(rowId: number, colIdx: number, selectOnFocus = true) {
    if (!editable.value) return;
    if (!canEditColumn(colIdx)) return;
    const item = getRowItem(rowId);
    if (!item || item.isDeleted) return;
    if (!item.isNew && !item.isDraft && !canEditExistingRows.value) return;
    if (isSavingNewRow(item)) return;
    isCancelling = false;
    suppressNextBlurCommit = false;
    editingCell.value = { rowId, col: colIdx };
    const val = item?.data[colIdx] ?? null;
    editValue.value =
      cellEditorText?.(val, colIdx) ??
      dataGridCellEditorText({
        value: val,
        databaseType: resolvedDatabaseType.value,
        columnInfo: tableColumnForGridColumn(colIdx),
      });
    focusEditInput(selectOnFocus);
  }

  function commitEdit(options: CommitEditOptions = {}): CommitEditResult {
    if (isCancelling || isCommitting) return { changed: false, rowKind: "none" };
    if (!editingCell.value) return { changed: false, rowKind: "none" };
    isCommitting = true;
    const { rowId, col } = editingCell.value;
    const item = getRowItem(rowId) ?? editingSourceRowItem(rowId);
    if (!item || item.isDeleted) {
      editingCell.value = null;
      isCommitting = false;
      return { changed: false, rowKind: "none" };
    }

    if (item.isDraft) {
      ensureQuickEntryDraftRow();
      const oldVal = quickEntryDraftRow.value[col] ?? null;
      const newVal = options.explicitValue !== undefined ? options.explicitValue : coerceCellValue(editValue.value, oldVal, col);
      const nextDraftRow = [...quickEntryDraftRow.value];
      nextDraftRow[col] = newVal;
      if (newVal !== oldVal) pushUndoSnapshot();
      quickEntryDraftRow.value = nextDraftRow;
      editingCell.value = null;
      isCommitting = false;
      if (!draftRowHasValue(nextDraftRow)) {
        quickEntryDraftRow.value = emptyDraftRow();
        clearCachedPendingChangesIfClean();
        return { changed: false, rowKind: "draft" };
      }
      if (options.promoteDraft === false) {
        return { changed: false, rowKind: "draft" };
      }
      if (!canAllocateNewRows(1)) return { changed: false, rowKind: "draft" };
      rowStatusFilter.value = rowStatusFilterAfterAddingRow(rowStatusFilter.value);
      newRows.value = [...newRows.value, nextDraftRow];
      newRowMeta.value = [...newRowMeta.value, allocateNewRowMeta(null)];
      quickEntryDraftRow.value = emptyDraftRow();
      touchPendingChanges();
      if (useTransaction.value && !transactionActive.value) {
        enterTransaction();
      }
      return { changed: true, rowKind: "draft" };
    }

    if (item.isNew && item.newIndex !== undefined) {
      const oldVal = newRows.value[item.newIndex]?.[col];
      const newVal = options.explicitValue !== undefined ? options.explicitValue : coerceCellValue(editValue.value, oldVal, col);
      const changed = newVal !== oldVal;
      if (changed) recordCellEdit(item);
      if (newRows.value[item.newIndex]) {
        newRows.value[item.newIndex][col] = newVal;
        if (changed) updateNewRowEditedColumns(item.newIndex, col, newVal);
      }
      editingCell.value = null;
      if (changed) touchPendingChanges();
      else clearCachedPendingChangesIfClean();
      isCommitting = false;
      return changed ? { changed: true, rowKind: "new" } : { changed: false, rowKind: "new" };
    }

    if (item.sourceIndex === undefined) {
      editingCell.value = null;
      isCommitting = false;
      return { changed: false, rowKind: "none" };
    }
    if (!canEditExistingRows.value) {
      editingCell.value = null;
      isCommitting = false;
      return { changed: false, rowKind: "existing" };
    }

    const oldVal = result.value.rows[item.sourceIndex]?.[col];
    const currentVal = item.data[col] ?? null;
    const newVal = options.explicitValue !== undefined ? options.explicitValue : coerceCommittedCellValue(editValue.value, currentVal, oldVal, col);
    const changed = newVal !== currentVal;
    if (!changed) {
      editingCell.value = null;
      isCommitting = false;
      clearCachedPendingChangesIfClean();
      return { changed: false, rowKind: "existing" };
    }
    stageExistingCell(item, item.sourceIndex, col, oldVal, newVal);
    editingCell.value = null;
    if (changed) touchPendingChanges();
    isCommitting = false;
    if (dataGridQuickEntryEnabled.value && isSaving.value && changed) {
      rememberQueuedAutoSaveChange(item.sourceIndex, col, newVal);
    }
    if (changed) onCellValueChanged?.(rowId, col);
    return changed ? { changed: true, rowKind: "existing" } : { changed: false, rowKind: "existing" };
  }

  async function commitEditAndMaybeAutoSave(options: CommitEditOptions = {}) {
    const result = commitEdit(options);
    if (dataGridQuickEntryEnabled.value && options.promoteDraft !== false && result.changed) {
      await saveChanges({ autoSave: true });
    }
  }

  async function commitEditFromBlur(options: CommitEditOptions = {}) {
    if (suppressNextBlurCommit) {
      suppressNextBlurCommit = false;
      return;
    }
    const restoreScroll = preserveScrollPosition();
    const pendingCommit = commitEditAndMaybeAutoSave(options);
    restoreScrollAcrossFrames(restoreScroll);
    await pendingCommit;
  }

  function applyCellValue(rowId: number, col: number, value: string | null, options: ApplyCellValueOptions = {}) {
    const item = getRowItem(rowId);
    applyCellValueToItem(item, rowId, col, value, options);
  }

  function applyCellValueToItem(item: RowItem | undefined, rowId: number, col: number, value: string | null, options: ApplyCellValueOptions = {}) {
    if (!canEditColumn(col)) return;
    if (!item || item.isDeleted) return;

    if (item.isDraft) {
      ensureQuickEntryDraftRow();
      const oldVal = quickEntryDraftRow.value[col] ?? null;
      const nextDraftRow = [...quickEntryDraftRow.value];
      nextDraftRow[col] = value === null ? null : coerceCellValue(value, oldVal, col, options);
      if (nextDraftRow[col] === oldVal) return;
      recordCellEdit(item);
      quickEntryDraftRow.value = draftRowHasValue(nextDraftRow) ? nextDraftRow : emptyDraftRow();
      markBatchMutated();
      if (!isBatching) {
        touchPendingChanges();
      }
      scheduleQuickEntryDraftPromotion();
      return;
    }

    if (item.isNew && item.newIndex !== undefined) {
      if (isSavingNewRow(item)) return;
      const row = newRows.value[item.newIndex];
      if (!row) return;
      const oldVal = row[col];
      const newVal = value === null ? null : coerceCellValue(value, oldVal, col, options);
      if (newVal === oldVal) return;
      recordCellEdit(item);
      row[col] = newVal;
      updateNewRowEditedColumns(item.newIndex, col, newVal);
      markBatchMutated();
      if (!isBatching) touchPendingChanges();
      return;
    }

    if (item.sourceIndex === undefined) return;
    if (!canEditExistingRows.value) return;

    const oldVal = result.value.rows[item.sourceIndex]?.[col];
    const rowChanges = dirtyRows.value.get(item.sourceIndex);
    const hasPendingCellChange = rowChanges?.has(col) ?? false;
    const currentVal = hasPendingCellChange ? rowChanges!.get(col) : oldVal;
    const newVal = value === null ? null : coerceCellValue(value, oldVal, col, options);
    if (newVal === currentVal) return;
    stageExistingCell(item, item.sourceIndex, col, oldVal, newVal);
    if (!isBatching) touchPendingChanges();
    onCellValueChanged?.(rowId, col);
  }

  function stageExistingCell(item: RowItem, index: number, col: number, oldValue: CellValue | undefined, value: CellValue) {
    const changes = dirtyRows.value.get(index);
    recordCellEdit(item, value === oldValue && changes?.size === 1);
    if (value !== oldValue) {
      if (changes) changes.set(col, value);
      else dirtyRows.value.set(index, new Map([[col, value]]));
      if (useTransaction.value && !transactionActive.value) enterTransaction();
    } else {
      changes?.delete(col);
      if (changes?.size === 0) dirtyRows.value.delete(index);
    }
    if (isBatching) markBatchMutated();
    else triggerRef(dirtyRows);
  }

  function stageCellReplacements(changes: readonly import("@/lib/dataGrid/dataGridReplace").DataGridCellReplacement[]): number {
    if (!editable.value || !canEditExistingRows.value || isSaving.value || isConditionalUpdateActive.value) return 0;
    let changed = 0;
    beginBatch();
    try {
      for (const change of changes) {
        const { rowId, col, previousValue, sourceValue = previousValue, value } = change;
        if (!Number.isInteger(rowId) || rowId < 0 || !Number.isInteger(col) || col < 0 || col >= result.value.columns.length || !canEditColumn(col) || deletedRows.value.has(rowId)) continue;
        const row = result.value.rows[rowId];
        if (!row) continue;
        const data = rowDataWithChanges(row, rowId);
        if (typeof data[col] !== "string" || data[col] !== sourceValue || value === previousValue) continue;
        const item: RowItem = { id: rowId, sourceIndex: rowId, data, isNew: false, isDeleted: false, isDirtyCol: [], status: "clean" };
        applyCellValueToItem(item, rowId, col, value, { preserveEmptyString: true });
        const currentValue = rowDataWithChanges(row, rowId)[col];
        if (currentValue !== previousValue) {
          changed++;
          // Set after the first undo snapshot, so undo restores the prior policy.
          manualSaveRequired.value = true;
        }
      }
      return changed;
    } finally {
      commitBatch();
      if (!hasPendingChanges.value) manualSaveRequired.value = false;
    }
  }

  // 返回实际回退的单元格数量。多格回滚合并进单次撤销快照，并同步更新待提交状态。
  function restoreCellValues(cells: readonly { rowId: number; col: number }[]): number {
    if (isSaving.value || isConditionalUpdateActive.value || cells.length === 0) return 0;

    type RestoreTarget = { kind: "draft"; rowId: number; col: number } | { kind: "new"; rowId: number; newIndex: number; col: number } | { kind: "existing"; rowId: number; sourceIndex: number; col: number };

    const seen = new Set<string>();
    const targets: RestoreTarget[] = [];
    for (const { rowId, col } of cells) {
      const key = `${rowId}:${col}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!canEditColumn(col)) continue;
      const item = getRowItem(rowId);
      if (!item || item.isDeleted) continue;

      if (item.isDraft) {
        ensureQuickEntryDraftRow();
        if (quickEntryDraftRow.value[col] === null || quickEntryDraftRow.value[col] === undefined) continue;
        targets.push({ kind: "draft", rowId, col });
        continue;
      }

      if (item.isNew && item.newIndex !== undefined) {
        if (isSavingNewRow(item)) continue;
        const row = newRows.value[item.newIndex];
        if (!row || row[col] === null) continue;
        targets.push({ kind: "new", rowId, newIndex: item.newIndex, col });
        continue;
      }

      if (item.sourceIndex === undefined || !canEditExistingRows.value) continue;
      const rowChanges = dirtyRows.value.get(item.sourceIndex);
      if (!rowChanges?.has(col)) continue;
      targets.push({ kind: "existing", rowId, sourceIndex: item.sourceIndex, col });
    }

    if (targets.length === 0) return 0;

    pushUndoSnapshot();

    let draftMutated = false;
    let newRowsMutated = false;
    let dirtyRowsMutated = false;
    let nextDraftRow: CellValue[] | undefined;
    const changedExistingCells: Array<{ rowId: number; col: number }> = [];

    for (const target of targets) {
      if (editingCell.value?.rowId === target.rowId && editingCell.value?.col === target.col) {
        editingCell.value = null;
      }
      if (target.kind === "draft") {
        nextDraftRow ??= [...quickEntryDraftRow.value];
        nextDraftRow[target.col] = null;
        draftMutated = true;
      } else if (target.kind === "new") {
        const row = newRows.value[target.newIndex];
        if (row) {
          row[target.col] = null;
          updateNewRowEditedColumns(target.newIndex, target.col, null);
          newRowsMutated = true;
        }
      } else {
        const rowChanges = dirtyRows.value.get(target.sourceIndex);
        rowChanges?.delete(target.col);
        if (rowChanges?.size === 0) dirtyRows.value.delete(target.sourceIndex);
        queuedAutoSaveChanges.delete(queuedAutoSaveKey(target.sourceIndex, target.col));
        dirtyRowsMutated = true;
        changedExistingCells.push({ rowId: target.rowId, col: target.col });
      }
    }

    if (draftMutated && nextDraftRow) {
      quickEntryDraftRow.value = draftRowHasValue(nextDraftRow) ? nextDraftRow : emptyDraftRow();
    }
    if (newRowsMutated) {
      newRows.value = [...newRows.value];
      newRowMeta.value = [...newRowMeta.value];
    }
    if (dirtyRowsMutated) {
      dirtyRows.value = new Map(dirtyRows.value);
    }

    touchPendingChanges();
    if (!hasPendingChanges.value) {
      manualSaveRequired.value = false;
      if (newRows.value.length === 0 && !draftRowHasValue()) {
        exitTransaction();
      }
    }
    for (const { rowId, col } of changedExistingCells) {
      onCellValueChanged?.(rowId, col);
    }
    return targets.length;
  }

  // 返回「是否真的回退了内容」。网格焦点下的 Esc（#11634）只有在确有改动被回退时才消费按键。
  function restoreCellValue(rowId: number, col: number): boolean {
    return restoreCellValues([{ rowId, col }]) > 0;
  }

  function restoreRowChanges(rowIds: readonly number[]): number {
    if (isSaving.value || isConditionalUpdateActive.value || rowIds.length === 0) return 0;
    const targets: Array<{ rowId: number; col: number }> = [];
    for (const rowId of rowIds) {
      const item = getRowItem(rowId);
      if (!item || item.isNew || item.isDraft || item.isDeleted || item.sourceIndex === undefined) continue;
      const rowChanges = dirtyRows.value.get(item.sourceIndex);
      if (!rowChanges?.size) continue;
      for (const col of rowChanges.keys()) {
        targets.push({ rowId: item.id, col });
      }
    }
    return restoreCellValues(targets);
  }

  // #11634：Esc 取消「刚新增且从未写入」的待插入行。这类行不进 INSERT 批次
  // （snapshotPendingSaveChanges 会跳过 untouched 行），因此撤掉它等于整体取消这次新增。
  // 「填写过再清空」的行在首次提交时就被 updateNewRowEditedColumns 摘掉了 untouched 标记，
  // 不在取消之列——它们必须保留在保存预览里（useDataGridEditor.spec.ts 锁定了该语义）。
  function cancelUntouchedPendingRow(rowId: number): boolean {
    const item = getRowItem(rowId);
    if (!item?.isNew || item.newIndex === undefined) return false;
    if (isSavingNewRow(item) || !isUntouchedNewRow(item.data, item.newIndex)) return false;
    // 走既有的未触碰行删除路径：免二次确认，且写入撤销栈
    requestDeleteRows([rowId]);
    return true;
  }

  function cancelEdit() {
    const restoreScroll = preserveScrollPosition();
    isCancelling = true;
    focusScrollerWithoutScrolling();
    editingCell.value = null;
    clearCachedPendingChangesIfClean();
    restoreScrollAcrossFrames(restoreScroll);
  }

  function onEditKeydown(e: KeyboardEvent, compositionActive = false) {
    // Enter/Escape can also be the key that commits an IME candidate. Never
    // treat that key as the grid shortcut; otherwise a Chinese/Japanese input
    // commits the cell before the composition is inserted (#12470).
    if (isAiPromptImeCompositionEvent(e, compositionActive)) return;
    const isExpandedTextarea = typeof HTMLTextAreaElement !== "undefined" && e.target instanceof HTMLTextAreaElement && e.target.dataset.expandedCellEditor === "true";
    if (e.key === "Enter" && (!isExpandedTextarea || e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void commitEditAndMaybeAutoSave().finally(() => nextTick(focusScrollerWithoutScrolling));
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      // 只取消本次输入，绝不在这里顺手删掉刚新增的空行：新增行在网格里是「批量粘贴的目标」
      // （batchAppendPaste 要求选中的是空白新增行），把「离开编辑器」和「取消新增」合并
      // 会让习惯了 Esc 收尾的用户莫名丢掉那行。取消新增由网格焦点下的第二次 Esc 承担（#11634）。
      cancelEdit();
    }
  }

  function addRow() {
    if (isConditionalUpdateActive.value) return;
    if (!canAllocateNewRows(1)) return;
    pushUndoSnapshot();
    rowStatusFilter.value = rowStatusFilterAfterAddingRow(rowStatusFilter.value);
    newRows.value.push(result.value.columns.map(() => null));
    newRowMeta.value.push({ ...allocateNewRowMeta(null), untouched: true });
    newRows.value = [...newRows.value];
    newRowMeta.value = [...newRowMeta.value];
    touchPendingChanges();
    if (useTransaction.value && !transactionActive.value) {
      enterTransaction();
    }
    const rowId = -newRows.value.length;
    nextTick(() => {
      const el = getScrollerElement();
      if (el) el.scrollTop = el.scrollHeight;
      startEdit(rowId, initialEditColumn?.value ?? 0);
    });
  }

  // Batch-append N blank draft rows as a single undoable change. Each row is an
  // independent clone so later edits to one row never alias another. Editing
  // starts on the first inserted row, mirroring addRow.
  //
  // `placement` is a display-only hint: when set, the grid renders the new rows
  // anchored to another row instead of at the end, and the caller is expected
  // to scroll to the inserted rows (the composable cannot resolve display
  // positions). Returns the first inserted row's id, or undefined when the
  // count was rejected.
  function addRows(count: number, placement: GridNewRowPlacement | null = null): number | undefined {
    return finishDataGridRowPreparation(prepareAddedRows(count, placement));
  }

  function addRowsInBatches(count: number, placement: GridNewRowPlacement | null = null, preparation: DataGridRowPreparationOptions = {}): Promise<number | undefined> {
    const isCurrent = rowPreparationIsCurrent();
    return runDataGridRowPreparation(prepareAddedRows(count, placement), { ...preparation, isCurrent: () => isCurrent() && preparation.isCurrent?.() !== false }, undefined);
  }

  function* prepareAddedRows(count: number, placement: GridNewRowPlacement | null): Generator<DataGridRowPreparationProgress, number | undefined> {
    if (isConditionalUpdateActive.value) return undefined;
    if (!Number.isSafeInteger(count) || count <= 0) return undefined;
    if (!canAllocateNewRows(count)) return undefined;
    const firstNewIndex = newRows.value.length;
    const isCurrent = rowPreparationIsCurrent();
    const batchSize = dataGridPreparationBatchSize(result.value.columns.length);
    const preparedRows: CellValue[][] = [];
    const preparedMeta: GridNewRowMeta[] = [];
    const blankRow = result.value.columns.map(() => null);
    if (count > batchSize) yield { completed: 0, total: count };
    for (let i = 0; i < count; i++) {
      preparedRows.push([...blankRow]);
      preparedMeta.push({ ...allocateNewRowMeta(placement), untouched: true });
      if (count > batchSize && ((i + 1) % batchSize === 0 || i + 1 === count)) yield { completed: i + 1, total: count };
    }
    if (!isCurrent()) return undefined;
    const snapshot = yield* preparePendingChangesSnapshot();
    if (!isCurrent()) return undefined;
    pushUndoSnapshot(snapshot);
    rowStatusFilter.value = rowStatusFilterAfterAddingRow(rowStatusFilter.value);
    newRows.value = [...newRows.value, ...preparedRows];
    newRowMeta.value = [...newRowMeta.value, ...preparedMeta];
    touchPendingChanges();
    if (useTransaction.value && !transactionActive.value) {
      enterTransaction();
    }
    const newRowId = -(firstNewIndex + 1);
    nextTick(() => {
      const el = getScrollerElement();
      if (placement === null && el) el.scrollTop = el.scrollHeight;
      startEdit(newRowId, initialEditColumn?.value ?? 0);
    });
    return newRowId;
  }

  function isBlankNewRow(row: readonly CellValue[]): boolean {
    return row.every((value) => value === null || (typeof value === "string" && value.trim() === ""));
  }

  function appendPastedRowsAsNewRows(pastedRows: readonly (readonly (string | null)[])[], columnIndexes: readonly number[], columnNames?: readonly string[] | null, options: DataGridPasteAppendOptions = {}): DataGridAppendPastedRowsResult {
    return finishDataGridRowPreparation(preparePastedRows(null, pastedRows, columnIndexes, columnNames, options));
  }

  function appendPastedRowsToNewRow(targetRowId: number, pastedRows: readonly (readonly (string | null)[])[], columnIndexes: readonly number[], columnNames?: readonly string[] | null): DataGridAppendPastedRowsResult {
    return finishDataGridRowPreparation(preparePastedRows(targetRowId, pastedRows, columnIndexes, columnNames));
  }

  function appendPastedRowsAsNewRowsInBatches(
    pastedRows: readonly (readonly (string | null)[])[],
    columnIndexes: readonly number[],
    columnNames?: readonly string[] | null,
    preparation: DataGridRowPreparationOptions = {},
    options: DataGridPasteAppendOptions = {},
  ): Promise<DataGridAppendPastedRowsResult> {
    return appendPastedRowsInBatches(null, pastedRows, columnIndexes, columnNames, preparation, options);
  }

  function appendPastedRowsToNewRowInBatches(targetRowId: number, pastedRows: readonly (readonly (string | null)[])[], columnIndexes: readonly number[], columnNames?: readonly string[] | null, preparation: DataGridRowPreparationOptions = {}): Promise<DataGridAppendPastedRowsResult> {
    return appendPastedRowsInBatches(targetRowId, pastedRows, columnIndexes, columnNames, preparation);
  }

  function appendPastedRowsInBatches(
    targetRowId: number | null,
    pastedRows: readonly (readonly (string | null)[])[],
    columnIndexes: readonly number[],
    columnNames: readonly string[] | null | undefined,
    preparation: DataGridRowPreparationOptions,
    options: DataGridPasteAppendOptions = {},
  ): Promise<DataGridAppendPastedRowsResult> {
    const isCurrent = rowPreparationIsCurrent();
    return runDataGridRowPreparation(preparePastedRows(targetRowId, pastedRows, columnIndexes, columnNames, options), { ...preparation, isCurrent: () => isCurrent() && preparation.isCurrent?.() !== false }, { ok: false, reason: "cancelled" });
  }

  // A null target appends populated rows directly, without a preparatory blank
  // row or a second undo entry. Cell/row paste still validates its blank target.
  function* preparePastedRows(
    targetRowId: number | null,
    pastedRows: readonly (readonly (string | null)[])[],
    columnIndexes: readonly number[],
    columnNames?: readonly string[] | null,
    options: DataGridPasteAppendOptions = {},
  ): Generator<DataGridRowPreparationProgress, DataGridAppendPastedRowsResult> {
    if (!editable.value) return { ok: false, reason: "not-editable" };
    const batchSize = dataGridPreparationBatchSize(result.value.columns.length);
    if (pastedRows.length > dataGridPendingRowLimit(result.value.columns.length)) {
      canAllocateNewRows(pastedRows.length);
      return { ok: false, reason: "capacity-exceeded" };
    }
    if (pastedRows.length > batchSize || newRows.value.length > batchSize) yield { completed: 0, total: pastedRows.length };
    if (pastedRows.every((row) => row.every((value) => value === ""))) {
      return { ok: false, reason: "empty-paste" };
    }

    const target = targetRowId === null ? undefined : getRowItem(targetRowId);
    if (targetRowId !== null && ((!target?.isNew && !target?.isDraft) || target.isDeleted || isSavingNewRow(target))) {
      return { ok: false, reason: "invalid-target" };
    }

    const targetIsDraft = target?.isDraft === true;
    if (targetIsDraft) ensureQuickEntryDraftRow();
    const targetNewIndex = target?.newIndex;
    const targetRow = targetIsDraft ? quickEntryDraftRow.value : targetNewIndex === undefined ? undefined : newRows.value[targetNewIndex];
    if (targetRowId !== null && (!targetRow || !isBlankNewRow(targetRow))) return { ok: false, reason: "target-not-empty" };

    const pastedColumnCount = pastedRows.reduce((max, row) => Math.max(max, row.length), 0);
    if (pastedColumnCount <= 0) return { ok: false, reason: "empty-paste" };

    // With explicit column names (SQL INSERT), align pasted values by column
    // name instead of visible position. Unknown names are ignored together
    // with their values; if none of the pasted names matches this result's
    // columns, reject the paste.
    const valueTargets: Array<{ columnIndex: number; valueIndex: number }> = [];
    if (columnNames?.length) {
      const gridColumnNames = columnIndexes.map((columnIndex) => sourceColumns.value?.[columnIndex] ?? result.value.columns[columnIndex]);
      columnNames.forEach((name, valueIndex) => {
        const matchIndex = findColumnIndexByName(gridColumnNames, name);
        const columnIndex = matchIndex === undefined ? undefined : columnIndexes[matchIndex];
        if (columnIndex !== undefined) valueTargets.push({ columnIndex, valueIndex });
      });
      if (valueTargets.length === 0) return { ok: false, reason: "no-matching-columns" };
    } else {
      columnIndexes.slice(0, pastedColumnCount).forEach((columnIndex, valueIndex) => valueTargets.push({ columnIndex, valueIndex }));
    }
    if (valueTargets.length === 0) return { ok: false, reason: "no-matching-columns" };
    if (valueTargets.some(({ columnIndex }) => !canEditColumn(columnIndex) && !isComputedOrGeneratedColumnInfo(tableColumnForGridColumn(columnIndex))) || valueTargets.every(({ columnIndex }) => !canEditColumn(columnIndex))) {
      return { ok: false, reason: "readonly-column" };
    }

    const isCurrent = rowPreparationIsCurrent();
    const sourceRows = toRaw(newRows.value);
    const sourceMeta = toRaw(newRowMeta.value);
    const targetPlacement = targetNewIndex === undefined ? null : (sourceMeta[targetNewIndex]?.placement ?? null);
    let reusableNewRowCount = 0;
    if (targetNewIndex !== undefined) {
      for (let rowIndex = targetNewIndex!; rowIndex < sourceRows.length && reusableNewRowCount < pastedRows.length; rowIndex++) {
        if (!isBlankNewRow(sourceRows[rowIndex]!)) break;
        const placement = sourceMeta[rowIndex]?.placement ?? null;
        if (placement?.anchorId !== targetPlacement?.anchorId || placement?.position !== targetPlacement?.position) break;
        reusableNewRowCount++;
        if (reusableNewRowCount % batchSize === 0) yield { completed: 0, total: pastedRows.length };
      }
    }
    if (!canAllocateNewRows(pastedRows.length - reusableNewRowCount)) return { ok: false, reason: "capacity-exceeded" };
    let nextRows: CellValue[][];
    let nextMeta: GridNewRowMeta[];
    const shouldClearColumn = clonedColumnClearPredicate();
    const mappedRows: CellValue[][] = [];
    const mappedMeta: GridNewRowMeta[] = [];
    for (let rowIndex = 0; rowIndex < pastedRows.length; rowIndex++) {
      const pastedRow = pastedRows[rowIndex]!;
      const nextRow = rowIndex < reusableNewRowCount ? [...toRaw(sourceRows[targetNewIndex! + rowIndex]!)] : emptyDraftRow();
      for (const { columnIndex, valueIndex } of valueTargets) {
        if (valueIndex >= pastedRow.length) continue;
        // Pasting a copied row into a new row must not reuse its generated key.
        if (shouldClearColumn(columnIndex)) {
          nextRow[columnIndex] = null;
          continue;
        }
        const value = pastedRow[valueIndex];
        // A pasted cell is literal text, never a "clear this cell" gesture, so an
        // empty field has to stay an empty string instead of collapsing to NULL
        // (issue #12727). Without this the coercion below reads the blank draft
        // row's `null` as the previous value and rewrites '' as NULL on save.
        nextRow[columnIndex] = value === null ? null : coerceCellValue(value, nextRow[columnIndex], columnIndex, { preserveEmptyString: true });
      }
      mappedRows.push(nextRow);
      mappedMeta.push(rowIndex < reusableNewRowCount && sourceMeta[targetNewIndex! + rowIndex] ? cloneNewRowMeta([sourceMeta[targetNewIndex! + rowIndex]!])[0]! : allocateNewRowMeta(targetPlacement));
      delete mappedMeta[mappedMeta.length - 1]!.untouched;
      if (pastedRows.length > batchSize && ((rowIndex + 1) % batchSize === 0 || rowIndex + 1 === pastedRows.length)) yield { completed: rowIndex + 1, total: pastedRows.length };
    }

    if (!isCurrent()) return { ok: false, reason: "cancelled" };
    const snapshot = options.skipUndoSnapshot ? undefined : yield* preparePendingChangesSnapshot();
    if (!isCurrent()) return { ok: false, reason: "cancelled" };
    if (snapshot) pushUndoSnapshot(snapshot);
    if (targetIsDraft || targetRowId === null) {
      nextRows = sourceRows.concat(mappedRows);
      nextMeta = sourceMeta.concat(mappedMeta);
      if (targetIsDraft) quickEntryDraftRow.value = emptyDraftRow();
    } else {
      // Keep the expanded batch at its insertion anchor, without consuming
      // blank rows that were inserted elsewhere in the grid.
      nextMeta = [...sourceMeta.slice(0, targetNewIndex), ...mappedMeta, ...sourceMeta.slice(targetNewIndex! + reusableNewRowCount)];
      nextRows = [...sourceRows.slice(0, targetNewIndex), ...mappedRows, ...sourceRows.slice(targetNewIndex! + reusableNewRowCount)];
    }
    newRows.value = nextRows;
    newRowMeta.value = nextMeta;
    rowStatusFilter.value = rowStatusFilterAfterAddingRow(rowStatusFilter.value);
    touchPendingChanges();
    if (useTransaction.value && !transactionActive.value) {
      enterTransaction();
    }
    return { ok: true, rowCount: mappedRows.length };
  }

  function clonedRowData(item: RowItem, resolvedValues?: ReadonlyMap<number, CellValue>): CellValue[] {
    const shouldClearColumn = clonedColumnClearPredicate();
    return item.data.map((val, i) => {
      if (shouldClearColumn(i)) return null;
      return resolvedValues?.has(i) ? (resolvedValues.get(i) ?? null) : val;
    });
  }

  // Columns generated by the database (auto increment / identity / sequence
  // defaults) must not be carried over when a row's values are copied into a
  // new row, otherwise saving fails on a duplicate key. Both the clone-row and
  // the clipboard-paste paths resolve the columns through this predicate.
  function clonedColumnClearPredicate(): (columnIndex: number) => boolean {
    const columns = tableMeta.value?.columns;
    return (columnIndex: number) => {
      const columnName = sourceColumns.value?.[columnIndex] ?? result.value.columns[columnIndex];
      if (columnName === undefined) return false;
      const columnInfo = findColumnMetadata(columns, columnName);
      const resultType = result.value.column_types?.[columnIndex]?.trim();
      if (isOpaqueAggregateStateColumnType(resultType || columnInfo?.data_type)) return true;
      return shouldClearClonedColumn(columnName, columnInfo);
    };
  }

  function shouldClearClonedColumn(columnName: string, columnInfo: ColumnInfo | undefined): boolean {
    if (usesSyntheticRowIdKey(resolvedDatabaseType.value, [columnName])) return true;
    if (resolvedDatabaseType.value === "neo4j" && columnName === DBX_NEO4J_ELEMENT_ID_COLUMN) return true;
    if (isComputedOrGeneratedColumnInfo(columnInfo)) return true;
    const extra = columnInfo?.extra ?? "";
    const columnDefault = columnInfo?.column_default ?? "";
    return /\b(auto_increment|autoincrement|identity|generated)\b/i.test(extra) || /\bnextval\s*\(/i.test(columnDefault);
  }

  function cloneRow(rowId: number, resolvedValues?: ReadonlyMap<number, CellValue>) {
    const item = getRowItem(rowId);
    if (!item) return;
    if (!canAllocateNewRows(1)) return;
    const clonedData = clonedRowData(item, resolvedValues);
    pushUndoSnapshot();
    rowStatusFilter.value = rowStatusFilterAfterAddingRow(rowStatusFilter.value);
    newRows.value.push(clonedData);
    const clonedMeta = clonedRowMeta(item, clonedData);
    newRowMeta.value.push(clonedMeta);
    newRows.value = [...newRows.value];
    newRowMeta.value = [...newRowMeta.value];
    touchPendingChanges();
    if (useTransaction.value && !transactionActive.value) {
      enterTransaction();
    }
    const newRowId = -newRows.value.length;
    nextTick(() => {
      const el = getScrollerElement();
      if (clonedMeta.placement === null && el) el.scrollTop = el.scrollHeight;
      startEdit(newRowId, initialEditColumn?.value ?? 0);
    });
  }

  function cloneRows(rowIds: number[], resolvedValues?: ReadonlyMap<number, ReadonlyMap<number, CellValue>>) {
    if (isConditionalUpdateActive.value) return;
    const rowsToClone = rowIds.map((rowId) => getRowItem(rowId)).filter(Boolean) as RowItem[];
    if (rowsToClone.length === 0) return;
    if (!canAllocateNewRows(rowsToClone.length)) return;
    pushUndoSnapshot();
    rowStatusFilter.value = rowStatusFilterAfterAddingRow(rowStatusFilter.value);
    for (const item of rowsToClone) {
      const clonedData = clonedRowData(item, resolvedValues?.get(item.id));
      newRows.value.push(clonedData);
      newRowMeta.value.push(clonedRowMeta(item, clonedData));
    }
    newRows.value = [...newRows.value];
    newRowMeta.value = [...newRowMeta.value];
    touchPendingChanges();
    if (useTransaction.value && !transactionActive.value) {
      enterTransaction();
    }
  }

  function applyDeleteRows(rowIds: number[]) {
    if (isConditionalUpdateActive.value) return;
    const items = rowIds.map((rowId) => getRowItem(rowId)).filter((item): item is RowItem => !!item);
    if (items.length === 0) return;

    const newIndexes = new Set<number>();
    const sourceIndexes = new Set<number>();
    const deletedRowIds = new Set<number>();

    for (const item of items) {
      if (item.isNew && item.newIndex !== undefined) {
        if (isSavingNewRow(item)) continue;
        newIndexes.add(item.newIndex);
        deletedRowIds.add(item.id);
      } else if (item.sourceIndex !== undefined && canEditExistingRows.value) {
        sourceIndexes.add(item.sourceIndex);
        deletedRowIds.add(item.id);
      }
    }

    if (newIndexes.size === 0 && sourceIndexes.size === 0) return;

    // Batch row deletion into one reactive update so multi-row deletes do not
    // rebuild the entire grid and undo history once per selected row.
    pushUndoSnapshot();
    if (newIndexes.size > 0) {
      [...newIndexes]
        .sort((a, b) => b - a)
        .forEach((newIndex) => {
          newRows.value.splice(newIndex, 1);
          newRowMeta.value.splice(newIndex, 1);
        });
      newRows.value = [...newRows.value];
      newRowMeta.value = [...newRowMeta.value];
    }
    if (sourceIndexes.size > 0) {
      for (const sourceIndex of sourceIndexes) {
        dirtyRows.value.delete(sourceIndex);
        deletedRows.value.add(sourceIndex);
      }
      dirtyRows.value = new Map(dirtyRows.value);
      deletedRows.value = new Set(deletedRows.value);
    }
    touchPendingChanges();
    if (editingCell.value && deletedRowIds.has(editingCell.value.rowId)) editingCell.value = null;
    if (useTransaction.value && !transactionActive.value) {
      enterTransaction();
    }
  }

  function applyDeleteRow(rowId: number) {
    applyDeleteRows([rowId]);
  }

  const showDeleteRowConfirm = ref(false);
  const pendingDeleteRowIds = ref<number[]>([]);

  function requestDeleteRow(rowId: number) {
    requestDeleteRows([rowId]);
  }

  function requestDeleteRows(rowIds: number[]) {
    const onlyUntouchedRows = rowIds.every((rowId) => {
      const item = getRowItem(rowId);
      return item?.isNew && item.newIndex !== undefined && isUntouchedNewRow(item.data, item.newIndex);
    });
    if (!confirmDangerousRowDeletion.value || onlyUntouchedRows) {
      applyDeleteRows(rowIds);
      return;
    }
    pendingDeleteRowIds.value = rowIds;
    showDeleteRowConfirm.value = true;
  }

  function confirmDeleteRow() {
    const rowIds = pendingDeleteRowIds.value;
    pendingDeleteRowIds.value = [];
    showDeleteRowConfirm.value = false;
    if (rowIds.length === 0) return;
    applyDeleteRows(rowIds);
  }

  watch(
    showDeleteRowConfirm,
    (isOpen) => {
      if (!isOpen) pendingDeleteRowIds.value = [];
    },
    { flush: "sync" },
  );

  function restoreRow(rowId: number) {
    if (isConditionalUpdateActive.value) return;
    const item = getRowItem(rowId);
    if (item?.sourceIndex !== undefined && deletedRows.value.has(item.sourceIndex)) {
      pushUndoSnapshot();
      deletedRows.value.delete(item.sourceIndex);
      deletedRows.value = new Set(deletedRows.value);
      touchPendingChanges();
    }
  }

  function restoreRows(rowIds: number[]) {
    if (isConditionalUpdateActive.value) return;
    const sourceIndexes = rowIds.map((rowId) => getRowItem(rowId)?.sourceIndex).filter((sourceIndex): sourceIndex is number => sourceIndex !== undefined && deletedRows.value.has(sourceIndex));
    if (sourceIndexes.length === 0) return;
    pushUndoSnapshot();
    for (const sourceIndex of sourceIndexes) {
      deletedRows.value.delete(sourceIndex);
    }
    deletedRows.value = new Set(deletedRows.value);
    touchPendingChanges();
  }

  function deleteSelectedRow(contextCell: Ref<{ rowId: number; rowIndex: number; col: number } | null>) {
    if (!contextCell.value) return;
    requestDeleteRow(contextCell.value.rowId);
  }

  // --- Save/Discard ---
  function isUntouchedNewRow(row: readonly CellValue[], newIndex: number): boolean {
    return isUntouchedGridNewRow(row, newRowMeta.value[newIndex]);
  }

  function snapshotPendingSaveChanges(): PendingSaveSnapshot {
    const currentNewRows = [...newRows.value];
    const includedIndexes = currentNewRows.flatMap((row, index) => (isUntouchedNewRow(row, index) ? [] : [index]));
    return {
      dirtyRows: new Map([...dirtyRows.value.entries()].map(([rowIndex, changes]) => [rowIndex, new Map(changes)])),
      newRows: includedIndexes.map((index) => [...currentNewRows[index]!]),
      // Also consume unused blanks after success, and lock them while saving
      // so an edit cannot be lost when this snapshot is cleared.
      newRowRefs: currentNewRows,
      newRowMeta: includedIndexes.flatMap((index) => (newRowMeta.value[index] ? cloneNewRowMeta([newRowMeta.value[index]!]) : [])),
      deletedRows: new Set(deletedRows.value),
    };
  }

  function hasPendingSaveChanges(snapshot: PendingSaveSnapshot) {
    return snapshot.newRows.length > 0 || snapshot.dirtyRows.size > 0 || snapshot.deletedRows.size > 0;
  }

  function applyDirtyRowsToResult(snapshot: PendingSaveSnapshot) {
    const blobCells = new Set(result.value.raw_blob_cells?.map((cell) => `${cell.row_index}:${cell.column_index}`));
    for (const [sourceIndex, changes] of snapshot.dirtyRows) {
      const row = result.value.rows[sourceIndex];
      if (row) {
        for (const [colIdx, value] of changes) {
          // A revert removes a cell from the pending map. Once the write
          // succeeds the old baseline becomes a new, unsaved edit.
          const live = dirtyRows.value.get(sourceIndex);
          const previous = row[colIdx] ?? null;
          if (!live?.has(colIdx) && !deletedRows.value.has(sourceIndex) && previous !== value) {
            if (live) live.set(colIdx, previous);
            else dirtyRows.value.set(sourceIndex, new Map([[colIdx, previous]]));
          }
          if (!blobCells.has(`${sourceIndex}:${colIdx}`)) row[colIdx] = value;
        }
      }
    }
  }

  function clearSavedPendingChanges(snapshot: PendingSaveSnapshot) {
    for (const [sourceIndex, changes] of snapshot.dirtyRows) {
      const liveChanges = dirtyRows.value.get(sourceIndex);
      if (!liveChanges) continue;
      for (const [colIdx, savedValue] of changes) {
        if (liveChanges.get(colIdx) === savedValue) {
          liveChanges.delete(colIdx);
        }
      }
      if (liveChanges.size === 0) {
        dirtyRows.value.delete(sourceIndex);
      }
    }
    dirtyRows.value = new Map(dirtyRows.value);

    if (snapshot.newRowRefs.length > 0) {
      const savedNewRows = new Set(snapshot.newRowRefs);
      const keptRows: CellValue[][] = [];
      const keptMeta: GridNewRowMeta[] = [];
      newRows.value.forEach((row, rowIndex) => {
        if (savedNewRows.has(row)) return;
        keptRows.push(row);
        keptMeta.push(newRowMeta.value[rowIndex] ?? allocateNewRowMeta(null));
      });
      newRows.value = keptRows;
      newRowMeta.value = keptMeta;
    }

    for (const sourceIndex of snapshot.deletedRows) {
      deletedRows.value.delete(sourceIndex);
    }
    deletedRows.value = new Set(deletedRows.value);
    touchPendingChanges();
  }

  async function finishSaveChanges(savedSnapshot?: PendingSaveSnapshot) {
    setLocalSaveBusy(false);
    if (!hasPendingChanges.value) manualSaveRequired.value = false;
    if (pendingAutoSaveRequested && dataGridQuickEntryEnabled.value) {
      applyQueuedAutoSaveChanges(savedSnapshot);
    } else {
      queuedAutoSaveChanges.clear();
    }
    if (!hasPendingChanges.value) {
      pendingAutoSaveRequested = false;
      return;
    }
    if (pendingAutoSaveRequested && dataGridQuickEntryEnabled.value) {
      pendingAutoSaveRequested = false;
      await saveChanges({ autoSave: true });
    }
  }

  async function finishInterruptedSaveChanges(snapshot: PendingSaveSnapshot, record?: PendingSaveRecord) {
    snapshot.newRowRefs.forEach((row) => savingNewRows.delete(row));
    // Settle the registry record before finishing: the queued auto-save below
    // must not see this instance as still busy (#13226 quick-entry regression).
    onPendingSaveSettled(snapshot, false, record);
    // The changes stay pending for a retry, and the grid that shows them stops
    // waiting for this save (#13226).
    await finishSaveChanges();
  }

  function saveStatementOptions(snapshot = snapshotPendingSaveChanges()) {
    if (!tableMeta.value) return null;
    const meta = tableMeta.value;
    const databaseInfo = connectionStore.getConfig(connectionId.value ?? "")?.database_info;
    // Older Spark agents expose the partition rule only through DESCRIBE's comment.
    const saveMeta =
      resolvedDatabaseType.value === "spark"
        ? {
            ...meta,
            columns: meta.columns.map((column) =>
              !column.extra && (column.comment?.startsWith("dbx:time-partition:") || column.comment?.startsWith("dbx:manual-partition:") || column.comment?.startsWith("dbx:range-partition:") || column.comment?.startsWith("dbx:group-partition:")) ? { ...column, extra: column.comment } : column,
            ),
          }
        : meta;
    const rows: GridCellValue[][] = result.value.rows;
    let saveRows = rows;
    const blobCells = result.value.raw_blob_cells;
    if (blobCells && (snapshot.dirtyRows.size || snapshot.deletedRows.size)) {
      saveRows = [...rows];
      // SQLite TEXT and BLOB can share the same 0x… preview in a BLOB column.
      // Tag originals only. New input keeps the grid's existing binary editor semantics.
      for (const index of new Set([...snapshot.dirtyRows.keys(), ...snapshot.deletedRows])) {
        const row = rows[index];
        if (row) saveRows[index] = row.map((value) => (typeof value === "string" ? { $dbxSqliteText: value } : value));
      }
      for (const { row_index, column_index, hex } of blobCells) {
        const row = saveRows[row_index];
        if (!row || row === rows[row_index] || column_index < 0 || column_index >= row.length) continue;
        row[column_index] = { $dbxSqliteBlob: hex };
      }
    }
    return {
      databaseType: resolvedDatabaseType.value,
      serverVersion: databaseInfo?.productVersion,
      compatibilityMode: resolvedDatabaseType.value === "kingbase" ? databaseInfo?.compatibilityMode : undefined,
      identifierQuote: connectionStore.connectionIdentifierQuote?.(connectionId.value),
      tableMeta: saveMeta,
      columns: result.value.columns,
      sourceColumns: sourceColumns.value,
      rows: saveRows,
      dirtyRows: [...snapshot.dirtyRows.entries()].map(([rowIndex, changes]) => [rowIndex, [...changes.entries()]] as [number, Array<[number, CellValue]>]),
      deletedRows: [...snapshot.deletedRows],
      newRows: snapshot.newRows,
      includeDatabaseName: includeDatabaseNameInSaveSql.value,
      quoteIdentifiers: quoteIdentifiersInSaveSql.value,
    };
  }

  async function prepareSaveStatements(stmtOptions: NonNullable<ReturnType<typeof saveStatementOptions>>): ReturnType<typeof api.prepareDataGridSave> {
    const { databaseType, dirtyRows, deletedRows } = stmtOptions;
    const sqliteDialect = databaseType === "sqlite" || databaseType === "rqlite" || databaseType === "turso" || databaseType === "cloudflare-d1";
    if (sqliteDialect && !result.value.raw_blob_cells && (dirtyRows.length || deletedRows.length)) {
      return { statements: [], rollbackStatements: [], validationError: "Cannot verify SQLite row identity. Reload a smaller result before saving. If you use an older SQLite worker, update it first." };
    }
    const targets = joinedWriteTargets.value;
    if (!targets?.length) return api.prepareDataGridSave(stmtOptions, saveDriverProfile());
    const groups = joinedSaveOptions(targets, {
      ...stmtOptions,
      dirtyRows: new Map(stmtOptions.dirtyRows.map(([index, changes]) => [index, new Map(changes)])),
      deletedRows: new Set(stmtOptions.deletedRows),
    });
    const prepared: Awaited<ReturnType<typeof api.prepareDataGridSave>> = {
      statements: [],
      rollbackStatements: [],
      keylessGuards: [],
      rollbackGuards: [],
      rollbackExpectedAffectedRows: 0,
    };
    let rollbackUnavailable = false;
    let expectedRowsKnown = true;
    for (const group of groups) {
      const part = await api.prepareDataGridSave(group, saveDriverProfile());
      if (part.validationError) return part;
      if (part.boundStatements?.length || prepared.boundStatements) {
        prepared.boundStatements ??= prepared.statements.map((sql) => ({ previewSql: sql, sql, blobParameters: [] }));
        prepared.boundStatements.push(...(part.boundStatements ?? part.statements.map((sql) => ({ previewSql: sql, sql, blobParameters: [] }))));
      }
      prepared.statements.push(...part.statements);
      // A joined save must not advertise a rollback that only restores some tables.
      if (part.rollbackUnavailableReason || (part.statements.length && !part.rollbackStatements.length)) {
        rollbackUnavailable = true;
        prepared.rollbackUnavailableReason ??= part.rollbackUnavailableReason;
      }
      if (part.rollbackBoundStatements?.length || prepared.rollbackBoundStatements) {
        prepared.rollbackBoundStatements ??= prepared.rollbackStatements.map((sql) => ({ previewSql: sql, sql, blobParameters: [] }));
        prepared.rollbackBoundStatements.unshift(...(part.rollbackBoundStatements ?? part.rollbackStatements.map((sql) => ({ previewSql: sql, sql, blobParameters: [] }))));
      }
      prepared.rollbackStatements.unshift(...part.rollbackStatements);
      prepared.rollbackGuards!.unshift(...(part.rollbackGuards ?? []));
      if (part.rollbackExpectedAffectedRows === undefined) {
        expectedRowsKnown = false;
      } else {
        prepared.rollbackExpectedAffectedRows = (prepared.rollbackExpectedAffectedRows ?? 0) + part.rollbackExpectedAffectedRows;
      }
      prepared.keylessGuards!.push(...(part.keylessGuards ?? []));
      if (prepared.executionSchema && part.executionSchema && prepared.executionSchema !== part.executionSchema) throw new Error("Joined source tables require incompatible execution schemas.");
      prepared.executionSchema ??= part.executionSchema;
    }
    if (rollbackUnavailable) {
      prepared.rollbackStatements = [];
      prepared.rollbackGuards = [];
      prepared.rollbackBoundStatements = undefined;
      prepared.rollbackExpectedAffectedRows = undefined;
    } else if (!expectedRowsKnown || !prepared.rollbackExpectedAffectedRows) {
      prepared.rollbackExpectedAffectedRows = undefined;
    }
    return prepared;
  }

  // A keyless save can only be trusted once the server confirms that each
  // predicate it sends addresses a single physical row; the loaded page cannot
  // see rows outside it. Returns the error to fail with, or undefined to allow.
  async function verifyKeylessGuards(isCurrent: () => boolean, guards: DataGridSaveGuard[], executionSchema?: string, txnSessionId = manualTransactionSessionId.value) {
    if (!guards.length) return undefined;
    // Without a connection to count against there is no way to verify the
    // predicate, and an unverified keyless write is exactly what must not run.
    if (!hasBackendSaveTarget.value) return KEYLESS_GUARD_UNVERIFIED_ERROR;
    for (const guard of guards) {
      if (!isCurrent()) return;
      let matched: unknown;
      if (txnSessionId) {
        const results = await api.executeInManualTransaction(txnSessionId, guard.sql, database.value ?? "", executionSchema, 1);
        matched = (results.find((result) => result.columns.length > 0) ?? results[results.length - 1])?.rows?.[0]?.[0];
      } else {
        const result = await api.executeQuery(connectionId.value!, database.value ?? "", guard.sql, executionSchema);
        matched = result?.rows?.[0]?.[0];
      }
      const count = Number(matched);
      if (!Number.isFinite(count)) return KEYLESS_GUARD_UNVERIFIED_ERROR;
      if (count > guard.maxMatchedRows) return guard.message;
      // A predicate built from a physical row locator must still address a row:
      // zero means it moved under us, and the write would silently do nothing.
      if (count < (guard.minMatchedRows ?? 0)) return guard.minMessage ?? guard.message;
    }
    return undefined;
  }

  function saveDriverProfile() {
    const id = connectionId.value;
    return id ? connectionStore.getConfig(id)?.driver_profile : undefined;
  }

  // --- In-flight save ownership across grid unmounts ---
  // A save keeps running in its instance after the grid is unmounted (tab
  // switch, summary view). The registry record above follows it, so whichever
  // grid of the result is in the DOM reloads and reports in its place (#13226).
  let persistenceKnown = false;
  let lastPersistedNewRows: CellValue[][] = [];

  function persistGridState() {
    savePendingSnapshot(true, true);
    persistenceKnown = true;
    lastPersistedNewRows = [...newRows.value];
  }

  // Rows this instance left pending when it wrote its state: the only ones the
  // persisted snapshot can still be holding after a save wrote them.
  function keptNewRowsAfter(snapshot: PendingSaveSnapshot) {
    if (!persistenceKnown) return [];
    return lastPersistedNewRows.filter((row) => snapshot.newRowRefs.includes(row) && savingNewRows.has(row));
  }

  // Drops changes a save already wrote from the persisted grid state, so a grid
  // that returns later never restores them as pending (#13226). On failure only
  // the rows this save is still retrying go back; the rest were written by an
  // earlier save that went through.
  function clearPersistedPendingChangesForSave(snapshot?: PendingSaveSnapshot, completed = false) {
    const k = cacheKey?.value;
    const cached = k ? pendingChangesCache.get(k) : undefined;
    if (!k || !cached) return;
    if (!completed && !snapshot) return;
    // Success: everything this save wrote leaves the snapshot (rows another grid
    // added meanwhile stay). Failure: only rows the statement batch already
    // wrote leave it, so the change being retried survives for the next mount.
    const keptNewRows = completed ? [] : snapshot ? keptNewRowsAfter(snapshot) : [...cached.newRows];
    const keptDirtyRows = completed || !snapshot ? new Map<number, Map<number, CellValue>>() : new Map([...cached.dirtyRows].filter(([rowIndex]) => snapshot.dirtyRows.has(rowIndex)));
    const keptDeletedRows = completed || !snapshot ? new Set<number>() : new Set([...cached.deletedRows].filter((rowIndex) => snapshot.deletedRows.has(rowIndex)));
    const nextEditingCell = completed ? (mounted && editingCell.value ? snapshotEditingCell(editingCell.value) : null) : cached.editingCell;
    const nextEditValue = completed ? (nextEditingCell ? editValue.value : "") : cached.editValue;
    const nextHasPendingEditorDraft = completed ? (mounted ? hasLivePendingEditorDraft() : false) : cached.hasPendingEditorDraft;
    const nextQuickEntryDraftRow = completed ? (draftRowHasValue() ? [...quickEntryDraftRow.value] : undefined) : cached.quickEntryDraftRow;
    Object.assign(cached, {
      newRows: keptNewRows,
      newRowMeta: cached.newRowMeta.slice(cached.newRowMeta.length - keptNewRows.length),
      dirtyRows: keptDirtyRows,
      deletedRows: keptDeletedRows,
      editingCell: nextEditingCell,
      editValue: nextEditValue,
      hasPendingEditorDraft: nextHasPendingEditorDraft,
      quickEntryDraftRow: nextQuickEntryDraftRow,
      saving: false,
      transactionActive: completed ? transactionActive.value : cached.transactionActive,
      manualSaveRequired: !completed && snapshot ? true : completed ? false : cached.manualSaveRequired,
    });
    if (!keptNewRows.length && !keptDirtyRows.size && !keptDeletedRows.size && !nextQuickEntryDraftRow && !nextEditingCell && !nextHasPendingEditorDraft && !cached.scroll) pendingChangesCache.delete(k);
  }

  // Called where a successful save would reload the grid. The grid in the DOM
  // does it now, either this one or the one that replaced it while it was
  // unmounted; with nothing in the DOM the reload waits for the grid that returns
  // (a later new result replaces it anyway).
  function reloadAfterSave(record?: PendingSaveRecord) {
    if (!record) return;
    const live = mounted ? undefined : record.live?.isMounted() ? record.live : undefined;
    if (mounted) reloadCurrentData();
    else if (live) live.refresh();
    else record.refreshAfter = true;
  }

  function settlePendingSave(snapshot: PendingSaveSnapshot, completed: boolean, record: PendingSaveRecord | undefined) {
    if (!record) return;
    // Only ever settle this save, never another grid's save on the same result.
    record.running = false;
    const live = mounted ? undefined : record.live?.isMounted() ? record.live : undefined;
    // The save is done: whatever it wrote must not come back from the snapshot
    // the previous grid persisted, whether or not a grid is mounted now.
    clearPersistedPendingChangesForSave(snapshot, completed);
    if (live) {
      // A grid replaced this one mid-save and owns the outcome: it shows the
      // failure itself, and reloads and reports a save that went through.
      if (!completed) live.restore(snapshot);
      if (record.refreshAfter) {
        record.refreshAfter = false;
        live.refresh();
      }
      if (completed && !record.reported) {
        record.reported = true;
        live.reportSaved();
      }
      dropPendingSave(record);
      // The adopting grid stopped viewing a running save: release its busy state.
      live.settled();
      return;
    }
    if (mounted) {
      dropPendingSave(record);
      isSaving.value = localSaveBusy || isAdoptedRunning();
      // A grid that started the save reports it itself; an adopting grid reports
      // the completion it would otherwise miss, once per record (#13226).
      if (completed && !record.reported && record.owner !== saveOwner) {
        record.reported = true;
        onAdoptedSaveCompleted?.();
      }
      return;
    }
    // No grid is mounted. A successful save still owes the grid that returns its
    // reload, so the record stays until that grid consumes it. A failed save
    // keeps its pending changes in the persisted state instead, so its record
    // (which could never be adopted again) goes.
    if (!record.refreshAfter) dropPendingSave(record);
    touchPendingSaves();
  }

  function beginPendingSave(changeCount: number): PendingSaveRecord | undefined {
    const key = currentSaveKey();
    if (!key) return undefined;
    pendingSaveKey = key;
    // Split view: another grid of the same result may be saving too. Its record
    // stays, so both saves settle and report independently.
    const record: PendingSaveRecord = { id: ++saveRecordSeq, key, running: true, changeCount, owner: saveOwner, refreshAfter: false, reported: false, live: mounted ? saveWatcher : undefined };
    pendingSaves.set(key, [...(pendingSaves.get(key) ?? []), record]);
    currentRecord = record;
    touchPendingSaves();
    return record;
  }

  // The grid in the DOM is the one that reloads and reports for this save. It
  // claims the record on mount and hands it back when it leaves, so the save
  // started by an unmounted grid still reaches whoever shows the result.
  const saveWatcher: PendingSaveWatcher = {
    isMounted: () => mounted && pendingSaveKey === currentSaveKey(),
    restore: (snapshot) => {
      newRows.value = snapshot.newRows;
      dirtyRows.value = snapshot.dirtyRows;
      deletedRows.value = snapshot.deletedRows;
      manualSaveRequired.value = true;
    },
    refresh: () => void refreshCurrentData(),
    reportSaved: () => onAdoptedSaveCompleted?.(),
    settled: () => {
      if (currentRecord && !currentRecord.running) currentRecord = undefined;
      isSaving.value = localSaveBusy || isAdoptedRunning();
    },
  };

  // Resolves the save of this grid after the key is known (or changed) and makes
  // this grid its live viewer: a cache-key grid has no tabId, so the record is
  // looked up here rather than only when the key happens to match already.
  function syncCurrentSave(syncKey: boolean) {
    const key = currentSaveKey();
    if (syncKey && key !== pendingSaveKey) {
      // Another result payload: a save still running for the old one keeps
      // running, but this grid will never show its outcome.
      const previous = currentRecord;
      if (previous) releasePendingSaveRecord(previous);
      pendingSaveKey = key;
      currentRecord = undefined;
    }
    if (currentRecord && currentRecord.running && !pendingSaves.get(currentRecord.key)?.includes(currentRecord)) currentRecord = undefined;
    if (!currentRecord || !currentRecord.running) {
      const adopted = adoptablePendingSave(key) ?? owedPendingSave(key);
      if (adopted) currentRecord = adopted;
    }
    const record = currentRecord;
    if (record?.running) record.live = saveWatcher;
    if (record?.refreshAfter) {
      record.refreshAfter = false;
      void refreshCurrentData();
    }
    if (record && !record.running && !record.refreshAfter) dropPendingSave(record);
    if (record?.running) isSaving.value = true;
  }

  function claimPendingSave() {
    syncCurrentSave(true);
  }

  function adoptRunningSave() {
    syncCurrentSave(true);
  }

  function releasePendingSaveRecord(record: PendingSaveRecord) {
    if (record.live === saveWatcher) record.live = undefined;
  }

  // Mirrors an adopted save into `isSaving`, so a remounted grid shows the busy
  // commit action without making `isSaving` a derived value (#13226).
  watch(
    adoptedSave,
    (adopted) => {
      isSaving.value = localSaveBusy || adopted;
    },
    { flush: "sync" },
  );

  function onPendingSaveSettled(snapshot: PendingSaveSnapshot, completed: boolean, record: PendingSaveRecord | undefined) {
    settlePendingSave(snapshot, completed, record);
  }

  function tableHistoryTarget() {
    if (joinedWriteTargets.value?.length) return [...new Set(joinedWriteTargets.value.map(({ tableMeta: target }) => [target.database, target.schema, target.tableName].filter(Boolean).join(".")))].join(", ");
    if (!tableMeta.value) return "";
    return [tableMeta.value.schema, tableMeta.value.tableName].filter(Boolean).join(".");
  }

  function dataChangeOperation(snapshot: PendingSaveSnapshot) {
    const operations = [snapshot.newRows.length > 0 ? "INSERT" : "", snapshot.dirtyRows.size > 0 ? "UPDATE" : "", snapshot.deletedRows.size > 0 ? "DELETE" : ""].filter(Boolean);
    return operations.length === 1 ? operations[0] : "DATA CHANGE";
  }

  // A completed statement belongs in the original table's history even
  // when the user has already switched to another result.
  function captureHistoryTarget() {
    return {
      connectionId: connectionId.value,
      database: database.value,
      databaseType: databaseType.value,
      schema: tableMeta.value?.schema,
      table: tableMeta.value?.tableName,
      target: tableHistoryTarget(),
    };
  }

  async function recordDataGridHistory(owner: ReturnType<typeof captureHistoryTarget>, statements: string[], rollbackStatements: string[], elapsed: number, snapshot: PendingSaveSnapshot, historyResult?: { affected_rows?: number; success?: boolean; error?: string }) {
    if (!owner.connectionId || !owner.table) return;
    const connName = connectionStore.getConfig(owner.connectionId)?.name || "";
    const success = historyResult?.success ?? true;
    const details = {
      schema: owner.schema,
      table: owner.table,
      inserted_rows: snapshot.newRows.length,
      updated_rows: snapshot.dirtyRows.size,
      deleted_rows: snapshot.deletedRows.size,
      statement_count: statements.length,
      rollback_statement_count: success ? rollbackStatements.length : 0,
      error: success ? undefined : historyResult?.error,
    };
    await historyStore.add({
      connection_id: owner.connectionId,
      connection_name: connName,
      database: owner.database ?? "",
      sql: statements.join("\n"),
      execution_time_ms: elapsed,
      success,
      error: success ? undefined : historyResult?.error,
      activity_kind: "data_change",
      operation: dataChangeOperation(snapshot),
      target: owner.target,
      affected_rows: success ? (historyResult?.affected_rows ?? statements.length) : undefined,
      rollback_sql: success && rollbackStatements.length ? rollbackStatements.join("\n") : undefined,
      details_json: JSON.stringify(details),
    });
  }

  async function recordFailedDataGridHistory(owner: ReturnType<typeof captureHistoryTarget>, statements: string[], rollbackStatements: string[], start: number, snapshot: PendingSaveSnapshot, error: unknown) {
    const message = normalizeDataGridSaveError(owner.databaseType, error);
    try {
      await recordDataGridHistory(owner, statements, rollbackStatements, Date.now() - start, snapshot, {
        success: false,
        error: message,
      });
    } catch (historyError) {
      console.warn("[DBX] failed to record data grid history", historyError);
    }
    return message;
  }

  async function recordConditionalUpdateHistory(statement: string, elapsed: number, historyResult: { affectedRows?: number; success?: boolean; error?: string } = {}) {
    if (!connectionId.value || !tableMeta.value) return;
    const connectionName = connectionStore.getConfig(connectionId.value)?.name || "";
    const success = historyResult.success ?? true;
    await historyStore.add({
      connection_id: connectionId.value,
      connection_name: connectionName,
      database: database.value ?? "",
      sql: statement,
      execution_time_ms: elapsed,
      success,
      error: success ? undefined : historyResult.error,
      activity_kind: "data_change",
      operation: "UPDATE",
      target: tableHistoryTarget(),
      affected_rows: success ? historyResult.affectedRows : undefined,
      details_json: JSON.stringify({
        schema: tableMeta.value.schema,
        table: tableMeta.value.tableName,
        conditional_update: true,
        statement_count: 1,
        execution_outcome: success ? "completed" : "failed",
        error: success ? undefined : historyResult.error,
      }),
    });
  }

  function isConditionalUpdateTerminalFailure(error: unknown) {
    const backendError = normalizeBackendError(error);
    return backendError?.operationOutcome === "not_started" || backendError?.code === "DBX-JDBC-4001" || backendError?.diagnostics?.category === "sql";
  }

  function reloadCurrentData() {
    options.prepareFullReload?.();
    options.emit("reload", sql.value, searchText.value, options.currentWhereInput.value, orderByInput.value.trim() || undefined, pageSize.value, (currentPage.value - 1) * pageSize.value);
  }

  // Refreshes the result whose grid started a save, for a reload that was left
  // over when that grid unmounted. The rows still belong to this result (only a
  // new payload replaces the grid) and the current sort, page and filters are
  // the view the user is returning to.
  async function refreshCurrentData() {
    const isCurrent = captureSaveOwner();
    options.prepareFullReload?.();
    try {
      await options.refreshSavedRows?.({ isCurrent, dirtyRows: new Map(), columns: result.value.columns, rows: result.value.rows });
    } catch (error) {
      console.warn("[DBX] failed to refresh saved data grid rows", error);
    }
    if (isCurrent()) reloadCurrentData();
  }

  function completeConditionalUpdate(execution: ConditionalUpdateExecution) {
    if (conditionalUpdateExecution.value !== execution) return false;
    execution.outcome = "completed";
    conditionalUpdateExecution.value = undefined;
    setLocalSaveBusy(false);
    reloadCurrentData();
    return true;
  }

  function scheduleConditionalUpdateTerminalCheck(execution: ConditionalUpdateExecution) {
    if (execution.terminalCheckScheduled) return;
    execution.terminalCheckScheduled = true;
    setTimeout(() => {
      execution.terminalCheckScheduled = false;
      if (conditionalUpdateExecution.value !== execution) return;
      void api
        .cancelConditionalUpdate(execution.executionId)
        .then((cancellation) => {
          if (cancellation.terminal) {
            completeConditionalUpdate(execution);
          } else {
            scheduleConditionalUpdateTerminalCheck(execution);
          }
        })
        .catch(() => scheduleConditionalUpdateTerminalCheck(execution));
    }, 1_000);
  }

  async function executeConditionalUpdate(statement: string): Promise<{ affectedRows?: number } | null> {
    if (isSaving.value || !connectionId.value || !tableMeta.value) return null;
    if (editingCell.value) commitEdit();
    if (hasPendingChanges.value) {
      saveError.value = i18n.global.t("grid.conditionalBulkEditPendingChanges");
      return null;
    }

    saveError.value = "";
    const connection = connectionStore.getConfig(connectionId.value);
    if (!(await ensureReadOnlyWriteAccess({ connection, sql: statement, source: i18n.global.t("readOnlyUnlock.sourceDataEditor") }))) return null;
    const productionAssessment = assessProductionSql(statement, connection, database.value);
    if (productionAssessment.active && productionAssessment.isMutation) {
      const confirmed = await productionSafetyStore.requestConfirmation({
        sql: statement,
        connectionName: connection?.name,
        database: database.value,
        productionDatabases: productionAssessment.databases,
        source: i18n.global.t("readOnlyUnlock.sourceDataEditor"),
      });
      if (!confirmed) return null;
    }

    const execution: ConditionalUpdateExecution = {
      executionId: uuid(),
      dispatched: false,
      cancelRequested: false,
      cancelling: false,
      terminalCheckScheduled: false,
      outcome: "not-started",
    };
    conditionalUpdateExecution.value = execution;
    setLocalSaveBusy(true);
    const startedAt = Date.now();
    try {
      if (execution.cancelRequested) return null;
      execution.dispatched = true;
      execution.outcome = "running";
      const result = await api.executeConditionalUpdate(connectionId.value, database.value ?? "", statement, tableMeta.value.schema, execution.executionId);
      if (conditionalUpdateExecution.value !== execution) return null;
      execution.outcome = "completed";
      try {
        await recordConditionalUpdateHistory(statement, Date.now() - startedAt, { affectedRows: result.affected_rows });
      } catch (historyError) {
        console.warn("[DBX] failed to record conditional data grid update history", historyError);
      }
      reloadCurrentData();
      return { affectedRows: result?.affected_rows };
    } catch (error) {
      if (conditionalUpdateExecution.value !== execution) return null;
      const message = normalizeDataGridSaveError(databaseType.value, error);
      saveError.value = message;
      if (isConditionalUpdateTerminalFailure(error)) {
        execution.outcome = "failed";
        try {
          await recordConditionalUpdateHistory(statement, Date.now() - startedAt, { success: false, error: message });
        } catch (historyError) {
          console.warn("[DBX] failed to record conditional data grid update history", historyError);
        }
        reloadCurrentData();
      } else {
        // A dispatch may reach the database even when the client times out or
        // loses its transport. Keep the cancel path alive until the outcome is known.
        execution.outcome = normalizeBackendError(error)?.operationOutcome === "not_started" ? "not-started" : "unknown";
      }
      return null;
    } finally {
      if (conditionalUpdateExecution.value === execution && execution.outcome !== "unknown") {
        conditionalUpdateExecution.value = undefined;
        setLocalSaveBusy(false);
      }
    }
  }

  async function cancelConditionalUpdate(): Promise<boolean> {
    const execution = conditionalUpdateExecution.value;
    if (!execution || execution.cancelling) return false;
    execution.cancelRequested = true;
    if (!execution.dispatched) {
      execution.outcome = "not-started";
      conditionalUpdateExecution.value = undefined;
      setLocalSaveBusy(false);
      return true;
    }
    execution.cancelling = true;
    triggerRef(conditionalUpdateExecution);
    try {
      const cancellation = await api.cancelConditionalUpdate(execution.executionId);
      if (conditionalUpdateExecution.value !== execution) return false;
      if (!cancellation.terminal) {
        scheduleConditionalUpdateTerminalCheck(execution);
        return false;
      }
      return completeConditionalUpdate(execution);
    } catch (error) {
      saveError.value = normalizeDataGridSaveError(databaseType.value, error);
      return false;
    } finally {
      execution.cancelling = false;
      if (conditionalUpdateExecution.value === execution) triggerRef(conditionalUpdateExecution);
    }
  }

  // A grid can survive a result replacement. Its save key alone cannot
  // distinguish a new sort/filter/page that reuses the same source indexes.
  let resultRevision = 0;
  let deferredReload = false;
  function captureSaveOwner() {
    const revision = resultRevision;
    const key = currentSaveKey();
    const connection = connectionId.value;
    const db = database.value;
    const tableName = tableMeta.value?.tableName;
    const schema = tableMeta.value?.schema;
    return () => {
      if (tableMeta.value?.tableName !== tableName || tableMeta.value?.schema !== schema) return false;
      if (revision !== resultRevision || key !== currentSaveKey() || connection !== connectionId.value || db !== database.value) return false;
      // A promise may settle before the rows watcher runs in this tick.
      const payload = result.value;
      return payload.rows === previousResultRows || !dataGridRowsIdentityChanged(previousResultRows, payload.rows, payload.appended_from_row_count);
    };
  }

  async function saveChanges(saveOptions: SaveChangesOptions = {}) {
    if (!editable.value) return;
    if (saveOptions.autoSave && manualSaveRequired.value) return;
    if (isSaving.value) {
      if (saveOptions.autoSave) pendingAutoSaveRequested = true;
      return;
    }
    const isCurrent = captureSaveOwner();
    const version = pendingChangesVersion.value;
    const snapshot = snapshotPendingSaveChanges();
    if (!hasPendingSaveChanges(snapshot)) {
      if (snapshot.newRowRefs.length > 0) {
        clearSavedPendingChanges(snapshot);
        if (!hasPendingChanges.value) exitTransaction();
        clearPendingChangeHistory();
      }
      return;
    }
    const customHandler = customSaveHandler?.value;
    const connection = connectionStore.getConfig(connectionId.value ?? "");
    if (mysqlDataCharsetEnabled(connection)) return;
    if (connection?.read_only) {
      if (saveOptions.autoSave && !isWriteUnlockActive(connection.id)) return;
      if (!(await ensureReadOnlyWriteAccess({ connection, sql: describeDataGridChanges(snapshot), source: i18n.global.t("readOnlyUnlock.sourceDataEditor"), treatAsMutation: true }))) {
        return;
      }
    }
    if (!isCurrent() || isSaving.value) return;
    const customHandlerProductionContext = productionContextForDatabase(connection, database.value);
    if (customHandler && customHandlerProductionContext.active) {
      // Custom data sources may not expose SQL, but their row mutations still need the same production interlock.
      if (saveOptions.autoSave) {
        return;
      }
      const confirmed = await productionSafetyStore.requestConfirmation({
        sql: describeDataGridChanges(snapshot),
        connectionName: connection?.name,
        database: database.value,
        productionDatabases: customHandlerProductionContext.databases,
        source: i18n.global.t("readOnlyUnlock.sourceDataEditor"),
      });
      if (!confirmed) return;
    }
    if (!editable.value || !isCurrent() || isSaving.value || pendingChangesVersion.value !== version) return;
    if (customHandler && snapshot.newRows.length > 0 && customHandler.supportsInsert !== true && customHandler.canInsert !== true) {
      saveError.value = i18n.global.t("grid.insertRowsNotSupported");
      return;
    }
    saveError.value = "";
    previewValidationMessage.value = "";
    clearScrollSnapshotTimer();
    setLocalSaveBusy(true);
    const saveRecord = beginPendingSave(snapshot.newRows.length + snapshot.dirtyRows.size + snapshot.deletedRows.size);
    // Only release this operation. The replacement owns its own history,
    // cached pending changes, errors and queued quick-entry edits.
    function stopIfReplaced() {
      if (isCurrent()) return false;
      snapshot.newRowRefs.forEach((row) => savingNewRows.delete(row));
      if (saveRecord) {
        saveRecord.running = false;
        dropPendingSave(saveRecord);
        if (currentRecord === saveRecord) currentRecord = undefined;
        saveRecord.live?.settled();
      }
      setLocalSaveBusy(false);
      return true;
    }

    async function failPreparation(error: unknown) {
      if (stopIfReplaced()) return;
      saveError.value = normalizeDataGridSaveError(databaseType.value, error);
      await finishInterruptedSaveChanges(snapshot, saveRecord);
    }

    snapshot.newRowRefs.forEach((row) => savingNewRows.add(row));
    savingStructure.value = snapshot.newRowRefs.length > 0 || snapshot.deletedRows.size > 0;
    const shouldReloadAfterSave = snapshot.newRows.length > 0 || snapshot.deletedRows.size > 0;
    // SQL saves may update columns the client can't predict (e.g. an ON UPDATE CURRENT_TIMESTAMP
    // column or a trigger), so reload after a pure row update too. Custom (non-SQL) data sources
    // keep the original behavior below, unchanged.
    const shouldReloadAfterSqlSave = shouldReloadAfterSave || snapshot.dirtyRows.size > 0;

    if (customHandler) {
      const customChanges = {
        dirtyRows: snapshot.dirtyRows,
        newRows: snapshot.newRows,
        newRowMeta: snapshot.newRowMeta,
        deletedRows: snapshot.deletedRows,
        columns: result.value.columns,
        rows: result.value.rows,
      };
      const confirmSaveRequest = options.confirmSaveRequest?.value;
      if (confirmSaveRequest) {
        if (saveOptions.autoSave) {
          await finishInterruptedSaveChanges(snapshot, saveRecord);
          return;
        }
        let statements: string[];
        try {
          if (!customHandler.preview) throw new Error("This data source cannot safely preview the pending changes.");
          statements = await customHandler.preview(customChanges);
          if (stopIfReplaced()) return;
          if (statements.length === 0) throw new Error("This data source did not produce a safe mutation preview.");
        } catch (e: any) {
          await failPreparation(e);
          return;
        }
        const saveConfirmed = await confirmSaveRequest({
          updates: snapshot.dirtyRows.size,
          inserts: snapshot.newRows.length,
          deletes: snapshot.deletedRows.size,
          targetLabel: customHandler.targetLabel,
          statements,
        });
        if (stopIfReplaced()) return;
        if (!saveConfirmed) {
          await finishInterruptedSaveChanges(snapshot, saveRecord);
          return;
        }
      }
      try {
        await customHandler.save(customChanges);
      } catch (e: any) {
        if (stopIfReplaced()) return;
        saveError.value = normalizeDataGridSaveError(databaseType.value, e);
        if (customHandler.reloadOnFailure && shouldReloadAfterSave) reloadCurrentData();
        await finishInterruptedSaveChanges(snapshot, saveRecord);
        return;
      }
      if (stopIfReplaced()) return;
      snapshot.newRowRefs.forEach((row) => savingNewRows.delete(row));
      customHandler.applySavedChanges?.({ dirtyRows: snapshot.dirtyRows, columns: result.value.columns });
      applyDirtyRowsToResult(snapshot);
      options.onResultPayloadMutated?.();
      clearSavedPendingChanges(snapshot);
      if (!hasPendingChanges.value) exitTransaction();
      clearPendingChangeHistory();
      reloadWhenClean(shouldReloadAfterSave, reloadCurrentData);
      // Custom saves must release the registry record before the queued
      // quick-entry save below runs, exactly like the SQL success path (#13226).
      onPendingSaveSettled(snapshot, true, saveRecord);
      await finishSaveChanges(snapshot);
      return;
    }

    try {
      if (options.prepareSaveBaseline) await options.prepareSaveBaseline(snapshot);
    } catch (error) {
      await failPreparation(error);
      return;
    }
    if (stopIfReplaced()) return;
    // SQL preparation may enrich a copy of the table metadata (Spark partition
    // comments). Track the original table to detect a target change while saving.
    const saveTarget = tableMeta.value;
    const stmtOptions = saveStatementOptions(snapshot);
    let preparedSave: Awaited<ReturnType<typeof api.prepareDataGridSave>> | undefined;
    if (stmtOptions) {
      try {
        preparedSave = await prepareSaveStatements(stmtOptions);
      } catch (e: any) {
        await failPreparation(e);
        return;
      }
    }
    if (stopIfReplaced()) return;
    if (preparedSave?.validationError) {
      if (saveOptions.autoSave) {
        // Autosave can run while a new row is still being filled. Keep the
        // draft staged until it becomes valid instead of surfacing a save
        // failure for an expected intermediate state.
        previewValidationMessage.value = preparedSave.validationError;
        await finishInterruptedSaveChanges(snapshot, saveRecord);
        return;
      }
      saveError.value = preparedSave.validationError;
      await finishInterruptedSaveChanges(snapshot, saveRecord);
      return;
    }

    const stmts = preparedSave?.statements ?? [];
    if (stmts.length === 0) {
      await finishInterruptedSaveChanges(snapshot, saveRecord);
      return;
    }
    const rollbackStmts = preparedSave?.rollbackStatements ?? [];
    let txnSessionId = manualTransactionSessionId.value;
    if (options.ensureManualTransactionSession?.value && hasBackendSaveTarget.value) {
      try {
        txnSessionId = await options.ensureManualTransactionSession.value();
        if (stopIfReplaced()) return;
        if (!txnSessionId) throw new Error("Manual transaction session was not initialized");
      } catch (error) {
        await failPreparation(error);
        return;
      }
    }
    try {
      const guardError = await verifyKeylessGuards(isCurrent, preparedSave?.keylessGuards ?? [], preparedSave?.executionSchema, txnSessionId);
      if (stopIfReplaced()) return;
      if (guardError) {
        saveError.value = guardError;
        await finishInterruptedSaveChanges(snapshot, saveRecord);
        return;
      }
    } catch (e: any) {
      await failPreparation(e);
      return;
    }
    const productionAssessment = assessProductionSql(stmts.join(";\n"), connection, database.value);
    if (productionAssessment.active && productionAssessment.isMutation) {
      // Autosave must never write production data without an operator reviewing the generated statements.
      if (saveOptions.autoSave) {
        await finishInterruptedSaveChanges(snapshot, saveRecord);
        return;
      }
      const confirmed = await productionSafetyStore.requestConfirmation({
        sql: stmts.join("\n"),
        connectionName: connection?.name,
        database: database.value,
        productionDatabases: productionAssessment.databases,
        source: i18n.global.t("readOnlyUnlock.sourceDataEditor"),
      });
      if (stopIfReplaced()) return;
      if (!confirmed) {
        await finishInterruptedSaveChanges(snapshot, saveRecord);
        return;
      }
    }
    // Engines without transactional rollback (Salesforce: one REST call per record,
    // a failure leaves earlier records applied) let the host review the operation
    // list first. Auto-save never writes without that review, matching the
    // production-database interlock above.
    const confirmSaveRequest = options.confirmSaveRequest?.value;
    if (confirmSaveRequest) {
      if (saveOptions.autoSave) {
        await finishInterruptedSaveChanges(snapshot, saveRecord);
        return;
      }
      const saveConfirmed = await confirmSaveRequest({
        updates: snapshot.dirtyRows.size,
        inserts: snapshot.newRows.length,
        deletes: snapshot.deletedRows.size,
        targetLabel: tableMeta.value?.tableName,
        statements: stmts,
      });
      if (stopIfReplaced()) return;
      if (!saveConfirmed) {
        await finishInterruptedSaveChanges(snapshot, saveRecord);
        return;
      }
    }
    if (!editable.value || saveTarget !== tableMeta.value) {
      await finishInterruptedSaveChanges(snapshot, saveRecord);
      return;
    }
    const start = Date.now();
    const usesRowId = (resolvedDatabaseType.value === "oracle" || resolvedDatabaseType.value === "oceanbase-oracle") && usesSyntheticRowIdKey(resolvedDatabaseType.value, stmtOptions?.tableMeta.primaryKeys ?? []) && !joinedWriteTargets.value?.length;
    const historyTarget = captureHistoryTarget();
    async function failExecution(error: unknown) {
      const message = await recordFailedDataGridHistory(historyTarget, stmts, rollbackStmts, start, snapshot, error);
      if (stopIfReplaced()) return;
      saveError.value = message;
      await finishInterruptedSaveChanges(snapshot, saveRecord);
    }
    let apiResult: { affected_rows?: number } | undefined;
    let singleStatementAffectedRows: number | undefined;
    console.info("[DBX][dataGrid:save-statements]", {
      databaseType: databaseType.value,
      table: tableMeta.value ? [tableMeta.value.schema, tableMeta.value.tableName].filter(Boolean).join(".") : undefined,
      statements: stmts,
      rollbackStatements: rollbackStmts,
    });
    if (txnSessionId && hasBackendSaveTarget.value) {
      options.onManualTransactionMutation?.();
      try {
        const results = preparedSave?.boundStatements?.length
          ? await api.executeInManualTransaction(txnSessionId, stmts.join(";\n"), database.value ?? "", preparedSave?.executionSchema, undefined, undefined, undefined, undefined, undefined, undefined, undefined, preparedSave.boundStatements)
          : await api.executeInManualTransaction(txnSessionId, stmts.join(";\n"), database.value ?? "", preparedSave?.executionSchema);
        apiResult = {
          affected_rows: results.reduce((total, result) => total + (result.affected_rows ?? 0), 0),
        };
        if (stmts.length === 1 && results.length === 1) singleStatementAffectedRows = results[0]?.affected_rows;
      } catch (e: any) {
        await failExecution(e);
        return;
      }
    } else if (useTransaction.value && stmts.length > 1 && hasBackendSaveTarget.value) {
      try {
        apiResult = preparedSave?.boundStatements?.length
          ? await api.executeInTransaction(connectionId.value!, database.value ?? "", stmts, preparedSave?.executionSchema, undefined, preparedSave.boundStatements)
          : await api.executeInTransaction(connectionId.value!, database.value ?? "", stmts, preparedSave?.executionSchema);
      } catch (e: any) {
        await failExecution(e);
        return;
      }
    } else if (hasBackendSaveTarget.value) {
      try {
        apiResult = preparedSave?.boundStatements?.length
          ? await api.executeBatch(connectionId.value!, database.value ?? "", stmts, preparedSave?.executionSchema, undefined, undefined, preparedSave.boundStatements)
          : await api.executeBatch(connectionId.value!, database.value ?? "", stmts, preparedSave?.executionSchema);
        if (stmts.length === 1) singleStatementAffectedRows = apiResult?.affected_rows;
      } catch (e: any) {
        await failExecution(e);
        return;
      }
    } else if (onExecuteSql.value) {
      const execute = onExecuteSql.value;
      try {
        for (const sqlStmt of stmts) {
          if (stopIfReplaced()) return;
          await execute(sqlStmt);
        }
      } catch (e: any) {
        await failExecution(e);
        return;
      }
    }
    const singleUpdate = snapshot.dirtyRows.size === 1 && snapshot.newRows.length === 0 && snapshot.deletedRows.size === 0 && stmts.length === 1 && /^\s*UPDATE\b/i.test(stmts[0]!);
    const missedSingleRowIdUpdate = usesRowId && singleUpdate && singleStatementAffectedRows === 0;
    if (missedSingleRowIdUpdate) {
      if (isCurrent()) manualSaveRequired.value = true;
      await failExecution(new Error(i18n.global.t("grid.rowIdUpdateConflict")));
      return;
    }
    // 预检到写入之间匹配行可能变化。MySQL 写回相同值也可返回零，只报告驱动的实际计数，不重试已执行语句。
    const keylessCountMismatch =
      singleUpdate &&
      !joinedWriteTargets.value?.length &&
      (stmtOptions?.tableMeta.primaryKeys.length === 0 || (stmtOptions?.databaseType === "postgres" && usesSyntheticRowIdKey("postgres", stmtOptions.tableMeta.primaryKeys))) &&
      preparedSave?.keylessGuards?.length === 1 &&
      preparedSave.keylessGuards[0]?.maxMatchedRows === 1 &&
      typeof singleStatementAffectedRows === "number" &&
      Number.isSafeInteger(singleStatementAffectedRows) &&
      singleStatementAffectedRows >= 0 &&
      singleStatementAffectedRows !== 1 &&
      connection &&
      (usesLightweightMysqlBrowser(connection) || isNativePostgresProfile(connection.db_type, connection.driver_profile) || connection.db_type === "sqlite");
    // Anonymous PL/SQL reports zero for an unknown JDBC update count; its
    // SQL%ROWCOUNT guard owns concurrency checks. Only compare plain DELETEs.
    const rowIdDeleteCountKnown = usesRowId && snapshot.dirtyRows.size === 0 && snapshot.newRows.length === 0 && snapshot.deletedRows.size > 0 && stmts.length === snapshot.deletedRows.size && stmts.every((statement) => /^\s*DELETE\s+FROM\b/i.test(statement));
    const actualDeletedRows = apiResult?.affected_rows;
    const deleteConflict =
      rowIdDeleteCountKnown && typeof actualDeletedRows === "number" && Number.isInteger(actualDeletedRows) && actualDeletedRows >= 0 && actualDeletedRows < snapshot.deletedRows.size
        ? i18n.global.t("grid.rowIdDeleteConflict", { actual: actualDeletedRows, expected: snapshot.deletedRows.size })
        : undefined;
    try {
      await recordDataGridHistory(historyTarget, stmts, rollbackStmts, Date.now() - start, snapshot, deleteConflict ? { ...apiResult, success: false, error: deleteConflict } : apiResult);
    } catch (e) {
      console.warn("[DBX] failed to record data grid history", e);
    }
    if (stopIfReplaced()) return;
    if (!deleteConflict && preparedSave) {
      const effectivePrimaryKeys = joinedWriteTargets.value?.length ? (joinedWriteTargets.value.some((target) => target.tableMeta.primaryKeys.length === 0) ? [] : joinedWriteTargets.value.flatMap((target) => target.tableMeta.primaryKeys)) : (stmtOptions?.tableMeta.primaryKeys ?? []);
      const unavailableReason = resolveSavedRevertUnavailableReason({
        databaseType: resolvedDatabaseType.value,
        primaryKeys: effectivePrimaryKeys,
        rollbackStatements: rollbackStmts,
        preparedReason: preparedSave.rollbackUnavailableReason,
      });
      pushDataGridSavedBatch(currentSavedHistoryKey(), {
        id: uuid(),
        savedAt: Date.now(),
        scopeKey: currentSavedRevertScopeKey.value,
        tableLabel: tableHistoryTarget(),
        connectionId: connectionId.value,
        database: database.value,
        executionSchema: preparedSave.executionSchema,
        updates: snapshot.dirtyRows.size,
        inserts: snapshot.newRows.length,
        deletes: snapshot.deletedRows.size,
        statements: stmts,
        rollbackStatements: unavailableReason ? [] : rollbackStmts,
        rollbackGuards: unavailableReason ? [] : (preparedSave.rollbackGuards ?? []),
        rollbackBoundStatements: unavailableReason ? undefined : preparedSave.rollbackBoundStatements?.length ? preparedSave.rollbackBoundStatements : undefined,
        expectedAffectedRows: unavailableReason ? undefined : preparedSave.rollbackExpectedAffectedRows,
        unavailableReason,
      });
      touchSavedRevertHistory();
    }
    if (!keylessCountMismatch || singleStatementAffectedRows !== 0) applyDirtyRowsToResult(snapshot);
    options.onResultPayloadMutated?.();
    let savedRowsRefreshed = false;
    if (!keylessCountMismatch && !joinedWriteTargets.value?.length && !txnSessionId && !shouldReloadAfterSave && snapshot.dirtyRows.size > 0 && options.refreshSavedRows) {
      try {
        savedRowsRefreshed = await options.refreshSavedRows({
          isCurrent,
          dirtyRows: snapshot.dirtyRows,
          columns: result.value.columns,
          rows: result.value.rows,
        });
      } catch (error) {
        console.warn("[DBX] failed to refresh saved data grid rows", error);
      }
    }
    if (stopIfReplaced()) return;
    snapshot.newRowRefs.forEach((row) => savingNewRows.delete(row));
    clearSavedPendingChanges(snapshot);
    if (!hasPendingChanges.value) exitTransaction();
    clearPendingChangeHistory();
    // Notify before reload can replace the rows and clear their error state.
    if (deleteConflict) options.onSaveConflict?.(deleteConflict);
    if (keylessCountMismatch) options.onSaveConflict?.(i18n.global.t("grid.keylessUpdateCount", { count: singleStatementAffectedRows }));
    reloadWhenClean(shouldReloadAfterSqlSave && !savedRowsRefreshed, () => reloadAfterSave(saveRecord));
    // Settle first: a queued quick-entry auto-save must start after this save,
    // not be swallowed by the still-running registry record (#13226).
    onPendingSaveSettled(snapshot, true, saveRecord);
    await finishSaveChanges(snapshot);
    // These deletes reached a terminal result. Refresh and report the mismatch
    // instead of leaving a missing ROWID queued for an impossible retry.
    if (deleteConflict && isCurrent()) saveError.value = deleteConflict;
  }

  // Replacing the rows now would discard edits made during the write. Keep
  // the reload owed even if the next save can refresh just its own rows.
  function reloadWhenClean(requested: boolean, reload: () => void) {
    if (!requested && !deferredReload) return;
    deferredReload = hasPendingChanges.value;
    if (!deferredReload) reload();
  }

  async function recordSavedRevertHistory(batch: DataGridSavedBatchRecord, elapsed: number, historyResult: { affectedRows?: number; success?: boolean; error?: string } = {}) {
    if (!batch.connectionId) return;
    const connName = connectionStore.getConfig(batch.connectionId)?.name || "";
    const success = historyResult.success ?? true;
    await historyStore.add({
      connection_id: batch.connectionId,
      connection_name: connName,
      database: batch.database ?? "",
      sql: batch.rollbackStatements.join("\n"),
      execution_time_ms: elapsed,
      success,
      error: success ? undefined : historyResult.error,
      activity_kind: "data_change",
      operation: "ROLLBACK",
      target: batch.tableLabel,
      affected_rows: success ? (historyResult.affectedRows ?? batch.expectedAffectedRows ?? batch.rollbackStatements.length) : undefined,
      details_json: JSON.stringify({
        reverted_saved_batch_id: batch.id,
        updates: batch.updates,
        inserts: batch.inserts,
        deletes: batch.deletes,
        statement_count: batch.rollbackStatements.length,
        error: success ? undefined : historyResult.error,
      }),
    });
  }

  async function mysqlRevertBlockReason(statements: string[], execute: (sql: string) => ReturnType<typeof api.executeInManualTransaction>, needsSavepoint: boolean) {
    const unsupported = i18n.global.t(dataGridSavedRevertReasonKey("unsupported_engine"));
    const checked = new Set<string>();
    for (const sql of statements) {
      // 联表还原可能涉及多个库。只解析生成语句的表名部分，避免扫描大字段的值。
      const tokens = tokenizeSqlSemantic(sql.slice(0, 512), "mysql", { mysqlBackslashEscape: true });
      const update = sql.startsWith("UPDATE ");
      const target = readQualifiedName(tokens, update ? 1 : 2);
      if (!target?.name || target.database !== undefined) return unsupported;
      const next = tokens[target.nextIndex]?.text;
      const validTarget = (update && next === "SET") || (sql.startsWith("DELETE FROM ") && next === "WHERE") || (sql.startsWith("INSERT INTO ") && (next === "(" || next === "VALUES"));
      if (!validTarget) return unsupported;
      const table = target.schema === undefined ? quoteMysqlTableIdentifier(target.name) : `${quoteMysqlTableIdentifier(target.schema)}.${quoteMysqlTableIdentifier(target.name)}`;
      if (checked.has(table)) continue;

      // 在写入会话中解析默认库，并通过零行引用持有目标表的元数据锁，防止检查后切换引擎。
      const query = [
        "SELECT t.ENGINE, e.TRANSACTIONS, e.SAVEPOINTS FROM information_schema.TABLES t",
        "LEFT JOIN information_schema.ENGINES e ON e.ENGINE = t.ENGINE AND e.SUPPORT IN ('YES', 'DEFAULT')",
        `LEFT JOIN (SELECT 1 FROM ${table} LIMIT 0) AS dbx_target ON FALSE`,
        `WHERE t.TABLE_SCHEMA = ${target.schema === undefined ? "DATABASE()" : mysqlUtf8Literal(target.schema)} AND t.TABLE_NAME = ${mysqlUtf8Literal(target.name)}`,
      ].join(" ");
      try {
        const results = await execute(query);
        const result = results.length === 1 ? results[0] : undefined;
        const [engine, transactions, savepoints] = result?.rows?.length === 1 ? result.rows[0]! : [];
        if (result?.execution_error || !engine || transactions !== "YES" || (needsSavepoint && savepoints !== "YES")) {
          return `${unsupported} (${table}, ENGINE=${engine || "?"}, TRANSACTIONS=${transactions ?? "?"}${needsSavepoint ? `, SAVEPOINTS=${savepoints ?? "?"}` : ""})`;
        }
        // 同名临时表会遮住永久表，但 information_schema 仍只返回永久表的引擎。
        const [definition] = await execute(`SHOW CREATE TABLE ${table}`);
        if (definition?.execution_error || !String(definition?.rows?.[0]?.[1]).startsWith("CREATE TABLE ")) return `${unsupported} (${table})`;
      } catch (error) {
        return `${unsupported} (${table})\n${i18n.global.t("structureEditor.mysqlTableEngineLoadFailed", { message: normalizeDataGridSaveError("mysql", error) })}`;
      }
      checked.add(table);
    }
  }

  async function executeMysqlSavedRevert(batch: DataGridSavedBatchRecord, txnSessionId: string | undefined, canExecute: () => boolean) {
    const db = database.value ?? "";
    const session = txnSessionId || (await api.beginManualTransaction(connectionId.value!, db, batch.executionSchema));
    if (!session) throw new Error("Manual transaction session was not initialized");
    const execute = (sql: string) => api.executeInManualTransaction(session, sql, db, batch.executionSchema);
    const reason = await mysqlRevertBlockReason(batch.rollbackStatements, execute, !!txnSessionId);
    if (reason || !canExecute()) {
      if (!txnSessionId) await api.rollbackManualTransaction(session).catch((error) => console.warn("[DBX] failed to roll back data grid revert", error));
      return reason && canExecute() ? { reason } : undefined;
    }
    // 用户的手动事务可能已有其他修改，撤销冲突时只回退本次操作。
    const savepoint = txnSessionId ? `dbx_revert_${uuid().replaceAll("-", "")}` : undefined;
    if (savepoint) await execute(`SAVEPOINT ${savepoint}`);
    const rollback = async () => {
      if (savepoint) {
        await execute(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        await execute(`RELEASE SAVEPOINT ${savepoint}`);
      } else {
        await api.rollbackManualTransaction(session);
      }
    };
    const expected = batch.expectedAffectedRows ?? batch.rollbackStatements.length;
    let affected = 0;
    let conflict: { actual: number | undefined; expected: number } | undefined;
    try {
      if (savepoint && canExecute()) options.onManualTransactionMutation?.();
      for (const sql of batch.rollbackStatements) {
        if (!canExecute()) break;
        // 仅恢复删除行的 INSERT 可能合并多行。分批时只统计顶层分隔符，忽略值中的逗号。
        let rows = 1;
        if (expected > batch.rollbackStatements.length && sql.startsWith("INSERT INTO ")) {
          rows = batch.rollbackStatements.length === 1 ? expected : 1 + tokenizeSqlSemantic(sql, "mysql", { mysqlBackslashEscape: true }).filter((token) => token.depth === 0 && token.text === ",").length;
        }
        const results = await execute(sql);
        const count = results.length === 1 ? results[0]?.affected_rows : undefined;
        if (count !== rows) {
          conflict = { actual: count, expected: rows };
          break;
        }
        affected += count;
      }
      if (!conflict && canExecute() && affected === expected) {
        if (savepoint) await execute(`RELEASE SAVEPOINT ${savepoint}`);
        else await api.commitManualTransaction(session);
        return { affected_rows: affected };
      }
    } catch (error) {
      // 后端遇到 SQL 错误可能已结束会话，保留原始执行错误。
      await rollback().catch((rollbackError) => console.warn("[DBX] failed to roll back data grid revert", rollbackError));
      throw error;
    }
    await rollback();
    if (!canExecute()) return undefined;
    return { conflict: conflict ?? { actual: affected, expected } };
  }

  async function revertSavedChange(batchId?: string): Promise<DataGridRevertSavedChangeResult> {
    if (!editable.value || isSaving.value || isRevertingSavedChange.value) {
      return { status: "blocked", reason: "" };
    }
    if (hasPendingRevertEdits.value) {
      const reason = i18n.global.t("grid.revertSavedPendingChangesFirst");
      saveError.value = reason;
      return { status: "blocked", reason };
    }
    const batch = batchId ? savedRevertHistory.value.find((candidate) => candidate.id === batchId) : latestSavedBatch.value;
    if (!batch) {
      return { status: "blocked", reason: "" };
    }
    if (!canRevertDataGridSavedBatch(batch)) {
      const reason = i18n.global.t(dataGridSavedRevertReasonKey(batch.unavailableReason ?? "no_rollback_sql"));
      saveError.value = reason;
      return { status: "blocked", reason };
    }
    const connection = connectionStore.getConfig(connectionId.value ?? "");
    if (mysqlDataCharsetEnabled(connection)) {
      return { status: "blocked", reason: "" };
    }

    const ownsResult = captureSaveOwner();
    const historyKey = currentSavedHistoryKey();
    const version = pendingChangesVersion.value;
    // 确认框、权限检查和预检查询期间，用户可能已切换结果或开始下一次编辑。
    const isCurrent = () => ownsResult() && historyKey === currentSavedHistoryKey() && batch.scopeKey === currentSavedRevertScopeKey.value;
    const canExecute = () => isCurrent() && !!editable.value && !isSaving.value && !hasPendingRevertEdits.value && pendingChangesVersion.value === version && savedRevertHistory.value.some((item) => item.id === batch.id);
    const rollbackSql = batch.rollbackStatements.join("\n");
    const confirmRevert = options.confirmRevertSavedChange?.value;
    if (confirmRevert) {
      const confirmed = await confirmRevert({ batch });
      if (!confirmed || !canExecute()) return { status: "cancelled" };
    }

    if (connection?.read_only) {
      if (!(await ensureReadOnlyWriteAccess({ connection, sql: rollbackSql, source: i18n.global.t("readOnlyUnlock.sourceDataEditor"), treatAsMutation: true }))) {
        return { status: "cancelled" };
      }
    }

    const productionAssessment = assessProductionSql(batch.rollbackStatements.join(";\n"), connection, database.value);
    if (productionAssessment.active && productionAssessment.isMutation) {
      const confirmed = await productionSafetyStore.requestConfirmation({
        sql: rollbackSql,
        connectionName: connection?.name,
        database: database.value,
        productionDatabases: productionAssessment.databases,
        source: i18n.global.t("readOnlyUnlock.sourceDataEditor"),
      });
      if (!confirmed) return { status: "cancelled" };
    }

    if (!canExecute() || isRevertingSavedChange.value) {
      return { status: "cancelled" };
    }

    saveError.value = "";
    isRevertingSavedChange.value = true;
    const startedAt = Date.now();
    try {
      let txnSessionId = manualTransactionSessionId.value;
      if (options.ensureManualTransactionSession?.value && hasBackendSaveTarget.value) {
        txnSessionId = await options.ensureManualTransactionSession.value();
        if (!txnSessionId) throw new Error("Manual transaction session was not initialized");
      }

      if (!canExecute()) return { status: "cancelled" };
      if (batch.rollbackGuards.length > 0) {
        const guardError = await verifyKeylessGuards(canExecute, batch.rollbackGuards, batch.executionSchema, txnSessionId);
        if (!canExecute()) return { status: "cancelled" };
        if (guardError) {
          saveError.value = guardError;
          options.onSaveConflict?.(guardError);
          try {
            await recordSavedRevertHistory(batch, Date.now() - startedAt, { success: false, error: guardError });
          } catch (historyError) {
            console.warn("[DBX] failed to record data grid revert history", historyError);
          }
          return { status: "conflict", message: guardError };
        }
      }

      let apiResult: { affected_rows?: number } | undefined;
      let conflict: { actual: number | undefined; expected: number } | undefined;
      if (transactionDatabaseType.value === "mysql" && hasBackendSaveTarget.value) {
        const result = await executeMysqlSavedRevert(batch, txnSessionId, canExecute);
        if (!result) return { status: "cancelled" };
        if (result.reason !== undefined) {
          saveError.value = result.reason;
          return { status: "blocked", reason: result.reason };
        }
        if ("conflict" in result) conflict = result.conflict;
        else apiResult = result;
      } else if (txnSessionId && hasBackendSaveTarget.value) {
        options.onManualTransactionMutation?.();
        const results = batch.rollbackBoundStatements?.length
          ? await api.executeInManualTransaction(txnSessionId, batch.rollbackStatements.join(";\n"), database.value ?? "", batch.executionSchema, undefined, undefined, undefined, undefined, undefined, undefined, undefined, batch.rollbackBoundStatements)
          : await api.executeInManualTransaction(txnSessionId, batch.rollbackStatements.join(";\n"), database.value ?? "", batch.executionSchema);
        apiResult = {
          affected_rows: results.reduce((total, item) => total + (item.affected_rows ?? 0), 0),
        };
      } else if (useTransaction.value && batch.rollbackStatements.length > 1 && hasBackendSaveTarget.value) {
        apiResult = batch.rollbackBoundStatements?.length
          ? await api.executeInTransaction(connectionId.value!, database.value ?? "", batch.rollbackStatements, batch.executionSchema, undefined, batch.rollbackBoundStatements)
          : await api.executeInTransaction(connectionId.value!, database.value ?? "", batch.rollbackStatements, batch.executionSchema);
      } else if (hasBackendSaveTarget.value) {
        apiResult = batch.rollbackBoundStatements?.length
          ? await api.executeBatch(connectionId.value!, database.value ?? "", batch.rollbackStatements, batch.executionSchema, undefined, undefined, batch.rollbackBoundStatements)
          : await api.executeBatch(connectionId.value!, database.value ?? "", batch.rollbackStatements, batch.executionSchema);
      } else if (onExecuteSql.value) {
        for (const sqlStmt of batch.rollbackStatements) {
          if (!isCurrent()) return { status: "cancelled" };
          await onExecuteSql.value(sqlStmt);
        }
      } else {
        return { status: "cancelled" };
      }

      const actualAffectedRows = apiResult?.affected_rows;
      if (hasBackendSaveTarget.value && batch.expectedAffectedRows !== undefined && typeof actualAffectedRows === "number" && Number.isInteger(actualAffectedRows) && actualAffectedRows !== batch.expectedAffectedRows) {
        conflict = { actual: actualAffectedRows, expected: batch.expectedAffectedRows };
      }
      if (conflict) {
        const conflictMessage = i18n.global.t("grid.revertSavedConflictAffectedRows", {
          actual: conflict.actual ?? "?",
          expected: conflict.expected,
        });
        if (isCurrent()) {
          saveError.value = conflictMessage;
          options.onSaveConflict?.(conflictMessage);
        }
        try {
          await recordSavedRevertHistory(batch, Date.now() - startedAt, { success: false, error: conflictMessage });
        } catch (historyError) {
          console.warn("[DBX] failed to record data grid revert history", historyError);
        }
        if (isCurrent()) reloadWhenClean(true, reloadCurrentData);
        return { status: "conflict", message: conflictMessage };
      }

      try {
        await recordSavedRevertHistory(batch, Date.now() - startedAt, { affectedRows: actualAffectedRows });
      } catch (historyError) {
        console.warn("[DBX] failed to record data grid revert history", historyError);
      }

      removeDataGridSavedBatch(historyKey, batch.id);
      touchSavedRevertHistory();
      if (isCurrent()) reloadWhenClean(true, reloadCurrentData);
      return { status: "reverted", batch, affectedRows: actualAffectedRows };
    } catch (error: unknown) {
      const message = normalizeDataGridSaveError(databaseType.value, error);
      if (isCurrent()) saveError.value = message;
      try {
        await recordSavedRevertHistory(batch, Date.now() - startedAt, { success: false, error: message });
      } catch (historyError) {
        console.warn("[DBX] failed to record data grid revert history", historyError);
      }
      return { status: "error", message };
    } finally {
      isRevertingSavedChange.value = false;
    }
  }

  function discardChanges() {
    if (isConditionalUpdateActive.value) return;
    clearScrollSnapshotTimer();
    manualSaveRequired.value = false;
    dirtyRows.value = new Map();
    newRows.value = [];
    newRowMeta.value = [];
    deletedRows.value = new Set();
    quickEntryDraftRow.value = emptyDraftRow();
    queuedAutoSaveChanges.clear();
    editingCell.value = null;
    clearPendingChangeHistory();
    clearCachedPendingChanges(true);
    options.onChangesDiscarded?.();
    touchPendingChanges();
    exitTransaction();
    reloadWhenClean(false, reloadCurrentData);
  }

  // Pending changes reference rows by sourceIndex. Replacements (different WHERE,
  // sort, normal pagination, refresh) invalidate them; prefix-only appends do not.
  let previousResultRows = result.value.rows;
  watch(
    () => [result.value.rows, result.value.appended_from_row_count] as const,
    ([rows, appendedFromRowCount]) => {
      if (!dataGridRowsIdentityChanged(previousResultRows, rows, appendedFromRowCount)) {
        previousResultRows = rows;
        return;
      }
      previousResultRows = rows;
      resultRevision++;
      savingStructure.value = false;
      deferredReload = false;
      pendingAutoSaveRequested = false;
      pendingScrollRestore = undefined;
      clearTabSwitchScrollProvenance();
      discardChanges();
      clearCachedPendingChanges(false);
    },
  );

  function savePendingSnapshot(includeEditing = false, includeScroll = false) {
    const k = cacheKey?.value;
    if (!k) return;
    if (closedTabIdForCacheKey(k)) {
      pendingChangesCache.delete(k);
      return;
    }
    const scroll = includeScroll ? (readScrollPosition() ?? pendingScrollRestore) : undefined;
    if (includeScroll) pendingScrollRestore = scroll;
    const quickEntryDraftRowSnapshot = draftRowHasValue() ? [...quickEntryDraftRow.value] : undefined;
    const hasEditorDraft = includeEditing ? hasLivePendingEditorDraft() : false;
    if (dirtyRows.value.size === 0 && newRows.value.length === 0 && deletedRows.value.size === 0 && !quickEntryDraftRowSnapshot && !(includeEditing && editingCell.value) && !hasEditorDraft && !scroll) {
      pendingChangesCache.delete(k);
      return;
    }
    pendingChangesCache.set(k, {
      manualSaveRequired: manualSaveRequired.value,
      newRows: newRows.value.map((r) => [...r]),
      newRowMeta: cloneNewRowMeta(newRowMeta.value),
      quickEntryDraftRow: quickEntryDraftRowSnapshot,
      dirtyRows: new Map([...dirtyRows.value].map(([i, m]) => [i, new Map(m)])),
      deletedRows: new Set(deletedRows.value),
      editingCell: includeEditing && editingCell.value ? snapshotEditingCell(editingCell.value) : null,
      editValue: editValue.value,
      hasPendingEditorDraft: hasEditorDraft,
      transactionActive: transactionActive.value,
      scroll,
      scrollFromTabSwitch: scroll ? scrollSnapshotFromTabSwitch : false,
      // Only a snapshot that still carries pending changes is owned by the save.
      saving: isSaving.value && (newRows.value.length > 0 || dirtyRows.value.size > 0 || deletedRows.value.size > 0),
      columnCount: result.value.columns.length,
      rowCount: result.value.rows.length,
    });
  }

  function restorePendingSnapshotFocus() {
    suppressNextBlurCommit = false;
    if (editingCell.value) focusEditInput(true);
    applyScrollPosition(pendingScrollRestore);
  }

  function onBeforeTabSwitch(event?: Event) {
    if (!componentActive) return;
    const detail = (event as CustomEvent<{ tabId?: string; fromTabId?: string }> | undefined)?.detail;
    const key = cacheKey?.value;
    // Split editor groups keep several grids mounted at once and every one of them
    // receives this window event, so only the grid whose own tab is being left may
    // claim the scroll restore. A missing fromTabId falls through to "start at top".
    if (key && detail?.fromTabId && cacheKeyBelongsToTab(key, detail.fromTabId)) scrollSnapshotFromTabSwitch = true;
    // A save in flight already owns the changes it is writing; persisting them
    // here would bring them back after a remount (#13226).
    if (!isSaving.value) persistGridState();
    if (editingCell.value) suppressNextBlurCommit = true;
  }

  if (componentInstance && typeof window !== "undefined") {
    window.addEventListener(BEFORE_TAB_SWITCH_EVENT, onBeforeTabSwitch);
  }

  if (componentInstance) {
    const pendingChangesOwner = {};
    livePendingChanges.set(pendingChangesOwner, {
      cacheKey: () => cacheKey?.value,
      state: () => {
        if (isSaving.value) return "saving";
        return hasLivePendingGridChanges() || hasLivePendingEditorDraft() || draftRowHasValue() ? "pending" : undefined;
      },
    });
    onMounted(() => {
      componentActive = true;
      mounted = true;
      applyScrollPosition(pendingScrollRestore);
      claimPendingSave();
      adoptRunningSave();
    });
    onActivated(() => {
      componentActive = true;
      mounted = true;
      restorePendingSnapshotFocus();
      clearCachedPendingChangesIfClean();
      claimPendingSave();
      adoptRunningSave();
    });
    onDeactivated(() => {
      clearScrollSnapshotTimer();
      if (currentRecord) releasePendingSaveRecord(currentRecord);
      if (!isSaving.value) persistGridState();
      componentActive = false;
      mounted = false;
    });

    // Save pending changes before the component is destroyed so they can be
    // restored if a new DataGrid instance is created for the same tab
    // (e.g. after result eviction + reload).
    onBeforeUnmount(() => {
      clearScrollSnapshotTimer();
      livePendingChanges.delete(pendingChangesOwner);
      if (currentRecord) releasePendingSaveRecord(currentRecord);
      // Persist even mid-save: the snapshot is marked `saving`, so a grid that
      // returns after a failure still restores changes it can retry.
      persistGridState();
      mounted = false;
      if (typeof window !== "undefined") {
        window.removeEventListener(BEFORE_TAB_SWITCH_EVENT, onBeforeTabSwitch);
      }
    });
  }

  // --- SQL Preview for pending changes ---
  const previewStatements = ref<string[]>([]);
  const isPreviewLoading = ref(false);

  async function previewChanges(): Promise<string[]> {
    isPreviewLoading.value = true;
    previewStatements.value = [];
    previewValidationMessage.value = "";
    try {
      const snapshot = snapshotPendingSaveChanges();
      if (!hasPendingSaveChanges(snapshot)) return [];
      if (customSaveHandler?.value) {
        const preview = customSaveHandler.value.preview;
        if (preview) return await preview({ dirtyRows: snapshot.dirtyRows, newRows: snapshot.newRows, newRowMeta: snapshot.newRowMeta, deletedRows: snapshot.deletedRows, columns: result.value.columns, rows: result.value.rows });
        return [];
      }
      if (options.prepareSaveBaseline) await options.prepareSaveBaseline(snapshot);
      const stmtOptions = saveStatementOptions(snapshot);
      if (!stmtOptions) return [];
      const prepared = await prepareSaveStatements(stmtOptions);
      if (prepared?.validationError) {
        previewValidationMessage.value = prepared.validationError;
        return [];
      }
      const stmts = prepared?.statements ?? [];
      previewStatements.value = stmts;
      return stmts;
    } catch (e: any) {
      saveError.value = normalizeDataGridSaveError(databaseType.value, e);
      return [];
    } finally {
      isPreviewLoading.value = false;
    }
  }

  return {
    editingCell,
    editValue,
    scrollerRef,
    dirtyRows,
    newRows,
    newRowMeta,
    deletedRows,
    quickEntryDraftRow,
    quickEntryDraftRowId: DATA_GRID_QUICK_ENTRY_DRAFT_ROW_ID,
    dirtyRowCount,
    newRowCount,
    deletedRowCount,
    pendingChangesVersion,
    manualSaveRequired,
    stageCellReplacements,
    pendingChangeCount,
    hasPendingChanges,
    transactionActive,
    isSaving,
    saveError,
    previewValidationMessage,
    isConditionalUpdateActive,
    conditionalUpdateExecution,
    useTransaction,
    beginBatch,
    commitBatch,
    enterTransaction,
    exitTransaction,
    startEdit,
    commitEdit,
    commitEditAndMaybeAutoSave,
    commitEditFromBlur,
    applyCellValue,
    restoreCellValue,
    restoreCellValues,
    restoreRowChanges,
    cancelUntouchedPendingRow,
    cancelEdit,
    onEditKeydown,
    addRow,
    addRows,
    addRowsInBatches,
    availableInsertRows,
    appendPastedRowsToNewRow,
    appendPastedRowsAsNewRows,
    appendPastedRowsToNewRowInBatches,
    appendPastedRowsAsNewRowsInBatches,
    cloneRow,
    cloneRows,
    applyDeleteRows,
    applyDeleteRow,
    showDeleteRowConfirm,
    pendingDeleteRowIds,
    requestDeleteRow,
    requestDeleteRows,
    confirmDeleteRow,
    restoreRow,
    restoreRows,
    deleteSelectedRow,
    saveChanges,
    revertSavedChange,
    isRevertingSavedChange,
    savedRevertHistory,
    latestSavedBatch,
    canRevertSavedChange,
    revertSavedDisabledReason,
    executeConditionalUpdate,
    cancelConditionalUpdate,
    discardChanges,
    canUndoPendingChange,
    canRedoPendingChange,
    undoPendingChange,
    redoPendingChange,
    rowDataWithChanges,
    ensureQuickEntryDraftRow,
    draftRowHasValue,
    isSavingNewRow,
    coerceCellValue,
    canEditColumn,
    clonedColumnClearPredicate,
    resetGridVerticalScroll,
    getResetScrollAfterResult,
    clearResetScrollAfterResult,
    cleanupFrames,
    recordScrollPosition,
    previewStatements,
    isPreviewLoading,
    previewChanges,
    isUntouchedNewRow,
    savePendingSnapshot,
    // Exposed for tests: the window listener is only registered inside a component
    // instance, so specs drive the tab-switch path directly.
    onBeforeTabSwitch,
    restorePendingSnapshotFocus,
    adoptRunningSave,
    adoptedSave,
    adoptedSaveChangeCount,
    syncHeaderScroll: (headerRef: Ref<HTMLDivElement | undefined>) => (e: Event) => {
      if (headerRef.value) {
        headerRef.value.scrollLeft = (e.target as HTMLElement).scrollLeft;
      }
    },
  };
}

function describeDataGridChanges(snapshot: { newRows: unknown[]; dirtyRows: Map<unknown, unknown>; deletedRows: Set<unknown> }): string {
  const changes = [snapshot.newRows.length ? `INSERT: ${snapshot.newRows.length} row(s)` : "", snapshot.dirtyRows.size ? `UPDATE: ${snapshot.dirtyRows.size} row(s)` : "", snapshot.deletedRows.size ? `DELETE: ${snapshot.deletedRows.size} row(s)` : ""].filter(Boolean);
  return changes.join("\n") || "DATA GRID WRITE";
}
