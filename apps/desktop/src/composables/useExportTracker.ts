import { reactive, computed, watch } from "vue";
import * as api from "@/lib/backend/api";
import { isTerminalTransferProgress } from "@/lib/backend/transferProgress";
import { runTableTransfer, type GroupProgress } from "@/lib/backend/parallelTableTransfer";
import { uuid } from "@/lib/common/utils";
import { formatQueryDuration } from "@/lib/format/duration";
import { autoRevealExportedPathIfConfigured } from "@/lib/export/exportPath";
import { releaseManualExport, submitManualExport, type ManualExportMode } from "@/lib/export/manualExportQueue";
import { acceptOraclePackageTransferApproval, acceptOraclePackageTransferPreflight, acceptOracleRoutineDeploymentOperation, type OracleRoutineDeployment } from "@/lib/schema/oracleRoutineDeploy";
import { loadPersistedExportTasks, savePersistedExportTasks } from "@/lib/export/exportTaskPersistence";

export type BackgroundTaskKind = "table-export" | "table-copy" | "database-export" | "data-dictionary" | "sql-file" | "data-transfer" | "data-generation" | "multi-db-execution" | "schema-diff" | "data-compare";
export type BackgroundTaskStatus = "Queued" | "Unknown" | "PreparingSnapshot" | "Running" | "Writing" | "Cancelling" | "Done" | "Error" | "Cancelled";
export type DatabaseExportSource = "manual" | "scheduled";

export interface DataTransferFailure {
  table: string;
  error: string;
  truncated?: boolean;
}

export interface SqlFileFailure {
  statementIndex: number;
  statementSummary: string;
  error: string;
  fileIndex?: number;
  fileName?: string;
  truncated?: boolean;
}

export interface SqlFileFailureContext {
  fileIndex?: number;
  fileName?: string;
}

export interface DataTransferTaskOptions {
  tableConcurrency?: number;
  sourceSnapshotWarning?: boolean;
  onStarted?: () => void;
  onDone?: () => void | Promise<void>;
  onOpen?: () => void;
  openTask?: (taskId: string) => void;
  onRemove?: () => void;
  oracleRoutineDeployment?: OracleRoutineDeployment;
  formatOverlapError?: (tables: string[]) => string;
}

export interface ExportTask {
  exportId: string;
  kind: BackgroundTaskKind;
  tableName: string;
  format: string;
  filePath: string;
  rowsExported: number;
  totalRows: number | null;
  status: BackgroundTaskStatus;
  errorMessage: string | null;
  /**
   * 任务执行日志（#13281）：目前只有数据传输任务在写入，记录逐表开始/失败与
   * 终态摘要，供进度对话框的「执行日志」区展示。按时间正序追加，超上限丢头部。
   */
  logLines?: BackgroundTaskLogLine[];
  dataTransferRequest?: api.TransferRequest;
  dataTransferLabel?: string;
  dataTransferOptions?: DataTransferTaskOptions;
  databaseExportSource?: DatabaseExportSource;
  webQueryResultDownloadGeneration?: string;
  currentObject?: string;
  preparing?: boolean;
  objectIndex?: number;
  totalObjects?: number;
  overallPercent?: number;
  statementIndex?: number;
  successCount?: number;
  failureCount?: number;
  affectedRows?: number;
  elapsedMs?: number;
  bytesRead?: number;
  totalBytes?: number;
  sqlFilePhase?: api.SqlFileProgress["phase"];
  startedAt?: number;
  finishedAt?: number;
  statementSummary?: string;
  tableIndex?: number;
  totalTables?: number;
  currentTable?: string;
  targetConnectionId?: string;
  targetCatalog?: string;
  targetDatabase?: string;
  targetSchema?: string;
  targetTables?: string[];
  transferFailures?: DataTransferFailure[];
  transferFailuresOmitted?: number;
  oracleRoutineDeployment?: OracleRoutineDeployment;
  sqlFileFailures?: SqlFileFailure[];
  sqlFileFailuresOmitted?: number;
  multiDbSourceTabId?: string;
  multiDbTotal?: number;
  multiDbCompleted?: number;
  multiDbSuccessCount?: number;
  multiDbFailureCount?: number;
  multiDbSkippedCount?: number;
  multiDbNotExecutedCount?: number;
  currentTarget?: { connectionId: string; catalog?: string; database: string; schema?: string };
  comparePhase?: string;
  compareCurrent?: number;
  compareTotal?: number;
  compareCurrentObject?: string;
  compareResultCount?: number;
  compareSameCount?: number;
  compareDifferentCount?: number;
  compareFailedCount?: number;
  compareAddedCount?: number;
  compareRemovedCount?: number;
  compareModifiedCount?: number;
  dictionaryPhase?: "preparing" | "collecting" | "generating" | "saving";
  dictionaryCompleted?: number;
  dictionaryTotal?: number;
  dictionaryCurrent?: string;
  dictionaryWarnings?: number;
  dictionaryProgressKnown?: boolean;
  canCancel?: boolean;
  canRemove?: boolean;
  canRecoverCancellation?: boolean;
  /** Restored from the previous session's snapshot (#14696); no live handle exists. */
  restored?: boolean;
  manualExportRootId?: string;
  removed?: boolean;
  copyPhase?: "preparing" | "structure" | "data" | "refreshing" | "cancelling" | "succeeded" | "failed" | "cancelled" | "unknown";
  onOpen?: () => void;
  onRemove?: () => void;
}

export interface CompareTaskProgress {
  status: Extract<BackgroundTaskStatus, "Running" | "Done" | "Error" | "Cancelled">;
  comparePhase?: string;
  compareCurrent?: number;
  compareTotal?: number;
  compareCurrentObject?: string;
  compareResultCount?: number;
  compareSameCount?: number;
  compareDifferentCount?: number;
  compareFailedCount?: number;
  compareAddedCount?: number;
  compareRemovedCount?: number;
  compareModifiedCount?: number;
  errorMessage?: string | null;
}

export interface MultiDbExecutionTaskProgress {
  sourceTabId: string;
  total: number;
  completed: number;
  successCount: number;
  failureCount: number;
  skippedCount: number;
  notExecutedCount: number;
  status: "running" | "completed" | "cancelled";
  startedAt: number;
  finishedAt?: number;
  elapsedMs?: number;
  currentTarget?: { connectionId: string; catalog?: string; database: string; schema?: string };
  errorMessage?: string;
}

export interface DataGenerationTaskProgress {
  status: BackgroundTaskStatus;
  tableIndex: number;
  totalTables: number;
  currentTable: string;
  rowsGenerated: number;
  totalRows: number;
  errorMessage?: string | null;
}

export const MAX_TRANSFER_FAILURE_DETAILS = 100;
export const MAX_TRANSFER_FAILURE_DETAIL_BYTES = 128 * 1024;
export const MAX_TRANSFER_FAILURE_ERROR_BYTES = 8 * 1024;
export const MAX_SQL_FILE_FAILURE_DETAILS = 500;
export const MAX_SQL_FILE_FAILURE_DETAIL_BYTES = 2 * 1024 * 1024;
export const MAX_SQL_FILE_FAILURE_ERROR_BYTES = 8 * 1024;
export const MAX_SQL_FILE_FAILURE_SUMMARY_BYTES = 2 * 1024;
const MAX_SQL_FILE_FAILURE_NAME_BYTES = 1024;
const MAX_TRACKED_OMITTED_FAILURES = 4096;

/** 任务日志行的上限：传输上千张表的长任务不会撑爆内存，超出时丢弃最早的行。 */
export const MAX_TASK_LOG_LINES = 500;

export type BackgroundTaskLogLevel = "info" | "error" | "success";

/**
 * 任务日志行：文案不在写入时拼死，而是存 i18n key + 参数，由展示端按当前
 * 界面语言渲染（切语言后历史日志随之变化，与对话框其余文案保持一致）。
 */
export interface BackgroundTaskLogLine {
  /** 事件发生的毫秒时间戳，展示端格式化为 HH:mm:ss。 */
  at: number;
  /** i18n key（如 transfer.log.tableStarted）。 */
  key: string;
  /** i18n 插值参数；total 等数值在写入端已做兜底，保证渲染端无需判空。 */
  params?: Record<string, string | number>;
  level: BackgroundTaskLogLevel;
}

/** 向任务追加一条日志；超上限时丢弃最早一条。task 未必开启日志（可选字段）。 */
export function appendTaskLogLine(task: ExportTask, key: string, level: BackgroundTaskLogLevel, params?: Record<string, string | number>) {
  const lines = task.logLines ?? (task.logLines = []);
  lines.push({ at: Date.now(), key, level, ...(params ? { params } : {}) });
  if (lines.length > MAX_TASK_LOG_LINES) lines.splice(0, lines.length - MAX_TASK_LOG_LINES);
}

interface TransferFailureState {
  indexes: Map<string, number>;
  retainedBytes: number;
  omittedHashes: Set<number>;
  localOmittedCount: number;
  replayOmittedCount: number;
}

interface SqlFileFailureState {
  indexes: Map<string, number>;
  retainedBytes: number;
  omittedKeys: Set<string>;
  omittedCount: number;
}

const taskMap = reactive<Map<string, ExportTask>>(new Map());
const activeTransferRuns = new Set<string>();
const packageTransferConfirmations = new WeakMap<ExportTask, api.OraclePackageTransferRequest>();
const taskCancelHandlers = new Map<string, () => void | Promise<void>>();
const manualExportRuns = new Map<string, { task: ExportTask; timer?: ReturnType<typeof setTimeout> }>();

function clearCancellationRecovery(exportId: string) {
  const run = manualExportRuns.get(exportId);
  if (run?.timer) clearTimeout(run.timer);
  if (run) run.timer = undefined;
  for (const task of taskMap.values()) {
    if (task.manualExportRootId === exportId) task.canRecoverCancellation = false;
  }
}
const transferFailureStates = new Map<string, TransferFailureState>();
const sqlFileFailureStates = new Map<string, SqlFileFailureState>();
const textEncoder = new TextEncoder();

let exportTaskPersistenceStarted = false;
let exportTaskPersistQueued = false;

/**
 * Coalesce the burst of progress updates produced by one IPC tick into a single
 * write, without owning a timer: the export progress popover asserts on the
 * number of pending timers, and a long-lived debounce timer would both leak
 * into those assertions and keep running after the last task finished.
 */
function scheduleExportTaskPersist() {
  if (exportTaskPersistQueued) return;
  exportTaskPersistQueued = true;
  queueMicrotask(() => {
    exportTaskPersistQueued = false;
    void savePersistedExportTasks([...taskMap.values()]);
  });
}

function ensureExportTaskPersistence() {
  if (exportTaskPersistenceStarted) return;
  exportTaskPersistenceStarted = true;
  watch(taskMap, scheduleExportTaskPersist, { deep: true });
}

/**
 * Restore the background tasks left behind by the previous session (#14696).
 * Tasks that were running when the page went away come back as `Unknown` with
 * their execution log, because the reload has no handle on the original run.
 */
export async function restoreExportTasksFromStorage(): Promise<void> {
  ensureExportTaskPersistence();
  const restored = await loadPersistedExportTasks();
  let changed = false;
  for (const task of restored) {
    if (taskMap.has(task.exportId)) continue;
    taskMap.set(task.exportId, task);
    changed = true;
  }
  if (changed) scheduleExportTaskPersist();
}

function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).length;
}

function truncateUtf8(value: string, maxBytes: number): { value: string; bytes: number; truncated: boolean } {
  const encodedBytes = utf8ByteLength(value);
  if (encodedBytes <= maxBytes) return { value, bytes: encodedBytes, truncated: false };

  let result = "";
  let bytes = 0;
  for (const character of value) {
    const characterBytes = utf8ByteLength(character);
    if (bytes + characterBytes > maxBytes) break;
    result += character;
    bytes += characterBytes;
  }
  return { value: result, bytes, truncated: true };
}

function failureTableHash(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function getTransferFailureState(task: ExportTask): TransferFailureState {
  let state = transferFailureStates.get(task.exportId);
  if (state) return state;

  const failures = task.transferFailures ?? [];
  state = {
    indexes: new Map(failures.map((failure, index) => [failure.table, index])),
    retainedBytes: failures.reduce((total, failure) => total + utf8ByteLength(failure.table) + utf8ByteLength(failure.error), 0),
    omittedHashes: new Set(),
    localOmittedCount: task.transferFailuresOmitted ?? 0,
    replayOmittedCount: 0,
  };
  transferFailureStates.set(task.exportId, state);
  return state;
}

function syncTransferFailureOmittedCount(task: ExportTask, state: TransferFailureState) {
  task.transferFailuresOmitted = state.localOmittedCount + state.replayOmittedCount;
}

function recordOmittedTransferFailure(task: ExportTask, state: TransferFailureState, table: string) {
  const hash = failureTableHash(table);
  if (state.omittedHashes.has(hash)) return;
  if (state.omittedHashes.size >= MAX_TRACKED_OMITTED_FAILURES) return;
  state.omittedHashes.add(hash);
  state.localOmittedCount += 1;
  syncTransferFailureOmittedCount(task, state);
}

function recordTransferFailure(task: ExportTask, table: string, error: string) {
  task.transferFailures ??= [];
  const state = getTransferFailureState(task);
  const existingIndex = state.indexes.get(table);
  if (existingIndex !== undefined) {
    const existing = task.transferFailures[existingIndex];
    const previousErrorBytes = utf8ByteLength(existing.error);
    const availableBytes = Math.min(MAX_TRANSFER_FAILURE_ERROR_BYTES, MAX_TRANSFER_FAILURE_DETAIL_BYTES - (state.retainedBytes - previousErrorBytes));
    const nextError = truncateUtf8(error, Math.max(0, availableBytes));
    existing.error = nextError.value;
    if (nextError.truncated) existing.truncated = true;
    else delete existing.truncated;
    state.retainedBytes += nextError.bytes - previousErrorBytes;
    return;
  }

  const tableBytes = utf8ByteLength(table);
  const availableBytes = Math.min(MAX_TRANSFER_FAILURE_ERROR_BYTES, MAX_TRANSFER_FAILURE_DETAIL_BYTES - state.retainedBytes - tableBytes);
  if (task.transferFailures.length >= MAX_TRANSFER_FAILURE_DETAILS || availableBytes <= 0) {
    recordOmittedTransferFailure(task, state, table);
    return;
  }

  const retainedError = truncateUtf8(error, availableBytes);
  const failure: DataTransferFailure = { table, error: retainedError.value };
  if (retainedError.truncated) failure.truncated = true;
  state.indexes.set(table, task.transferFailures.length);
  state.retainedBytes += tableBytes + retainedError.bytes;
  task.transferFailures.push(failure);
}

function sqlFileFailureKey(statementIndex: number, fileIndex?: number): string {
  return `${fileIndex ?? -1}:${statementIndex}`;
}

function sqlFileFailureBytes(failure: SqlFileFailure): number {
  return utf8ByteLength(failure.statementSummary) + utf8ByteLength(failure.error) + utf8ByteLength(failure.fileName ?? "");
}

function getSqlFileFailureState(task: ExportTask): SqlFileFailureState {
  let state = sqlFileFailureStates.get(task.exportId);
  if (state) return state;

  const failures = task.sqlFileFailures ?? [];
  state = {
    indexes: new Map(failures.map((failure, index) => [sqlFileFailureKey(failure.statementIndex, failure.fileIndex), index])),
    retainedBytes: failures.reduce((total, failure) => total + sqlFileFailureBytes(failure), 0),
    omittedKeys: new Set(),
    omittedCount: task.sqlFileFailuresOmitted ?? 0,
  };
  sqlFileFailureStates.set(task.exportId, state);
  return state;
}

function recordOmittedSqlFileFailure(task: ExportTask, state: SqlFileFailureState, key: string) {
  if (state.omittedKeys.has(key) || state.omittedKeys.size >= MAX_TRACKED_OMITTED_FAILURES) return;
  state.omittedKeys.add(key);
  state.omittedCount += 1;
  task.sqlFileFailuresOmitted = state.omittedCount;
}

function buildSqlFileFailure(progress: api.SqlFileProgress, context?: SqlFileFailureContext, availableBytes = MAX_SQL_FILE_FAILURE_DETAIL_BYTES): SqlFileFailure | null {
  const retainedName = truncateUtf8(context?.fileName ?? progress.fileName ?? "", MAX_SQL_FILE_FAILURE_NAME_BYTES);
  const retainedSummary = truncateUtf8(progress.statementSummary, MAX_SQL_FILE_FAILURE_SUMMARY_BYTES);
  const fixedBytes = retainedName.bytes + retainedSummary.bytes;
  if (fixedBytes >= availableBytes) return null;

  const retainedError = truncateUtf8(progress.error ?? "", Math.min(MAX_SQL_FILE_FAILURE_ERROR_BYTES, availableBytes - fixedBytes));
  const failure: SqlFileFailure = {
    statementIndex: progress.statementIndex,
    statementSummary: retainedSummary.value,
    error: retainedError.value,
  };
  const fileIndex = context?.fileIndex ?? progress.fileIndex;
  if (fileIndex !== undefined) failure.fileIndex = fileIndex;
  if (retainedName.value) failure.fileName = retainedName.value;
  if (retainedName.truncated || retainedSummary.truncated || retainedError.truncated) failure.truncated = true;
  return failure;
}

function recordSqlFileFailure(task: ExportTask, progress: api.SqlFileProgress, context?: SqlFileFailureContext) {
  if (progress.status !== "statementFailed" || !progress.error) return;
  task.sqlFileFailures ??= [];
  const state = getSqlFileFailureState(task);
  const fileIndex = context?.fileIndex ?? progress.fileIndex;
  const key = sqlFileFailureKey(progress.statementIndex, fileIndex);
  const existingIndex = state.indexes.get(key);
  const previousBytes = existingIndex === undefined ? 0 : sqlFileFailureBytes(task.sqlFileFailures[existingIndex]!);
  const availableBytes = MAX_SQL_FILE_FAILURE_DETAIL_BYTES - state.retainedBytes + previousBytes;
  const failure = buildSqlFileFailure(progress, context, availableBytes);

  if (!failure || (existingIndex === undefined && task.sqlFileFailures.length >= MAX_SQL_FILE_FAILURE_DETAILS)) {
    recordOmittedSqlFileFailure(task, state, key);
    return;
  }

  if (existingIndex !== undefined) {
    task.sqlFileFailures[existingIndex] = failure;
    state.retainedBytes += sqlFileFailureBytes(failure) - previousBytes;
    return;
  }

  state.indexes.set(key, task.sqlFileFailures.length);
  state.retainedBytes += sqlFileFailureBytes(failure);
  task.sqlFileFailures.push(failure);
}

function normalizeExportStatus(status: string): BackgroundTaskStatus {
  if (status === "PreparingSnapshot" || status === "Writing" || status === "Done" || status === "Error" || status === "Cancelled") return status;
  return "Running";
}

function normalizeSqlFileStatus(status: api.SqlFileStatus): BackgroundTaskStatus {
  if (status === "done") return "Done";
  if (status === "error") return "Error";
  if (status === "cancelled") return "Cancelled";
  return "Running";
}

function normalizeTransferStatus(status: api.TransferProgress["status"], terminal: boolean): BackgroundTaskStatus {
  if (status === "done") return "Done";
  if (status === "error") return terminal ? "Error" : "Running";
  if (status === "cancelled") return "Cancelled";
  return "Running";
}

export function dataTransferTableNumber(task: ExportTask): number {
  const total = task.totalTables ?? 0;
  if (task.status === "Done") return total;
  return Math.min(total, (task.tableIndex ?? 0) + (task.currentTable ? 1 : 0));
}

function finishDataTransferTask(task: ExportTask) {
  // Preserve the first terminal timestamp so later completion events cannot change the displayed duration.
  task.finishedAt ??= Date.now();
  // 终态摘要只记一次：terminal progress 可能重复到达，用 finishedAt 已在前面固定的
  // 特性无法区分，改由调用方 status 判定后写日志；这里以 logLines 末尾是否已是同
  // key 的终态行做幂等保护，避免重复完成事件刷出多条摘要。
  const lines = task.logLines;
  const last = lines && lines.length > 0 ? lines[lines.length - 1] : undefined;
  if (last?.key === "transfer.log.completed" || last?.key === "transfer.log.failed" || last?.key === "transfer.log.cancelled") return;
  if (task.status === "Done") {
    appendTaskLogLine(task, "transfer.log.completed", "success", { total: task.totalTables ?? 0, failed: task.transferFailures?.length ?? 0 });
  } else if (task.status === "Cancelled") {
    appendTaskLogLine(task, "transfer.log.cancelled", "info", { index: dataTransferTableNumber(task), total: task.totalTables ?? 0 });
  } else if (task.status === "Error") {
    appendTaskLogLine(task, "transfer.log.failed", "error", { error: task.errorMessage || "" });
  }
}

function finishExportTask(task: ExportTask) {
  task.finishedAt ??= Date.now();
  if (task.status === "Done" && (task.kind === "table-export" || task.kind === "database-export" || task.kind === "data-dictionary") && task.databaseExportSource !== "scheduled" && task.filePath) {
    void autoRevealExportedPathIfConfigured(task.filePath);
  }
}

export function canReexecuteDataTransferTask(task: ExportTask): boolean {
  return task.kind === "data-transfer" && Boolean(task.dataTransferRequest) && (task.status === "Done" || task.status === "Error" || task.status === "Cancelled");
}

// Implementation lives in @/lib/format/duration (shared with the DataGrid
// footer / history elapsed hints); the data-transfer name is kept for the
// export/multi-db call sites.
export { formatQueryDuration as formatDataTransferDuration };

function targetTableName(table: string, nameCase: api.TransferTableNameCase): string {
  if (nameCase === "lower") return table.toLowerCase();
  if (nameCase === "upper") return table.toUpperCase();
  return table;
}

function findActiveOverlappingTransfer(request: api.TransferRequest): string[] {
  const requestedTables = new Set(request.tables.map((table) => targetTableName(table, request.targetTableNameCase)));
  for (const task of taskMap.values()) {
    if (task.exportId === request.transferId) continue;
    if (task.kind !== "data-transfer") continue;
    if (task.status !== "PreparingSnapshot" && task.status !== "Running" && task.status !== "Writing") continue;
    if (task.targetConnectionId !== request.targetConnectionId) continue;
    if ((task.targetCatalog ?? "") !== (request.targetCatalog ?? "")) continue;
    if (task.targetDatabase !== request.targetDatabase) continue;
    if (task.targetSchema !== request.targetSchema) continue;

    const overlappingTables = (task.targetTables ?? []).filter((table) => requestedTables.has(table));
    if (overlappingTables.length > 0) return overlappingTables;
  }
  return [];
}

export function useExportTracker() {
  ensureExportTaskPersistence();
  const tasks = computed(() => Array.from(taskMap.values()));

  // Restored tasks have no live handle: they must not count as active, or the
  // "tasks are running, wait before updating" guard would block app updates
  // forever after a crash (#14696).
  const activeCount = computed(() => tasks.value.filter((t) => !t.restored && (t.status === "Queued" || t.status === "Unknown" || t.status === "PreparingSnapshot" || t.status === "Running" || t.status === "Writing" || t.status === "Cancelling")).length);

  const hasActive = computed(() => activeCount.value > 0);

  function submitExportTask(task: ExportTask, mode: ManualExportMode, run: () => Promise<"settled" | "unknown">, onStateChange?: (task: ExportTask) => void) {
    task.manualExportRootId = task.exportId;
    let handle: ReturnType<typeof submitManualExport>;
    const cancelQueued = () => {
      handle.cancelQueued();
    };
    handle = submitManualExport({
      id: task.exportId,
      mode,
      run() {
        manualExportRuns.set(task.exportId, { task });
        const finish = () => {
          clearCancellationRecovery(task.exportId);
          manualExportRuns.delete(task.exportId);
        };
        try {
          const pending = run();
          void pending.then(finish, finish);
          return pending;
        } catch (error) {
          finish();
          throw error;
        }
      },
      onStateChange(state, error) {
        if (task.removed) return;
        if (state === "queued") {
          task.status = "Queued";
          task.startedAt = undefined;
          taskCancelHandlers.set(task.exportId, cancelQueued);
        } else if (state === "running") {
          if (taskCancelHandlers.get(task.exportId) === cancelQueued) taskCancelHandlers.delete(task.exportId);
          task.status = "Running";
          task.startedAt = Date.now();
        } else if (state === "cancelled") {
          task.status = "Cancelled";
          task.finishedAt = Date.now();
          taskCancelHandlers.delete(task.exportId);
        } else if (state === "unknown") {
          task.status = "Unknown";
          task.finishedAt = undefined;
          if (error !== undefined) task.errorMessage = error instanceof Error ? error.message : String(error);
        }
        onStateChange?.(task);
      },
    });
    return handle;
  }

  function addTask(tableName: string, format: string, filePath: string, exportId?: string): ExportTask {
    const id = exportId ?? uuid();
    const task = reactive<ExportTask>({
      exportId: id,
      kind: "table-export",
      tableName,
      format,
      filePath,
      rowsExported: 0,
      totalRows: null,
      status: "Running",
      errorMessage: null,
      startedAt: Date.now(),
    });
    taskMap.set(id, task);
    return task;
  }

  function addTableCopyTask(id: string, label: string, onOpen: () => void): ExportTask {
    const task = reactive<ExportTask>({
      exportId: id,
      kind: "table-copy",
      tableName: label,
      format: "",
      filePath: "",
      rowsExported: 0,
      totalRows: null,
      status: "Running",
      errorMessage: null,
      canCancel: true,
      canRemove: false,
      onOpen,
      startedAt: Date.now(),
    });
    taskMap.set(id, task);
    return task;
  }

  function addDatabaseExportTask(exportId: string, label: string, filePath: string, databaseExportSource: DatabaseExportSource = "manual"): ExportTask {
    const task = reactive<ExportTask>({
      exportId,
      kind: "database-export",
      tableName: label,
      format: "sql",
      filePath,
      rowsExported: 0,
      totalRows: null,
      status: "Running",
      errorMessage: null,
      databaseExportSource,
      currentObject: "",
      preparing: true,
      objectIndex: 0,
      totalObjects: 0,
      startedAt: Date.now(),
    });
    taskMap.set(exportId, task);
    return task;
  }

  function addDataDictionaryTask(exportId: string, label: string, total: number): ExportTask {
    const task = reactive<ExportTask>({
      exportId,
      kind: "data-dictionary",
      tableName: label,
      format: "pdf",
      filePath: "",
      rowsExported: 0,
      totalRows: null,
      status: "Running",
      errorMessage: null,
      dictionaryPhase: "preparing",
      dictionaryCompleted: 0,
      dictionaryTotal: total,
      dictionaryProgressKnown: false,
      canCancel: false,
      startedAt: Date.now(),
    });
    taskMap.set(exportId, task);
    return task;
  }

  function updateDataDictionaryTask(exportId: string, changes: Partial<ExportTask>): void {
    const task = taskMap.get(exportId);
    if (!task || task.kind !== "data-dictionary") return;
    Object.assign(task, changes);
    if (task.status === "Done" || task.status === "Error") finishExportTask(task);
  }

  function addSqlFileTask(executionId: string, fileName: string, filePath: string): ExportTask {
    sqlFileFailureStates.delete(executionId);
    const task = reactive<ExportTask>({
      exportId: executionId,
      kind: "sql-file",
      tableName: fileName,
      format: "sql",
      filePath,
      rowsExported: 0,
      totalRows: null,
      status: "Running",
      errorMessage: null,
      statementIndex: 0,
      successCount: 0,
      failureCount: 0,
      affectedRows: 0,
      elapsedMs: 0,
      statementSummary: "",
      sqlFileFailures: [],
      sqlFileFailuresOmitted: 0,
    });
    taskMap.set(executionId, task);
    return task;
  }

  function addDataTransferTask(transferId: string, label: string, totalTables: number): ExportTask {
    transferFailureStates.delete(transferId);
    const task = reactive<ExportTask>({
      exportId: transferId,
      kind: "data-transfer",
      tableName: label,
      format: "transfer",
      filePath: "",
      rowsExported: 0,
      totalRows: null,
      status: "Running",
      errorMessage: null,
      tableIndex: 0,
      totalTables,
      currentTable: "",
      startedAt: Date.now(),
      transferFailures: [],
      transferFailuresOmitted: 0,
    });
    taskMap.set(transferId, task);
    return task;
  }

  function addDataGenerationTask(executionId: string, label: string, totalRows: number, totalTables: number, onOpen?: () => void, onRemove?: () => void): ExportTask {
    const task = reactive<ExportTask>({
      exportId: executionId,
      kind: "data-generation",
      tableName: label,
      format: "generate",
      filePath: "",
      rowsExported: 0,
      totalRows,
      status: "Running",
      errorMessage: null,
      tableIndex: 0,
      totalTables,
      currentTable: "",
      canCancel: true,
      onOpen,
      onRemove,
      startedAt: Date.now(),
    });
    taskMap.set(executionId, task);
    return task;
  }

  function addCompareTask(kind: "schema-diff" | "data-compare", sessionId: string, label: string, onOpen?: () => void, onRemove?: () => void): ExportTask {
    const task = reactive<ExportTask>({
      exportId: sessionId,
      kind,
      tableName: label,
      format: "compare",
      filePath: "",
      rowsExported: 0,
      totalRows: null,
      status: "Running",
      errorMessage: null,
      compareCurrent: 0,
      compareTotal: 0,
      compareCurrentObject: "",
      canCancel: false,
      onOpen,
      onRemove,
      startedAt: Date.now(),
    });
    taskMap.set(sessionId, task);
    return task;
  }

  function addSchemaDiffTask(sessionId: string, label: string, onOpen?: () => void, onRemove?: () => void): ExportTask {
    return addCompareTask("schema-diff", sessionId, label, onOpen, onRemove);
  }

  function addDataCompareTask(sessionId: string, label: string, onOpen?: () => void, onRemove?: () => void): ExportTask {
    return addCompareTask("data-compare", sessionId, label, onOpen, onRemove);
  }

  function addMultiDbExecutionTask(batchId: string, label: string, sourceTabId: string, onOpen?: () => void): ExportTask {
    const task = reactive<ExportTask>({
      exportId: batchId,
      kind: "multi-db-execution",
      tableName: label,
      format: "sql",
      filePath: "",
      rowsExported: 0,
      totalRows: null,
      status: "Running",
      errorMessage: null,
      multiDbSourceTabId: sourceTabId,
      onOpen,
      startedAt: Date.now(),
    });
    taskMap.set(batchId, task);
    return task;
  }

  function updateMultiDbExecutionTask(batchId: string, progress: MultiDbExecutionTaskProgress): void {
    const task = taskMap.get(batchId);
    if (!task) return;
    task.multiDbSourceTabId = progress.sourceTabId;
    task.multiDbTotal = progress.total;
    task.multiDbCompleted = progress.completed;
    task.multiDbSuccessCount = progress.successCount;
    task.multiDbFailureCount = progress.failureCount;
    task.multiDbSkippedCount = progress.skippedCount;
    task.multiDbNotExecutedCount = progress.notExecutedCount;
    task.rowsExported = progress.completed;
    task.totalRows = progress.total;
    task.currentTarget = progress.currentTarget;
    task.errorMessage = progress.errorMessage ?? null;
    task.startedAt = progress.startedAt;
    task.finishedAt = progress.finishedAt;
    task.elapsedMs = progress.elapsedMs;
    if (progress.status === "running") task.status = "Running";
    else if (progress.status === "cancelled") task.status = "Cancelled";
    else task.status = progress.failureCount > 0 ? "Error" : "Done";
    if (task.status === "Done" || task.status === "Error" || task.status === "Cancelled") finishExportTask(task);
  }

  function executeTransferRun(task: ExportTask, request: api.TransferRequest, options: DataTransferTaskOptions): ExportTask {
    task.targetConnectionId = request.targetConnectionId;
    task.targetCatalog = request.targetCatalog;
    task.targetDatabase = request.targetDatabase;
    task.targetSchema = request.targetSchema;
    task.targetTables = request.tables.map((table) => targetTableName(table, request.targetTableNameCase));
    if (activeTransferRuns.has(request.transferId)) return task;
    task.onRemove = options.onRemove;
    task.oracleRoutineDeployment = options.oracleRoutineDeployment;
    if (request.oraclePackages?.pendingTables) packageTransferConfirmations.set(task, JSON.parse(JSON.stringify(request.oraclePackages)));
    else packageTransferConfirmations.delete(task);

    const overlappingTables = findActiveOverlappingTransfer(request);
    if (overlappingTables.length > 0) {
      task.status = "Error";
      const visibleTables = overlappingTables.slice(0, 5);
      task.errorMessage = options.formatOverlapError?.(visibleTables) ?? `Another data transfer is already running for target table(s): ${visibleTables.join(", ")}`;
      finishDataTransferTask(task);
      return task;
    }

    activeTransferRuns.add(request.transferId);
    if (task.oracleRoutineDeployment) task.oracleRoutineDeployment.executing = true;
    let terminalStatus: api.TransferProgress["status"] | null = null;
    let startAcknowledged = false;
    const acknowledgeStart = () => {
      if (startAcknowledged) return;
      startAcknowledged = true;
      options.onStarted?.();
    };

    void (async () => {
      try {
        await runTableTransfer(
          request,
          options.tableConcurrency ?? 1,
          { start: api.startTransfer, cancel: (id) => api.cancelTransfer(id), keys: (...args) => api.listForeignKeysForDatabase(...args), id: uuid },
          (cancel) => {
            taskCancelHandlers.set(request.transferId, async () => {
              markDataTransferTaskCancelling(request.transferId);
              try {
                await cancel();
              } catch (error) {
                restoreDataTransferTaskRunning(request.transferId);
                if (task.status === "Running") task.errorMessage = error instanceof Error ? error.message : String(error);
                throw error;
              }
            });
          },
          (progress) => {
            terminalStatus = isTerminalTransferProgress(progress) ? progress.status : terminalStatus;
            updateDataTransferTask(progress.transferId, progress);
          },
          acknowledgeStart,
        );

        if (terminalStatus === "done" && task.status === "Done") {
          await options.onDone?.();
        }
      } catch (e: any) {
        updateDataTransferTask(request.transferId, {
          transferId: request.transferId,
          table: task.currentTable || "",
          tableIndex: task.tableIndex ?? 0,
          totalTables: task.totalTables ?? request.tables.length,
          rowsTransferred: task.rowsExported,
          totalRows: task.totalRows,
          status: "error",
          error: e?.message || String(e),
          terminal: true,
        });
      } finally {
        if (task.oracleRoutineDeployment) {
          task.oracleRoutineDeployment.executing = false;
          if (task.oracleRoutineDeployment.plan) task.oracleRoutineDeployment.plan.ready = false;
        }
        taskCancelHandlers.delete(request.transferId);
        activeTransferRuns.delete(request.transferId);
      }
    })();

    return task;
  }

  function startDataTransferTask(request: api.TransferRequest, label: string, options: DataTransferTaskOptions = {}): ExportTask {
    const existingTask = taskMap.get(request.transferId);
    const task = existingTask ?? addDataTransferTask(request.transferId, label, request.tables.length);
    task.dataTransferRequest = {
      ...JSON.parse(JSON.stringify(request)),
      dropTargetConfirmed: false,
    };
    task.dataTransferLabel = label;
    task.dataTransferOptions = {
      ...options,
      oracleRoutineDeployment: undefined,
    };
    task.onOpen = () => (options.openTask ? options.openTask(task.exportId) : options.onOpen?.());
    task.startedAt ??= Date.now();
    return executeTransferRun(task, request, options);
  }

  function updateTableExportTask(exportId: string, progress: api.TableExportProgress) {
    const task = taskMap.get(exportId);
    if (!task) return;
    task.tableName = progress.tableName || task.tableName;
    task.rowsExported = progress.rowsExported;
    task.totalRows = progress.totalRows;
    const nextStatus = normalizeExportStatus(progress.status);
    task.status = task.status === "Cancelling" && (nextStatus === "PreparingSnapshot" || nextStatus === "Running" || nextStatus === "Writing") ? "Cancelling" : nextStatus;
    if (progress.status === "Done" && progress.webQueryResultDownloadGeneration) {
      task.webQueryResultDownloadGeneration = progress.webQueryResultDownloadGeneration;
    }
    task.errorMessage = progress.errorMessage || null;
    if (task.status === "Done" || task.status === "Error" || task.status === "Cancelled") finishExportTask(task);
  }

  function updateDatabaseExportTask(exportId: string, progress: Omit<api.ExportProgress, "status"> & { status: api.ExportProgress["status"] | "Queued"; overallPercent?: number }) {
    const task = taskMap.get(exportId);
    if (!task) return;
    task.currentObject = progress.currentObject;
    task.preparing = !!progress.preparing;
    task.rowsExported = progress.rowsExported;
    task.totalRows = progress.totalRows;
    const nextStatus = progress.status === "Queued" ? "Queued" : normalizeExportStatus(progress.status);
    if (nextStatus === "Queued") task.startedAt = undefined;
    if (nextStatus === "Running") task.startedAt ??= Date.now();
    task.status = task.status === "Cancelling" && (nextStatus === "Running" || nextStatus === "Queued") ? "Cancelling" : nextStatus;
    task.errorMessage = progress.error || null;
    task.objectIndex = progress.objectIndex;
    task.totalObjects = progress.totalObjects;
    if (progress.overallPercent !== undefined) {
      task.overallPercent = Math.max(0, Math.min(100, Math.round(progress.overallPercent)));
    }
    if (task.status === "Done" || task.status === "Error" || task.status === "Cancelled") finishExportTask(task);
  }

  function markDatabaseExportTaskCancelling(exportId: string) {
    const task = taskMap.get(exportId);
    if (!task || task.kind !== "database-export" || task.status === "Done" || task.status === "Error" || task.status === "Cancelled") return;
    task.status = "Cancelling";
    task.preparing = false;
  }

  function markTableExportTaskCancelling(exportId: string) {
    const task = taskMap.get(exportId);
    if (!task || task.kind !== "table-export" || task.status === "Done" || task.status === "Error" || task.status === "Cancelled") return;
    task.status = "Cancelling";
  }

  function markDataTransferTaskCancelling(transferId: string) {
    const task = taskMap.get(transferId);
    if (!task || task.kind !== "data-transfer" || task.status !== "Running") return;
    task.status = "Cancelling";
  }

  function restoreDataTransferTaskRunning(transferId: string) {
    const task = taskMap.get(transferId);
    if (task?.kind === "data-transfer" && task.status === "Cancelling") task.status = "Running";
  }

  function restoreDatabaseExportTaskRunning(exportId: string) {
    const task = taskMap.get(exportId);
    if (task?.kind === "database-export" && task.status === "Cancelling") task.status = "Running";
  }

  function updateSqlFileTask(executionId: string, progress: api.SqlFileProgress, context?: SqlFileFailureContext) {
    const task = taskMap.get(executionId);
    if (!task) return;
    recordSqlFileFailure(task, progress, context);
    task.status = normalizeSqlFileStatus(progress.status);
    task.errorMessage = progress.error || null;
    task.statementIndex = progress.statementIndex;
    task.successCount = progress.successCount;
    task.failureCount = progress.failureCount;
    task.affectedRows = progress.affectedRows;
    task.elapsedMs = progress.elapsedMs;
    task.bytesRead = progress.bytesRead ?? task.bytesRead;
    task.totalBytes = progress.totalBytes ?? task.totalBytes;
    task.sqlFilePhase = progress.phase ?? task.sqlFilePhase;
    task.statementSummary = progress.statementSummary;
    task.rowsExported = progress.successCount + progress.failureCount;
    task.totalRows = null;
  }

  function updateDataTransferTask(transferId: string, progress: GroupProgress) {
    const task = taskMap.get(transferId);
    if (!task || progress.transferId !== transferId) return;
    const pendingConfirmation = packageTransferConfirmations.get(task);
    if (progress.oraclePackagePreflight && !progress.oraclePackageApproval && !progress.oracleRoutineOperation && pendingConfirmation && task.oracleRoutineDeployment) {
      acceptOraclePackageTransferPreflight(task.oracleRoutineDeployment, pendingConfirmation, progress.oraclePackagePreflight);
    }
    if (progress.oraclePackageApproval && !progress.oraclePackagePreflight && !progress.oracleRoutineOperation && pendingConfirmation && task.oracleRoutineDeployment) {
      void acceptOraclePackageTransferApproval(task.oracleRoutineDeployment, pendingConfirmation, progress.oraclePackageApproval);
    }
    if (progress.oracleRoutineOperation && task.oracleRoutineDeployment) {
      acceptOracleRoutineDeploymentOperation(task.oracleRoutineDeployment, progress.oracleRoutineOperation);
    }
    if (progress.transferFailuresOmitted !== undefined) {
      const state = getTransferFailureState(task);
      state.replayOmittedCount = Math.max(state.replayOmittedCount, progress.transferFailuresOmitted);
      syncTransferFailureOmittedCount(task, state);
    }
    if (progress.status === "error" && !progress.terminal && progress.table && progress.error) {
      recordTransferFailure(task, progress.table, progress.error);
    }
    const nextStatus = normalizeTransferStatus(progress.status, progress.terminal);
    const hadError = task.status === "Error";
    // A cancel request is only acknowledged by the backend at its next checkpoint (between
    // metadata reads or tables); keep showing "Cancelling" until a terminal event arrives.
    if (task.status === "Cancelling" && nextStatus === "Running") task.status = "Cancelling";
    else task.status = hadError && nextStatus === "Done" ? "Error" : nextStatus;
    task.errorMessage = progress.error || task.errorMessage || null;
    task.tableIndex = progress.tableIndex;
    task.totalTables = progress.totalTables;
    // 表切换即记一条「开始传输」日志（#13281）：progress 事件可能对同一表多次
    // 触发（行块推进）。串行按表名变化，交错并发按各工作线程的首次事件记录。
    const tableChanged = progress.table && progress.table !== task.currentTable;
    if (progress.firstTableEvent ?? tableChanged) {
      appendTaskLogLine(task, "transfer.log.tableStarted", "info", { table: progress.table, index: progress.tableIndex + 1, total: progress.totalTables || "?" });
    }
    task.currentTable = progress.table || task.currentTable;
    const packageEvent = progress.oraclePackageApproval || progress.oraclePackagePreflight || progress.oracleRoutineOperation;
    if (!packageEvent && (progress.table || progress.rowsTransferred > 0 || task.rowsExported === 0)) {
      task.rowsExported = progress.rowsTransferred;
    }
    if (!packageEvent) task.totalRows = progress.totalRows ?? (tableChanged ? null : task.totalRows);

    // tableIndex is zero-based. Each table gets an equal share of the bar.
    // Metadata events can carry object counts in the row fields.
    if (task.status === "Done") task.overallPercent = 100;
    else if (!packageEvent && progress.totalTables && progress.table && (!task.dataTransferRequest || task.dataTransferRequest.tables.includes(progress.table))) {
      const fraction = progress.status === "tableDone" ? 1 : task.totalRows ? Math.min(1, task.rowsExported / task.totalRows) : 0;
      const units = progress.completedUnits ?? progress.tableIndex + fraction;
      task.overallPercent = units || task.totalRows ? Math.min(99, Math.round((units / progress.totalTables) * 100)) : undefined;
    }
    // 终态收尾放在字段全部更新之后：finishDataTransferTask 会把 errorMessage、
    // 表计数写进终态日志，提前调用会记到旧值。
    if (isTerminalTransferProgress(progress)) finishDataTransferTask(task);
  }

  function updateDataGenerationTask(executionId: string, progress: DataGenerationTaskProgress): void {
    const task = taskMap.get(executionId);
    if (!task || task.kind !== "data-generation") return;
    task.status = progress.status;
    task.tableIndex = progress.tableIndex;
    task.totalTables = progress.totalTables;
    task.currentTable = progress.currentTable;
    task.rowsExported = progress.rowsGenerated;
    task.totalRows = progress.totalRows;
    task.errorMessage = progress.errorMessage ?? null;
    if (task.status === "Done" || task.status === "Error" || task.status === "Cancelled") finishExportTask(task);
  }

  function updateCompareTask(sessionId: string, progress: CompareTaskProgress): void {
    const task = taskMap.get(sessionId);
    if (!task || (task.kind !== "schema-diff" && task.kind !== "data-compare")) return;
    task.status = progress.status;
    task.comparePhase = progress.comparePhase;
    task.compareCurrent = progress.compareCurrent;
    task.compareTotal = progress.compareTotal;
    task.compareCurrentObject = progress.compareCurrentObject;
    task.compareResultCount = progress.compareResultCount;
    task.compareSameCount = progress.compareSameCount;
    task.compareDifferentCount = progress.compareDifferentCount;
    task.compareFailedCount = progress.compareFailedCount;
    task.compareAddedCount = progress.compareAddedCount;
    task.compareRemovedCount = progress.compareRemovedCount;
    task.compareModifiedCount = progress.compareModifiedCount;
    task.errorMessage = progress.errorMessage ?? null;
    if (task.status === "Done" || task.status === "Error" || task.status === "Cancelled") finishExportTask(task);
  }

  function cleanupFinishedTask(task: ExportTask): void {
    try {
      task.onRemove?.();
    } catch {
      // cleanup hooks must not prevent the task from being removed
    }
  }

  function removeTask(exportId: string) {
    const task = taskMap.get(exportId);
    if (task?.canRemove === false) return;
    if (task?.status === "Unknown" && task.manualExportRootId) {
      const rootId = task.manualExportRootId;
      const members = [...taskMap.values()].filter((member) => member.manualExportRootId === rootId);
      if (members.some((member) => member.canRemove === false)) return;
      clearCancellationRecovery(rootId);
      for (const member of members) {
        member.removed = true;
        taskMap.delete(member.exportId);
        taskCancelHandlers.delete(member.exportId);
      }
      releaseManualExport(rootId);
      return;
    }
    if (task?.status === "Unknown") releaseManualExport(exportId);
    if (task && (task.status === "Done" || task.status === "Error" || task.status === "Cancelled")) cleanupFinishedTask(task);
    taskMap.delete(exportId);
    taskCancelHandlers.delete(exportId);
    transferFailureStates.delete(exportId);
    sqlFileFailureStates.delete(exportId);
  }

  function clearFinished() {
    for (const [id, task] of taskMap) {
      if (task.canRemove !== false && (task.status === "Done" || task.status === "Error" || task.status === "Cancelled")) {
        cleanupFinishedTask(task);
        taskMap.delete(id);
        taskCancelHandlers.delete(id);
        transferFailureStates.delete(id);
        sqlFileFailureStates.delete(id);
      }
    }
  }

  function registerTaskCancelHandler(exportId: string, handler: () => void | Promise<void>, rootId?: string) {
    taskCancelHandlers.set(exportId, handler);
    const task = taskMap.get(exportId);
    if (task && rootId) task.manualExportRootId = rootId;
  }

  function unregisterTaskCancelHandler(exportId: string) {
    taskCancelHandlers.delete(exportId);
  }

  async function cancelTask(exportId: string) {
    const task = taskMap.get(exportId);
    if (task?.canCancel === false) return;
    if (task && (task.kind === "table-export" || task.kind === "database-export") && (task.status === "Done" || task.status === "Error" || task.status === "Cancelled" || task.status === "Unknown" || task.status === "Cancelling")) return;
    const rootId = task?.manualExportRootId;
    const run = rootId ? manualExportRuns.get(rootId) : undefined;
    if (run && !run.timer) {
      run.timer = setTimeout(() => {
        if (manualExportRuns.get(rootId!) !== run || run.task.removed) return;
        for (const member of taskMap.values()) {
          if (member.manualExportRootId === rootId && member.status === "Cancelling") member.canRecoverCancellation = true;
        }
      }, 30_000);
    }
    try {
      const customHandler = taskCancelHandlers.get(exportId);
      if (customHandler) {
        await customHandler();
      } else if (task?.kind === "database-export") {
        await api.cancelDatabaseExport(exportId);
      } else if (task?.kind === "sql-file") {
        await api.cancelSqlFileExecution(exportId);
      } else if (task?.kind === "data-transfer") {
        markDataTransferTaskCancelling(exportId);
        try {
          await api.cancelTransfer(exportId);
        } catch (error) {
          restoreDataTransferTaskRunning(exportId);
          throw error;
        }
      } else {
        markTableExportTaskCancelling(exportId);
        await api.cancelTableExport(exportId);
      }
    } catch (error) {
      if (run && !run.task.removed) run.task.errorMessage = error instanceof Error ? error.message : String(error);
    }
  }

  function recoverCancelledTask(exportId: string) {
    const task = taskMap.get(exportId);
    if (!task?.canRecoverCancellation || task.status !== "Cancelling" || task.canRemove === false) return;
    const root = taskMap.get(task.manualExportRootId ?? exportId);
    if (!root || root.canRemove === false) return;
    root.status = "Unknown";
    removeTask(root.exportId);
  }

  return {
    tasks,
    activeCount,
    hasActive,
    submitExportTask,
    addTask,
    addTableCopyTask,
    addDatabaseExportTask,
    addDataDictionaryTask,
    updateDataDictionaryTask,
    addSqlFileTask,
    addDataTransferTask,
    addDataGenerationTask,
    addSchemaDiffTask,
    addDataCompareTask,
    addMultiDbExecutionTask,
    updateMultiDbExecutionTask,
    startDataTransferTask,
    canReexecuteDataTransferTask,
    updateTableExportTask,
    updateDatabaseExportTask,
    markDatabaseExportTaskCancelling,
    restoreDatabaseExportTaskRunning,
    updateSqlFileTask,
    updateDataTransferTask,
    updateDataGenerationTask,
    updateCompareTask,
    registerTaskCancelHandler,
    unregisterTaskCancelHandler,
    removeTask,
    recoverCancelledTask,
    clearFinished,
    cancelTask,
  };
}
