<script setup lang="ts">
import ObjectIcon from "@/components/icons/ObjectIcon.vue";
import { computed, onBeforeUnmount, onMounted, ref, useId, watch } from "vue";
import { uuid } from "@/lib/common/utils";
import { useI18n } from "vue-i18n";
import { useSqlHighlighter } from "@/composables/useSqlHighlighter";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { Dialog, DialogFooter, DialogHeader, DialogScrollContent, DialogTitle } from "@/components/ui/dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import SearchableSelect from "@/components/ui/searchable-select/SearchableSelect.vue";
import ConnectionPickerIcon from "@/components/icons/ConnectionPickerIcon.vue";
import ConnectionGroupBadge from "@/components/connection/ConnectionGroupBadge.vue";
import { useToast } from "@/composables/useToast";
import FailureDetailsList from "@/components/sql-file/FailureDetailsList.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useProductionSafetyStore } from "@/stores/productionSafetyStore";
import { productionContextForDatabase } from "@/lib/database/productionSafety";
import { connectionIsEffectivelyReadOnly, ensureReadOnlyWriteAccess } from "@/lib/database/readOnlyWriteAccess";
import { isSchemaAware, supportsDatabaseCreation, supportsSqlFileExecution, supportsTransaction } from "@/lib/database/databaseFeatureSupport";
import { isXuguSyntheticScope } from "@/lib/sidebar/xuguPublicSynonyms";
import { hasConnectionScript } from "@/lib/sql/sqlConnectionDirectives";
import { buildCreateDatabaseSql } from "@/lib/database/createDatabaseSql";
import { SQLITE_DATABASE_FILE_EXTENSIONS } from "@/lib/database/databaseFileDetection";
import { executeWithProductionSqlGuard } from "@/lib/database/productionExecutionGuard";
import { formatError, isManualTransactionSessionExpired } from "@/lib/backend/errorUtils";
import { fetchSqlFileTargetOptions, namespaceOptionsAreSchemas } from "@/composables/useDatabaseOptions";
import { requiresSqlFileTargetDatabaseSelection, supportsConnectionLevelDatabaseBootstrap } from "@/lib/connection/connectionLevelDatabaseBootstrap";
import {
  beginManualTransaction,
  commitManualTransaction,
  rollbackManualTransaction,
  cancelSqlFileExecution,
  executeQuery,
  executeSqlFiles,
  refreshSqlFilePreview,
  inspectSqlFileTables,
  listenSqlFileProgress,
  previewSqlFile,
  type SqlFilePreview,
  type SqlFileProgress,
  type SqlFileStatus,
  type SqlFileTable,
} from "@/lib/backend/api";
import { activeTabExternalSqlFileTarget, rememberExternalSqlFileTarget, resolveExternalSqlFileTarget, unassociatedExternalSqlFileTarget, type ExternalSqlFileTarget } from "@/lib/sql/externalSqlFileTarget";
import type { SqlFileEncoding } from "@/lib/backend/tauri";
import type { FileInfo } from "@tauri-apps/plugin-fs";
import { TABLE_IMPORT_ENCODING_OPTIONS } from "@/lib/table/tableImport";
import { isSqlFilePath } from "@/lib/sql/sqlFileOpen";
import { isScrolledToBottom } from "./sqlFileProgressScroll";
import { buildDisplayFileNames, tooltipText as computeTooltipText } from "./sqlFilePreviewLabel";
import { parseSqlFilePathInput } from "./sqlFilePathInput";
import { orderConnectionsForSidebarDisplay } from "@/lib/sidebar/connectionListSort";
import SqlFileProgressIndicator from "./SqlFileProgressIndicator.vue";
import { useExportTracker, type ExportTask } from "@/composables/useExportTracker";
import { readSqlFileCloseOnSuccess, writeSqlFileCloseOnSuccess } from "@/lib/sql/sqlFileExecutionOptions";
import { translateBackendError } from "@/i18n/backend-errors";
import { Check, FileCode, FolderOpen, Loader2, Play, X } from "@lucide/vue";

const { t } = useI18n();
const { toast } = useToast();
const { highlight } = useSqlHighlighter();
const { addSqlFileTask, updateSqlFileTask } = useExportTracker();
const open = defineModel<boolean>("open", { default: false });

const props = defineProps<{
  prefillConnectionId?: string;
  prefillDatabase?: string;
  prefillSchema?: string;
  prefillFilePath?: string;
  prefillDroppedPaths?: string[];
  prefillPreview?: SqlFilePreview;
}>();

const store = useConnectionStore();
const queryStore = useQueryStore();
const settingsStore = useSettingsStore();
const productionSafetyStore = useProductionSafetyStore();
// Tauri = real filesystem paths; Web = browser File.name (no path) + server temp paths.
const isDesktopRuntime = isTauriRuntime();

const fileInput = ref<HTMLInputElement | null>(null);
const previews = ref<SqlFilePreview[]>([]);
const encoding = ref<SqlFileEncoding>("auto");
const resolveIncludes = ref(false);
const previewError = ref("");
// Native pickers and database creation can outlive the dialog that started them.
let dialogGeneration = 0;
let previewGeneration = 0;
let selectedSources: Array<string | File> = [];
const activePreviewPath = ref("");
// Only the active file's preview body is mounted (reka-ui unmounts inactive
// TabsContent), so switching files keeps the DOM small even with many files.
watch(previews, (list) => {
  if (list.length === 0) {
    activePreviewPath.value = "";
  } else if (!list.some((item) => item.filePath === activePreviewPath.value)) {
    activePreviewPath.value = list[0]!.filePath;
  }
});

const activePreview = computed<SqlFilePreview | null>(() => {
  return previews.value.find((item) => item.filePath === activePreviewPath.value) ?? previews.value[0] ?? null;
});
const activePreviewHtml = computed(() => (activePreview.value ? highlight(activePreview.value.preview) : ""));

// Disambiguate files that share the same fileName.
// Desktop: prepend parent directory segments until unique (e.g. migration/create.sql).
// Web: browser File.name has no path, so use a stable 1-based index suffix.
const displayFileNames = computed(() => buildDisplayFileNames(previews.value, isDesktopRuntime));

// Display-only text for the file-path input. In Web mode this shows user-facing
// labels instead of server temp paths (which contain meaningless UUIDs).
// Execution always uses previews[].filePath directly.
const filePathDisplay = computed(() => {
  if (previews.value.length === 0) return "";
  if (isDesktopRuntime) return previews.value.map((item) => item.filePath).join("; ");
  return previews.value.map((item) => displayFileNames.value.get(item.filePath) ?? item.fileName).join("; ");
});

// Desktop only: the path input is editable so a path can be pasted instead of
// browsing. The draft follows the loaded previews and is committed on Enter/blur.
const pathInput = ref("");
watch(filePathDisplay, (value) => (pathInput.value = value), { immediate: true });

async function commitPathInput() {
  if (!isDesktopRuntime || executionLocked.value || selectingFile.value || loadingPreview.value) return;
  // An unchanged file name may itself contain the multi-file separator.
  if (pathInput.value === filePathDisplay.value) return;
  const paths = parseSqlFilePathInput(pathInput.value);
  if (paths.length === 0 || paths.join("; ") === filePathDisplay.value) {
    pathInput.value = filePathDisplay.value;
    return;
  }
  const typed = pathInput.value;
  const session = dialogGeneration;
  await loadPreviews(paths, true);
  if (session !== dialogGeneration) return;
  // Failed load: keep what was typed so the path can be corrected.
  pathInput.value = previews.value.length > 0 ? filePathDisplay.value : typed;
}

// Ignore the Enter that confirms an IME composition (e.g. Chinese paths) so it
// does not commit a half-typed path; only a real Enter commits.
function commitPathInputOnEnter(event: KeyboardEvent) {
  if (event.isComposing) return;
  event.preventDefault();
  void commitPathInput();
}

// Desktop tooltip shows the real file path; Web tooltip shows the user-facing
// label only — never the server temp path (which contains a meaningless UUID).
function tooltipText(item: SqlFilePreview): string {
  return computeTooltipText(item, displayFileNames.value, isDesktopRuntime);
}
const selectingFile = ref(false);
const loadingPreview = ref(false);
const connectionId = ref("");
const targetNamespace = ref("");
const databaseOptions = ref<string[]>([]);
const newDatabaseOpen = ref(false);
const newDatabaseName = ref("");
const creatingDatabase = ref(false);
const loadingDatabases = ref(false);
// Second-level namespace for engines that layer schemas under a database (PostgreSQL,
// SQL Server, ...). Empty means "whatever the connection's search_path/default is", so
// the dialog's behaviour is unchanged until a schema is picked (#14584).
const schemaOptions = ref<string[]>([]);
// Spanner lists its default schema as "". Validate that name, but render it
// only through the default option since Select reserves the empty value.
const namedSchemaOptions = computed(() => schemaOptions.value.filter(Boolean));
// A real schema may be named exactly like the default option.
const defaultSchemaOption = computed(() => {
  let value = "__dbx_default_schema__";
  while (schemaOptions.value.includes(value)) value += "_";
  return value;
});
const loadingSchemas = ref(false);
const targetSchema = ref("");
const preferredTarget = ref<ExternalSqlFileTarget>();
const continueOnError = ref(true);
const skipRelationalConstraints = ref(false);
const closeOnSuccess = ref(readSqlFileCloseOnSuccess());
watch(closeOnSuccess, (enabled) => {
  writeSqlFileCloseOnSuccess(enabled);
});
const manualTransaction = ref(false);
const manualTransactionHintId = useId();
const mysqlDisableAutocommitHintId = useId();
const resolveIncludesHintId = useId();
const mysqlDisableAutocommit = ref(true);
const txnSessionId = ref<string>();
const commitUncertain = ref(false);
const resolvingTransaction = ref(false);
let disposed = false;

const running = ref(false);
const cancelling = ref(false);
const cancelRequested = ref(false);
const executionStarted = ref(false);
const executionId = ref("");
const progress = ref<SqlFileProgress | null>(null);
const terminalStatus = ref<SqlFileStatus | "idle">("idle");
const terminalError = ref("");
const activeExecutionTask = ref<ExportTask | null>(null);
const failureDetailsExpanded = ref(false);
const refreshedTarget = ref(false);
const DEFAULT_WEB_SQL_FILE_BYTES = 200 * 1024 * 1024;
const webSqlFileUploadMaxBytes = ref(DEFAULT_WEB_SQL_FILE_BYTES);

// The scrollable body renders the progress block as its last child, so the
// progress area starts below the fold once a file is selected. Execution
// scrolls it into view on start and keeps it in view while the user stays at
// the bottom of the body; scrolling up hands the scroll position back to the
// user instead of fighting them.
const scrollBodyRef = ref<HTMLElement | null>(null);
let pinnedToBottom = true;

function scrollBodyToBottom() {
  const element = scrollBodyRef.value;
  if (!element) return;
  element.scrollTop = element.scrollHeight;
}

function handleScrollBodyScroll() {
  const element = scrollBodyRef.value;
  if (!element) return;
  pinnedToBottom = isScrolledToBottom(element);
}

// Starting an execution reveals the progress area for the first time, so jump
// straight to it instead of leaving the user to scroll down by hand.
watch(
  running,
  (isRunning) => {
    if (!isRunning) return;
    pinnedToBottom = true;
    scrollBodyToBottom();
  },
  { flush: "post" },
);

// The progress block grows while it runs (byte progress, per-file summary,
// failure details), so keep it in view as long as the user has not scrolled
// away from the bottom.
watch(
  [progress, running],
  () => {
    if (!pinnedToBottom) return;
    scrollBodyToBottom();
  },
  { flush: "post" },
);

// The web server caps SQL file uploads via DBX_SQL_FILE_UPLOAD_MAX_MB; fetch the
// effective limit once so the client-side pre-check matches the server rule.
onMounted(async () => {
  if (isDesktopRuntime) return;
  try {
    const { loadSqlFileUploadMaxBytes } = await import("@/lib/backend/http");
    const value = await loadSqlFileUploadMaxBytes();
    if (Number.isFinite(value) && value > 0) webSqlFileUploadMaxBytes.value = value;
  } catch {
    // Fall back to the built-in default; the server still rejects oversized uploads.
  }
});

// Per-file results accumulated from backend file-boundary events during
// multi-file execution.  Populated only when previews.length > 1.
interface PerFileSummary {
  fileName: string;
  statementIndex: number;
  successCount: number;
  failureCount: number;
  affectedRows: number;
}
type SqlFileExecutionTarget = { database: string; schema?: string };

const perFileResults = ref<PerFileSummary[]>([]);
const currentFileIndex = ref(-1);
const currentFileName = ref("");
function resetPerFileState() {
  perFileResults.value = [];
  currentFileIndex.value = -1;
  currentFileName.value = "";
}

const sqlConnections = computed(() => orderConnectionsForSidebarDisplay(store.connections, store.treeNodes, settingsStore.editorSettings.sidebarConnectionSortMode).filter((connection) => supportsSqlFileExecution(connection.db_type)));
// Mirrors the core executor gate (`relational_constraint_bypass_kind` in
// sql_file_import.rs): MySQL-family types use the session-scoped
// FOREIGN_KEY_CHECKS toggle, PostgreSQL-family types use DISABLE/ENABLE
// TRIGGER ALL, and SQL Server uses NOCHECK/CHECK CONSTRAINT ALL. The toggle
// appears wherever the backend implements one of those mechanisms.
const MYSQL_BOOTSTRAP_IMPORT_TYPES = new Set(["mysql", "doris", "starrocks", "goldendb"]);
const MYSQL_BOOTSTRAP_IMPORT_PROFILES = new Set(["mariadb", "tidb", "oceanbase", "custom_mysql", "doris", "starrocks", "selectdb", "goldendb"]);
const POSTGRES_CONSTRAINT_BYPASS_TYPES = new Set(["postgres", "gaussdb", "opengauss"]);
const isMysqlCompatibleTarget = computed(() => {
  const config = store.getConfig(connectionId.value);
  if (!config) return false;
  return MYSQL_BOOTSTRAP_IMPORT_TYPES.has(config.db_type) || (!!config.driver_profile && MYSQL_BOOTSTRAP_IMPORT_PROFILES.has(config.driver_profile.toLowerCase()));
});
const supportsRelationalConstraintBypass = computed(() => {
  const config = store.getConfig(connectionId.value);
  if (!config) return false;
  return isMysqlCompatibleTarget.value || POSTGRES_CONSTRAINT_BYPASS_TYPES.has(config.db_type) || config.db_type === "sqlserver";
});

const selectedConnection = computed(() => sqlConnections.value.find((c) => c.id === connectionId.value));
const canUseManualTransaction = computed(() => supportsTransaction(selectedConnection.value?.db_type));
const canDisableMysqlAutocommit = computed(() => {
  const connection = selectedConnection.value;
  const profile = connection?.driver_profile?.trim().toLowerCase();
  return connection?.db_type === "mysql" && (!profile || profile === "mysql");
});
const creatingSqliteTarget = ref(false);
let pendingSqliteTarget: { id: string; path: string; file: FileInfo | undefined } | undefined;
const executionLocked = computed(() => running.value || resolvingTransaction.value || !!txnSessionId.value || creatingSqliteTarget.value || creatingDatabase.value);
// Background execution keeps this dialog mounted and owns its previews.
watch(executionLocked, (busy) => (store.sqlFileExecutionBusy = busy), { flush: "sync" });

async function finishTransaction(commit: boolean) {
  const sessionId = txnSessionId.value;
  if (!sessionId || resolvingTransaction.value || (commit && (terminalStatus.value !== "done" || commitUncertain.value))) return false;
  resolvingTransaction.value = true;
  try {
    let committed = false;
    let outcomeUnknown = false;
    try {
      if (commit) {
        await commitManualTransaction(sessionId);
        committed = true;
      } else await rollbackManualTransaction(sessionId);
    } catch (error) {
      if (!isManualTransactionSessionExpired(error) && formatError(error) !== "Transaction session not found") {
        if (commit) commitUncertain.value = true;
        throw error;
      }
      outcomeUnknown = commitUncertain.value;
      if (outcomeUnknown) toast(t("toolbar.commitOutcomeUnknown"), 5000);
      else if (commit) toast(t("sqlFile.transactionEnded"), 5000);
    }
    txnSessionId.value = undefined;
    if (terminalStatus.value === "done") {
      terminalStatus.value = outcomeUnknown ? "error" : committed ? "done" : "cancelled";
      if (progress.value) updateSqlFileTask(executionId.value, { ...progress.value, status: terminalStatus.value });
    }
    await refreshTargetAfterImport(sqlFileExecutionTarget());
    if (committed && !outcomeUnknown) {
      const failureCount = progress.value?.failureCount ?? 0;
      if (failureCount > 0) {
        toast(t("sqlFile.completedWithErrors", { succeeded: progress.value?.successCount ?? 0, failed: failureCount }), 5000);
      } else {
        toast(t("sqlFile.executeSuccess"), 3000);
        if (closeOnSuccess.value) {
          open.value = false;
        }
      }
    }
    return true;
  } catch (error: any) {
    toast(error?.message || String(error), 5000);
    return false;
  } finally {
    resolvingTransaction.value = false;
  }
}

watch(manualTransaction, (enabled) => {
  if (enabled) {
    skipRelationalConstraints.value = false;
  }
});
watch(canUseManualTransaction, (supported) => {
  if (!supported && !txnSessionId.value) manualTransaction.value = false;
});
onBeforeUnmount(() => {
  store.sqlFileExecutionBusy = false;
  ++dialogGeneration;
  ++previewGeneration;
  disposed = true;
  if (!running.value) void releaseManagedPreviews();
  if (running.value && manualTransaction.value) {
    cancelRequested.value = true;
    if (executionStarted.value) void cancelSqlFileExecution(executionId.value).catch(() => {});
  }
  // The running call releases the session in its finally block; do not race a
  // rollback with an active statement. A late begin response is handled below.
  if (!running.value && txnSessionId.value) void finishTransaction(false);
});

const restoreSelectedTables = ref(false);
const canResolveIncludes = computed(() => isDesktopRuntime && !restoreSelectedTables.value && previews.value.length > 0 && previews.value.every((item) => !item.packageFilePaths && item.fileName.toLowerCase().endsWith(".sql")));
watch(canResolveIncludes, (allowed) => {
  if (!allowed) resolveIncludes.value = false;
});
const backupTables = ref<SqlFileTable[]>([]);
const selectedTableKeys = ref(new Set<string>());
const tableSearch = ref("");
const loadingTables = ref(false);
const tableScanError = ref("");
let tableScanGeneration = 0;
const canSelectTables = computed(() => previews.value.length === 1 && supportsConnectionLevelDatabaseBootstrap(selectedConnection.value));
const tableKey = (table: SqlFileTable) => JSON.stringify([table.database, table.name]);
const tableLabel = (table: SqlFileTable) => (table.database ? `${table.database}.${table.name}` : table.name);
const filteredBackupTables = computed(() => backupTables.value.filter((table) => tableLabel(table).toLocaleLowerCase().includes(tableSearch.value.trim().toLocaleLowerCase())));
const selectedTables = computed(() => backupTables.value.filter((table) => selectedTableKeys.value.has(tableKey(table))));
const allFilteredTablesSelected = computed(() => filteredBackupTables.value.length > 0 && filteredBackupTables.value.every((table) => selectedTableKeys.value.has(tableKey(table))));

function toggleTable(table: SqlFileTable) {
  const key = tableKey(table);
  if (selectedTableKeys.value.has(key)) selectedTableKeys.value.delete(key);
  else selectedTableKeys.value.add(key);
}

function toggleFilteredTables() {
  const deselect = allFilteredTablesSelected.value;
  for (const table of filteredBackupTables.value) {
    if (deselect) selectedTableKeys.value.delete(tableKey(table));
    else selectedTableKeys.value.add(tableKey(table));
  }
}

watch([restoreSelectedTables, canSelectTables, () => previews.value[0]?.filePath, encoding, connectionId, open], async () => {
  const generation = ++tableScanGeneration;
  backupTables.value = [];
  selectedTableKeys.value = new Set();
  tableSearch.value = "";
  tableScanError.value = "";
  loadingTables.value = false;
  if (!canSelectTables.value) restoreSelectedTables.value = false;
  if (!open.value || !restoreSelectedTables.value || !canSelectTables.value) return;
  loadingTables.value = true;
  try {
    const tables = await inspectSqlFileTables(previews.value[0]!.filePath, encoding.value);
    if (generation !== tableScanGeneration) return;
    backupTables.value = tables;
  } catch (error: any) {
    if (generation === tableScanGeneration) tableScanError.value = error?.message || String(error);
  } finally {
    if (generation === tableScanGeneration) loadingTables.value = false;
  }
});

// A preview is only a prefix. The backend also checks every decoded file
// (including included scripts and ZIP parts) before executing the first SQL.
const hasConnectionDirectives = computed(() => previews.value.some((item) => hasConnectionScript(item.preview, selectedConnection.value, targetNamespace.value.trim(), store.databaseCompatibilityMode)));

const canStart = computed(() => {
  if (loadingSchemas.value || selectingFile.value) return false;
  const connection = selectedConnection.value;
  if (previewError.value || previews.value.length === 0 || !connection || hasConnectionDirectives.value || executionLocked.value || loadingPreview.value || loadingDatabases.value) return false;
  if (restoreSelectedTables.value && (loadingTables.value || tableScanError.value || selectedTables.value.length === 0)) return false;
  let hasDatabaseContext = false;
  const canExecuteWithoutSelectedDatabase = previews.value.every((item) => {
    if (!hasDatabaseContext && !item.canExecuteWithoutSelectedDatabase) return false;
    hasDatabaseContext ||= item.establishesDatabaseContext === true;
    return true;
  });
  if (props.prefillDroppedPaths?.length) {
    const namespace = targetNamespace.value;
    if (!namespace || namespace !== namespace.trim()) return false;
    if (schemaPickerApplies.value) {
      // An explicit switch to the default is valid once the dropped schema
      // was found. A pending, failed or empty lookup must not imply consent.
      const schema = targetSchema.value || droppedSchema(connection.id, namespace);
      if (schema !== undefined && (schema !== schema.trim() || !schemaOptions.value.includes(schema))) return false;
    }
  }
  return !!targetNamespace.value.trim() || !requiresSqlFileTargetDatabaseSelection(connection, canExecuteWithoutSelectedDatabase);
});

const statusTone = computed(() => {
  if (terminalStatus.value === "done") return "text-green-600";
  if (terminalStatus.value === "error") return "text-destructive";
  if (terminalStatus.value === "cancelled") return "text-yellow-600";
  if (running.value) return "text-primary";
  return "text-muted-foreground";
});

const statusIcon = computed(() => {
  if (running.value) return Loader2;
  if (terminalStatus.value === "done") return Check;
  if (terminalStatus.value === "error" || terminalStatus.value === "cancelled") return X;
  return FileCode;
});

const sqlFileFailures = computed(() => activeExecutionTask.value?.sqlFileFailures ?? []);
// Default name of an exported failure log: the executed script(s), so a log is
// recognizable next to the file it came from.
const failureLogFileNameHint = computed(() => previews.value.map((item) => displayFileNames.value.get(item.filePath) ?? item.fileName).join("-") || "sql-file");

const sqlFileFailureCount = computed(() => sqlFileFailures.value.length + (activeExecutionTask.value?.sqlFileFailuresOmitted ?? 0));
const unlistedTerminalError = computed(() => {
  const error = progress.value?.error || terminalError.value;
  if (!error || sqlFileFailures.value.some((failure) => failure.error === error)) return "";
  return error;
});
function previewLineCount(item: SqlFilePreview) {
  return item.preview.split(/\r\n|\r|\n/).length;
}
function previewIsTruncated(item: SqlFilePreview) {
  return item.sizeBytes > item.preview.length;
}
function previewLineSummary(item: SqlFilePreview) {
  const count = previewLineCount(item);
  return previewIsTruncated(item) ? t("sqlFile.previewingFirstLines", { count }) : t("sqlFile.previewingLines", { count });
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = units[0];
  for (let i = 1; i < units.length && value >= 1024; i += 1) {
    value /= 1024;
    unit = units[i];
  }
  return `${value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${unit}`;
}

function formatElapsed(ms: number) {
  if (ms < 1000) return `${ms} ms`;
  // Round before picking the unit, so 59.96 s reads "1m 0s" and 119.6 s "2m 0s", never "60.0 s" or "1m 60s".
  const tenths = Math.round(ms / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)} s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function statusLabel(status: SqlFileStatus | "idle") {
  if (status === "error" && commitUncertain.value) return t("toolbar.commitOutcomeUnknown");
  if (status === "done" && txnSessionId.value) return t("sqlFile.pendingTransaction");
  return t(`sqlFile.status.${status}`);
}

function resolveInitialTarget(): ExternalSqlFileTarget {
  if (props.prefillConnectionId && sqlConnections.value.some((c) => c.id === props.prefillConnectionId)) {
    return {
      connectionId: props.prefillConnectionId,
      database: props.prefillDatabase ?? "",
      schema: props.prefillSchema,
    };
  }
  if (props.prefillFilePath || props.prefillDroppedPaths?.length) return { connectionId: "", database: "" };
  return activeTabExternalSqlFileTarget(queryStore.tabs, queryStore.activeTabId, (connectionId) => store.getConfig(connectionId));
}

function normalizeTargetForConnection(target: ExternalSqlFileTarget): ExternalSqlFileTarget {
  const connection = store.getConfig(target.connectionId);
  if (!namespaceOptionsAreSchemas(connection)) return target;

  const configuredDatabase = connection?.database?.trim() || "";
  const requestedDatabase = target.database.trim();
  const explicitSchema = target.schema?.trim() || undefined;
  const legacySchema = explicitSchema || (requestedDatabase && requestedDatabase !== configuredDatabase ? requestedDatabase : undefined);
  return {
    ...target,
    database: configuredDatabase,
    ...(legacySchema ? { schema: legacySchema } : { schema: undefined }),
  };
}

function applyTarget(target: ExternalSqlFileTarget) {
  const normalizedTarget = normalizeTargetForConnection(target);
  const sameConnection = connectionId.value === normalizedTarget.connectionId;
  preferredTarget.value = normalizedTarget;
  connectionId.value = normalizedTarget.connectionId;
  targetNamespace.value = namespaceOptionsAreSchemas(store.getConfig(normalizedTarget.connectionId)) ? (normalizedTarget.schema ?? "") : normalizedTarget.database;
  // The schema list itself is loaded once the database is known; remember the
  // caller's schema (sidebar context, prefill) so that load can preselect it.
  pendingSchemaTarget = schemaPickerApplies.value && normalizedTarget.schema ? normalizedTarget : undefined;
  targetSchema.value = "";
  // A remembered file can change just the schema. In that case the connection
  // watcher will not run, but the remembered choice still needs validation.
  if (sameConnection && connectionId.value) void loadDatabasesForConnection(connectionId.value);
}

function chooseNamespace(names: string[], id: string) {
  const connection = store.getConfig(id);
  const optionsAreSchemas = namespaceOptionsAreSchemas(connection);
  const preferred = preferredTarget.value?.connectionId === id ? preferredTarget.value : undefined;
  // A database name from the drop is not a selection on another connection.
  if (props.prefillDroppedPaths?.length && !preferred) return "";
  const prefilledSchema = id === props.prefillConnectionId ? props.prefillSchema : undefined;
  const preferredNamespace = optionsAreSchemas ? preferred?.schema || prefilledSchema : (preferred?.database ?? props.prefillDatabase);
  // On a connection switch the current selection can still belong to the
  // previous connection, even when both expose an owner with the same name.
  if (optionsAreSchemas && preferredNamespace) return names.includes(preferredNamespace) ? preferredNamespace : "";
  const configuredNamespace = optionsAreSchemas ? (connection?.default_schema ?? "") : (connection?.database ?? "");
  const currentNamespace = targetNamespace.value.trim();
  if (currentNamespace && connectionId.value === id && names.includes(currentNamespace)) return currentNamespace;
  if (preferredNamespace && names.includes(preferredNamespace)) return preferredNamespace;
  // A dropped script targets a specific tree row. If it has disappeared,
  // require a new selection before the user can start execution.
  if (props.prefillDroppedPaths?.length) return "";
  if (names.length > 0) {
    if (configuredNamespace && names.includes(configuredNamespace)) return configuredNamespace;
    return names.length === 1 ? names[0] : "";
  }
  return optionsAreSchemas ? "" : (preferredNamespace ?? configuredNamespace);
}

watch(targetNamespace, (namespace) => {
  if (!connectionId.value) return;
  const connection = store.getConfig(connectionId.value);
  const optionsAreSchemas = namespaceOptionsAreSchemas(connection);
  preferredTarget.value = {
    connectionId: connectionId.value,
    database: optionsAreSchemas ? connection?.database?.trim() || "" : namespace.trim(),
    ...(optionsAreSchemas ? { schema: namespace.trim() } : {}),
  };
  const database = namespace.trim();
  if (loadingDatabases.value || !schemaPickerApplies.value || `${connectionId.value}\0${database}` === loadedSchemaKey) return;
  void loadSchemasForDatabase(connectionId.value, database);
});

function sqlFileExecutionTarget(): SqlFileExecutionTarget {
  const namespace = targetNamespace.value.trim();
  const connection = store.getConfig(connectionId.value);
  if (namespaceOptionsAreSchemas(connection)) {
    return {
      database: connection?.database?.trim() || "",
      ...(namespace ? { schema: namespace } : {}),
    };
  }
  const schema = schemaPickerApplies.value ? targetSchema.value.trim() : "";
  return schema ? { database: namespace, schema } : { database: namespace };
}

/**
 * PostgreSQL-family (and SQL Server) engines nest schemas under a database, so the
 * dialog needs a second namespace level there. Engines whose picker already lists
 * schemas (Oracle, Dameng) or where schema == database (MySQL) stay single-level.
 */
const schemaPickerApplies = computed(() => {
  const connection = store.getConfig(connectionId.value);
  if (!connection || namespaceOptionsAreSchemas(connection)) return false;
  return isSchemaAware(connection.db_type);
});

/**
 * Oracle, Dameng and OceanBase-Oracle expose schemas directly under the connection,
 * so their single picker *is* the schema picker. Naming it "Database" made the dialog
 * look like it could not target a schema at all (#14584).
 */
const namespacePickerListsSchemas = computed(() => namespaceOptionsAreSchemas(store.getConfig(connectionId.value)));

let schemaLoadToken = 0;
// "connection\0database" whose schema list is already on screen, so re-emitting the
// same namespace does not clear a schema the user just picked.
let loadedSchemaKey = "";
let pendingSchemaTarget: ExternalSqlFileTarget | undefined;

function droppedSchema(id: string, database: string) {
  return props.prefillDroppedPaths?.length && id === props.prefillConnectionId && database === props.prefillDatabase ? props.prefillSchema : undefined;
}

async function loadSchemasForDatabase(id: string, database: string, preferredSchema = "") {
  const token = ++schemaLoadToken;
  const key = `${id}\0${database}`;
  loadedSchemaKey = key;
  schemaOptions.value = [];
  targetSchema.value = "";
  loadingSchemas.value = schemaPickerApplies.value && !!database;
  if (!loadingSchemas.value) return;
  try {
    const { visibleNames } = await store.readVisibleSchemaSelection(id, database, !!props.prefillDroppedPaths?.length);
    if (token !== schemaLoadToken) return;
    schemaOptions.value = visibleNames.filter((name) => !isXuguSyntheticScope(name)).sort((a, b) => a.localeCompare(b));
    const wanted = droppedSchema(id, database) ?? preferredSchema.trim();
    // Stay on the connection's default search_path when the preferred schema is not
    // available, rather than silently picking an unrelated one.
    targetSchema.value = wanted && schemaOptions.value.includes(wanted) ? wanted : "";
  } catch {
    if (token !== schemaLoadToken) return;
    schemaOptions.value = [];
    targetSchema.value = "";
  } finally {
    if (token === schemaLoadToken) loadingSchemas.value = false;
  }
}

function resetExecution() {
  running.value = false;
  cancelling.value = false;
  cancelRequested.value = false;
  executionStarted.value = false;
  executionId.value = "";
  progress.value = null;
  terminalStatus.value = "idle";
  terminalError.value = "";
  activeExecutionTask.value = null;
  failureDetailsExpanded.value = false;
  refreshedTarget.value = false;
  resetPerFileState();
}

function resetState() {
  ++previewGeneration;
  selectedSources = [];
  pathInput.value = filePathDisplay.value;
  newDatabaseOpen.value = false;
  creatingDatabase.value = false;
  previewError.value = "";
  const initialTarget = resolveInitialTarget();
  previews.value = [];
  encoding.value = "auto";
  resolveIncludes.value = false;
  selectingFile.value = false;
  loadingPreview.value = false;
  // Clear the schema state before applyTarget so the target's own schema survives.
  schemaOptions.value = [];
  loadingSchemas.value = false;
  loadedSchemaKey = "";
  databaseOptions.value = [];
  loadingDatabases.value = false;
  applyTarget(initialTarget);
  continueOnError.value = true;
  skipRelationalConstraints.value = false;
  manualTransaction.value = false;
  mysqlDisableAutocommit.value = true;
  closeOnSuccess.value = readSqlFileCloseOnSuccess();
  restoreSelectedTables.value = false;
  resetExecution();
}

let databaseLoadToken = 0;

// Offered where the picker lists databases (not schemas) and the engine can create one with plain SQL.
const canCreateTargetDatabase = computed(() => {
  const connection = selectedConnection.value;
  return !!connection && !namespacePickerListsSchemas.value && connection.db_type !== "mongodb" && supportsDatabaseCreation(connection.db_type);
});

function openNewDatabase() {
  newDatabaseName.value = "";
  newDatabaseOpen.value = true;
}

/** Create the database on the target connection, then select it so the file restores into it. */
async function createTargetDatabase() {
  const session = dialogGeneration;
  const id = connectionId.value;
  const connection = selectedConnection.value;
  const name = newDatabaseName.value.trim();
  if (!id || !connection || !name || executionLocked.value || loadingDatabases.value) return;
  const isCurrent = () => session === dialogGeneration && open.value && connectionId.value === id;
  creatingDatabase.value = true;
  try {
    await store.ensureConnected(id);
    const sql = await buildCreateDatabaseSql({
      databaseType: connection.db_type,
      driverProfile: connection.driver_profile,
      target: "database",
      name,
      identifierQuote: store.connectionIdentifierQuote?.(id),
    });
    if (!isCurrent()) return;
    const result = await executeWithProductionSqlGuard({
      connection,
      database: "",
      sql,
      source: t("sqlFile.title"),
      execute: async () => (isCurrent() ? executeQuery(id, "", sql) : undefined),
    });
    if (result === undefined || !isCurrent()) return;
    await store.ensureVisibleDatabase(id, name);
    await store.loadDatabases(id, { force: true });
    if (!isCurrent()) return;
    newDatabaseOpen.value = false;
    newDatabaseName.value = "";
    // The reload keeps the current namespace when the list contains it, so select the new database first.
    targetNamespace.value = name;
    await loadDatabasesForConnection(id);
    if (isCurrent()) toast(t("sqlFile.newDatabaseCreated", { name }), 3000);
  } catch (error) {
    if (isCurrent()) toast(t("sqlFile.newDatabaseFailed", { message: formatError(error) }), { persistent: true });
  } finally {
    if (session === dialogGeneration) creatingDatabase.value = false;
  }
}

async function createSqliteTarget() {
  if (!isDesktopRuntime || executionLocked.value) return;
  creatingSqliteTarget.value = true;
  let savingConnectionId: string | undefined;
  try {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const path = await save({
      title: t("connection.createSqliteFile"),
      defaultPath: pendingSqliteTarget?.path ?? "database.db",
      filters: [{ name: "SQLite", extensions: SQLITE_DATABASE_FILE_EXTENSIONS }],
    });
    if (!path || !open.value) return;
    const { stat, writeFile } = await import("@tauri-apps/plugin-fs");
    const retry = pendingSqliteTarget?.path === path ? pendingSqliteTarget : undefined;
    const original = retry?.file;
    let file = original ? await stat(path).catch(() => undefined) : undefined;
    // Retry only the empty file created by this dialog. All other paths still require exclusive creation.
    const sameEmptyFile =
      original && file?.isFile && file.size === 0 && (original.ino != null || original.birthtime != null) && file.dev === original.dev && file.ino === original.ino && file.birthtime?.getTime() === original.birthtime?.getTime() && file.mtime?.getTime() === original.mtime?.getTime();
    if (!sameEmptyFile) {
      await writeFile(path, new Uint8Array(), { createNew: true });
      file = await stat(path).catch(() => undefined);
    }
    const id = retry?.id ?? uuid();
    const name = path.split(/[/\\]/).pop() || "database.db";
    pendingSqliteTarget = { id, path, file };
    savingConnectionId = id;
    await store.addConnection({ id, name, db_type: "sqlite", host: path, port: 0, username: "", password: "", database: "main" }, null);
    pendingSqliteTarget = undefined;
    savingConnectionId = undefined;
    if (!open.value) return;
    applyTarget({ connectionId: id, database: "main" });
    console.debug("[DBX][sql-file:sqlite-target-created]", { connectionId: id });
    toast(t("sqlFile.newDatabaseCreated", { name }), 3000);
  } catch (error) {
    if (savingConnectionId) console.warn("[DBX][sql-file:sqlite-target-save-failed]", { connectionId: savingConnectionId });
    toast(t("sqlFile.newDatabaseFailed", { message: formatError(error) }), { persistent: true });
  } finally {
    creatingSqliteTarget.value = false;
  }
}

async function loadDatabasesForConnection(id: string) {
  // Consume the prefill before awaiting. A second connection may expose the
  // same database and schema names while this request is still pending.
  const requestedTarget = pendingSchemaTarget;
  pendingSchemaTarget = undefined;
  const token = databaseLoadToken + 1;
  databaseLoadToken = token;
  databaseOptions.value = [];
  // Invalidate the previous connection's choices before waiting for the new one.
  ++schemaLoadToken;
  loadingSchemas.value = false;
  loadedSchemaKey = "";
  schemaOptions.value = [];
  targetSchema.value = "";

  if (!sqlConnections.value.some((c) => c.id === id)) {
    loadingDatabases.value = false;
    targetNamespace.value = "";
    return;
  }

  loadingDatabases.value = true;
  try {
    await store.ensureConnected(id);
    if (token !== databaseLoadToken) return;
    const connection = store.getConfig(id);
    if (!connection) {
      targetNamespace.value = "";
      return;
    }
    const names = await fetchSqlFileTargetOptions(id, connection, !!props.prefillDroppedPaths?.length);
    if (token !== databaseLoadToken) return;
    databaseOptions.value = names;
    targetNamespace.value = chooseNamespace(names, id);
    // The namespace watcher skips an unchanged value, so seed the schema list here
    // too: opening the dialog on a prefilled target would otherwise never load it.
    const database = targetNamespace.value.trim();
    if (database) {
      const preferred = requestedTarget?.connectionId === id && requestedTarget.database.trim() === database ? requestedTarget.schema : undefined;
      void loadSchemasForDatabase(id, database, preferred);
    }
  } catch {
    if (token !== databaseLoadToken) return;
    databaseOptions.value = [];
    targetNamespace.value = chooseNamespace([], id);
  } finally {
    if (token === databaseLoadToken) {
      loadingDatabases.value = false;
    }
  }
}

async function previewSelectedSqlFile(fileOrPath: string | File, selectedEncoding: SqlFileEncoding) {
  if (isTauriRuntime()) {
    return previewSqlFile(fileOrPath as string, selectedEncoding);
  }
  const file = fileOrPath as File;
  const uploadLimit = webSqlFileUploadMaxBytes.value;
  if (file.size > uploadLimit) {
    throw new Error(`File too large: ${file.size} bytes (max ${uploadLimit} bytes)`);
  }
  const { previewSqlFile: previewWebSqlFile } = await import("@/lib/backend/http");
  return previewWebSqlFile(file, selectedEncoding);
}

async function loadPreviews(filesOrPaths: Array<string | File>, resolveSelectedFileTarget = false) {
  if (executionLocked.value) return;
  selectedSources = [...filesOrPaths];
  const generation = ++previewGeneration;
  const selectedEncoding = encoding.value;
  previewError.value = "";
  loadingPreview.value = true;
  await releaseManagedPreviews();
  if (generation !== previewGeneration) return;
  previews.value = [];
  resetExecution();
  try {
    const nextPreviews: SqlFilePreview[] = [];
    for (const fileOrPath of filesOrPaths) {
      if (generation !== previewGeneration) return;
      nextPreviews.push(await previewSelectedSqlFile(fileOrPath, selectedEncoding));
    }
    if (generation !== previewGeneration) return;
    previews.value = nextPreviews;
    if (resolveSelectedFileTarget && !props.prefillConnectionId) {
      const firstPath = typeof filesOrPaths[0] === "string" && isSqlFilePath(filesOrPaths[0]) ? filesOrPaths[0] : undefined;
      const remembered = firstPath ? resolveExternalSqlFileTarget(firstPath, (id) => sqlConnections.value.some((c) => c.id === id), unassociatedExternalSqlFileTarget()) : undefined;
      if (remembered?.connectionId) {
        applyTarget(remembered);
      } else if (!connectionId.value) {
        applyTarget(activeTabExternalSqlFileTarget(queryStore.tabs, queryStore.activeTabId, (connectionId) => store.getConfig(connectionId)));
      }
    }
  } catch (e: any) {
    if (generation !== previewGeneration) return;
    previewError.value = e?.message || String(e);
    toast(previewError.value, 5000);
  } finally {
    if (generation === previewGeneration) loadingPreview.value = false;
  }
}

watch(
  encoding,
  async () => {
    if (!open.value || executionLocked.value) return;
    if (!previews.value.length) {
      if (selectedSources.length) await loadPreviews(selectedSources);
      return;
    }
    const generation = ++previewGeneration;
    const selectedEncoding = encoding.value;
    const current = [...previews.value];
    previewError.value = "";
    loadingPreview.value = true;
    resetExecution();
    try {
      const refreshed = await Promise.all(
        current.map(async (item) => ({
          ...item,
          ...(await refreshSqlFilePreview(item.packageFilePaths?.[0] ?? item.filePath, selectedEncoding)),
        })),
      );
      if (generation === previewGeneration) previews.value = refreshed;
    } catch (error: any) {
      if (generation === previewGeneration) previewError.value = error?.message || String(error);
    } finally {
      if (generation === previewGeneration) loadingPreview.value = false;
    }
  },
  { flush: "sync" },
);

async function releaseManagedPreviews() {
  const tokens = previews.value.flatMap((preview) => (preview.cleanupToken ? [preview.cleanupToken] : []));
  if (!tokens.length) return;
  previews.value = previews.value.filter((preview) => !preview.cleanupToken);
  try {
    const { releaseSqlFilePreview } = await import("@/lib/backend/api");
    await Promise.all(tokens.map((token) => releaseSqlFilePreview(token)));
  } catch (error: any) {
    toast(error?.message || String(error), 5000);
  }
}

async function selectFile() {
  if (executionLocked.value) return;
  if (!isTauriRuntime()) {
    fileInput.value?.click();
    return;
  }
  const session = dialogGeneration;
  selectingFile.value = true;
  try {
    const { open } = await import("@tauri-apps/plugin-dialog");
    if (session !== dialogGeneration) return;
    const selected = await open({
      multiple: true,
      filters: [{ name: "SQL package", extensions: ["sql", "gz", "zip", "nb3"] }],
    });
    if (session !== dialogGeneration) return;
    const paths = Array.isArray(selected) ? selected : selected ? [selected] : [];
    if (paths.length > 0) {
      await loadPreviews(paths, true);
    }
  } catch (e: any) {
    if (session === dialogGeneration) toast(e?.message || String(e), 5000);
  } finally {
    if (session === dialogGeneration) selectingFile.value = false;
  }
}

async function handleFileInputChange(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = "";
  if (files.length === 0 || executionLocked.value) return;
  selectingFile.value = true;
  try {
    await loadPreviews(files, true);
  } finally {
    selectingFile.value = false;
  }
}

async function listenProgress(id: string, handler: (next: SqlFileProgress) => void, onError?: (error: Error) => void): Promise<() => void> {
  if (isTauriRuntime()) {
    return listenSqlFileProgress(handler);
  }
  const { listenSqlFileProgressById } = await import("@/lib/sql/httpSqlFileProgress");
  return listenSqlFileProgressById(id, handler, onError);
}

function isTerminalProgress(status: SqlFileStatus): boolean {
  return status === "done" || status === "error" || status === "cancelled";
}

async function refreshTargetAfterImport(target: SqlFileExecutionTarget) {
  if (refreshedTarget.value) return;
  refreshedTarget.value = true;
  try {
    if (target.schema) {
      await store.refreshObjectListTreeNode(connectionId.value, target.database, target.schema);
    } else {
      await store.refreshDatabaseTreeNode(connectionId.value, target.database);
    }
  } catch (e: any) {
    toast(e?.message || String(e), 5000);
  }
}

async function startExecution() {
  if (!canStart.value || previews.value.length === 0) return;
  const generation = previewGeneration;
  const initialConnectionId = connectionId.value;
  const target = sqlFileExecutionTarget();
  // Await the unlock guard only when it can actually prompt/block (effectively
  // read-only); writable or already-unlocked connections stay synchronous so
  // the running state flips in the same tick as the click.
  if (connectionIsEffectivelyReadOnly(selectedConnection.value)) {
    if (!(await ensureReadOnlyWriteAccess({ connection: selectedConnection.value, source: t("readOnlyUnlock.sourceSqlFile"), treatAsMutation: true }))) return;
  }
  const productionContext = productionContextForDatabase(selectedConnection.value, target.database);
  if (productionContext.active) {
    // File previews are truncated, so production file execution is always reviewed instead of inferring safety from a partial preview.
    const confirmed = await productionSafetyStore.requestConfirmation({
      sql: previews.value
        .map((item) => item.preview)
        .join("\n\n")
        .slice(0, 20_000),
      connectionName: selectedConnection.value?.name,
      database: target.database,
      productionDatabases: productionContext.databases,
      source: t("production.sourceSqlFile"),
    });
    if (!confirmed) return;
  }

  // The confirmation applies only to the files and target the user reviewed.
  if (!canStart.value || generation !== previewGeneration) return;
  const currentTarget = sqlFileExecutionTarget();
  if (initialConnectionId !== connectionId.value || currentTarget.database !== target.database || currentTarget.schema !== target.schema) return;
  resetPerFileState();
  refreshedTarget.value = false;
  const batchId = uuid();
  executionId.value = batchId;
  running.value = true;
  cancelling.value = false;
  cancelRequested.value = false;
  executionStarted.value = false;
  terminalStatus.value = "running";
  terminalError.value = "";
  progress.value = null;
  activeExecutionTask.value = null;
  failureDetailsExpanded.value = false;
  const taskLabel = previews.value.length === 1 ? previews.value[0]!.fileName : `${previews.value[0]!.fileName} (+${previews.value.length - 1})`;
  activeExecutionTask.value = addSqlFileTask(batchId, taskLabel, filePathDisplay.value);
  let completedSuccessfully = false;
  let terminal: SqlFileProgress | null = null;

  try {
    await store.ensureConnected(connectionId.value);
    if (cancelRequested.value) {
      terminalStatus.value = "cancelled";
      return;
    }

    if (manualTransaction.value) {
      const sessionId = target.schema ? await beginManualTransaction(connectionId.value, target.database, target.schema) : await beginManualTransaction(connectionId.value, target.database);
      txnSessionId.value = sessionId;
      commitUncertain.value = false;
      if (disposed || cancelRequested.value) {
        terminalStatus.value = "cancelled";
        return;
      }
    }

    let resolveTerminalProgress: (progress: SqlFileProgress) => void = () => {};
    let rejectTerminalProgress: (error: Error) => void = () => {};
    const terminalProgress = new Promise<SqlFileProgress>((resolve, reject) => {
      resolveTerminalProgress = resolve;
      rejectTerminalProgress = reject;
    });
    const unlisten = await listenProgress(
      batchId,
      (next) => {
        if (next.executionId !== batchId) return;
        progress.value = next;
        terminalStatus.value = next.status;
        terminalError.value = next.error ?? terminalError.value;

        // Detect per-file boundary events from the backend (populated only
        // during multi-file execution).  The backend emits a file-start
        // event (status=Running, fileIndex set) and a file-done event
        // (status=StatementDone, fileIndex set, counters are diff-based).
        // Resolve user-visible names via displayFileNames (by fileIndex →
        // previews) so Web mode never shows server temp UUID paths.
        if (previews.value.length > 1) {
          const fi = next.fileIndex;
          if (fi != null) {
            const preview = previews.value[fi];
            const displayName = preview ? (displayFileNames.value.get(preview.filePath) ?? next.fileName ?? "") : (next.fileName ?? "");
            if (next.status === "running") {
              currentFileIndex.value = fi;
              currentFileName.value = displayName;
            } else if (next.status === "statementDone") {
              perFileResults.value[fi] = {
                fileName: displayName,
                statementIndex: next.statementIndex,
                successCount: next.successCount,
                failureCount: next.failureCount,
                affectedRows: next.affectedRows,
              };
              currentFileIndex.value = fi;
              currentFileName.value = displayName;
            }
          }
        }

        const taskProgress = txnSessionId.value && next.status === "done" ? { ...next, status: "running" as const, statementSummary: t("sqlFile.pendingTransaction") } : next;
        updateSqlFileTask(batchId, taskProgress, {
          fileIndex: currentFileIndex.value >= 0 ? currentFileIndex.value : previews.value.length === 1 ? 0 : undefined,
          fileName: currentFileName.value || (previews.value.length === 1 ? (displayFileNames.value.get(previews.value[0]!.filePath) ?? previews.value[0]!.fileName) : undefined),
        });
        if (next.status === "statementFailed") failureDetailsExpanded.value = true;

        if (isTerminalProgress(next.status)) {
          resolveTerminalProgress(next);
        }
      },
      rejectTerminalProgress,
    );

    try {
      if (cancelRequested.value) {
        terminalStatus.value = "cancelled";
        return;
      }
      executionStarted.value = true;
      const executionPaths = previews.value.flatMap((item) => item.packageFilePaths ?? [item.filePath]);
      await executeSqlFiles(
        {
          executionId: batchId,
          connectionId: connectionId.value,
          database: target.database,
          ...(target.schema ? { schema: target.schema } : {}),
          filePath: executionPaths[0]!,
          encoding: encoding.value,
          resolveIncludes: canResolveIncludes.value && resolveIncludes.value,
          continueOnError: !manualTransaction.value && continueOnError.value,
          ...(txnSessionId.value ? { txnSessionId: txnSessionId.value } : {}),
          ...(canDisableMysqlAutocommit.value && !manualTransaction.value && mysqlDisableAutocommit.value ? { mysqlDisableAutocommit: true } : {}),
          ...(restoreSelectedTables.value ? { selectedTables: selectedTables.value.map((table) => ({ ...table })) } : {}),
          partCooldownMs: previews.value.some((item) => item.packageFilePaths) ? 500 : 0,
          skipRelationalConstraints: skipRelationalConstraints.value,
        },
        executionPaths,
      );
      terminal = await terminalProgress;
      progress.value = terminal;
      if (terminal.status === "error") {
        throw new Error(terminal.error || "SQL file execution failed");
      }
      if (terminal.status === "cancelled") {
        cancelRequested.value = true;
      }
      completedSuccessfully = terminal.status === "done";
    } finally {
      executionStarted.value = false;
      unlisten();
    }

    if (completedSuccessfully) {
      if (isDesktopRuntime) {
        for (const item of previews.value) {
          if (item.filePath) {
            rememberExternalSqlFileTarget(item.filePath, {
              connectionId: connectionId.value,
              database: target.database,
              schema: target.schema,
            });
          }
        }
      }
      if (!txnSessionId.value) {
        await refreshTargetAfterImport(target);
        const finalProgress = terminal ?? progress.value;
        const failureCount = finalProgress?.failureCount ?? 0;
        if (failureCount > 0) {
          toast(t("sqlFile.completedWithErrors", { succeeded: finalProgress?.successCount ?? 0, failed: failureCount }), 5000);
        } else {
          toast(t("sqlFile.executeSuccess"), 3000);
          if (closeOnSuccess.value) {
            open.value = false;
          }
        }
      }
    }
  } catch (e: any) {
    terminalStatus.value = cancelRequested.value ? "cancelled" : "error";
    terminalError.value = e?.message || String(e);
    const lastProgress = progress.value as SqlFileProgress | null;
    updateSqlFileTask(batchId, {
      executionId: batchId,
      status: terminalStatus.value,
      statementIndex: lastProgress?.statementIndex ?? 0,
      successCount: lastProgress?.successCount ?? 0,
      failureCount: lastProgress?.failureCount ?? 0,
      affectedRows: lastProgress?.affectedRows ?? 0,
      elapsedMs: lastProgress?.elapsedMs ?? 0,
      statementSummary: lastProgress?.statementSummary ?? "",
      error: terminalError.value,
    });
    if (!cancelRequested.value) {
      toast(terminalError.value, 5000);
    }
  } finally {
    if (txnSessionId.value && (!completedSuccessfully || disposed || cancelRequested.value)) {
      await finishTransaction(false);
    }
    if (cancelRequested.value && !progress.value) {
      updateSqlFileTask(batchId, { executionId: batchId, status: "cancelled", statementIndex: 0, successCount: 0, failureCount: 0, affectedRows: 0, elapsedMs: 0, statementSummary: "" });
    }
    running.value = false;
    cancelling.value = false;
    executionStarted.value = false;
    await releaseManagedPreviews();
  }
}

async function cancelExecution() {
  if (!executionId.value || !running.value || cancelling.value) return;
  cancelRequested.value = true;
  cancelling.value = true;
  if (!executionStarted.value) return;
  try {
    const cancelled = await cancelSqlFileExecution(executionId.value);
    if (!cancelled) {
      throw new Error("Cancel request was not accepted");
    }
  } catch (e: any) {
    cancelRequested.value = false;
    cancelling.value = false;
    toast(e?.message || String(e), 5000);
  }
}

async function handleOpenChange(nextOpen: boolean) {
  if (!nextOpen && (creatingSqliteTarget.value || resolvingTransaction.value || (running.value && manualTransaction.value))) return;
  if (!nextOpen && txnSessionId.value) {
    if (!window.confirm(t("sqlFile.rollbackBeforeClose"))) return;
    if (!(await finishTransaction(false))) return;
  }
  open.value = nextOpen;
}

watch(connectionId, (id) => {
  loadDatabasesForConnection(id);
});

// A sidebar refresh and a drop can happen together. Let the open watcher
// initialize the target before recovering a missing connection.
watch(
  sqlConnections,
  () => {
    if (!open.value || executionLocked.value || selectedConnection.value) return;
    applyTarget(resolveInitialTarget());
  },
  { flush: "post" },
);

watch(
  open,
  (value) => {
    if (!value) {
      ++dialogGeneration;
      creatingDatabase.value = false;
      ++previewGeneration;
      ++databaseLoadToken;
      ++schemaLoadToken;
      if (!running.value) void releaseManagedPreviews();
      if (manualTransaction.value && running.value) void cancelExecution();
      else if (txnSessionId.value) void finishTransaction(false);
      return;
    }
    if (running.value || txnSessionId.value || resolvingTransaction.value) return;
    resetState();
    // Preselected files only load previews. Execution requires a separate click.
    if (props.prefillPreview) {
      previews.value = [props.prefillPreview];
    } else if (props.prefillDroppedPaths?.length) {
      void loadPreviews(props.prefillDroppedPaths);
    } else if (props.prefillFilePath) {
      void loadPreviews([props.prefillFilePath]);
    }
  },
  { immediate: true },
);
</script>

<template>
  <Dialog :open="open" @update:open="handleOpenChange">
    <DialogScrollContent class="flex max-h-[calc(var(--dbx-viewport-height)-6rem)] min-h-0 min-w-0 flex-col overflow-hidden sm:max-w-[860px]" :trap-focus="false" @interact-outside.prevent>
      <DialogHeader class="shrink-0">
        <DialogTitle class="flex items-center gap-2">
          <FileCode class="w-4 h-4" />
          {{ t("sqlFile.title") }}
        </DialogTitle>
      </DialogHeader>

      <!-- Keep terminal actions reachable while long previews and errors scroll inside the viewport. -->
      <div ref="scrollBodyRef" data-testid="sql-file-scroll-body" class="grid min-h-0 min-w-0 flex-1 gap-4 overflow-y-auto py-3" @scroll="handleScrollBodyScroll">
        <div class="min-w-0 space-y-3">
          <div class="text-xs font-medium text-muted-foreground uppercase tracking-wider">
            {{ t("sqlFile.file") }}
          </div>

          <div class="flex items-center gap-2">
            <input ref="fileInput" type="file" accept=".sql,.sql.gz,.zip,.nb3,text/sql,application/gzip,application/zip" multiple class="hidden" @change="handleFileInputChange" />
            <Input v-if="isDesktopRuntime" v-model="pathInput" :disabled="executionLocked" class="h-8 text-xs font-mono" :placeholder="t('sqlFile.selectSqlFile')" @keydown.enter="commitPathInputOnEnter" @blur="commitPathInput" />
            <Input v-else :model-value="filePathDisplay" readonly class="h-8 text-xs font-mono" :placeholder="t('sqlFile.selectSqlFile')" />
            <Button variant="outline" size="sm" class="h-8 shrink-0" :disabled="executionLocked || selectingFile" @click="selectFile">
              <Loader2 v-if="selectingFile || loadingPreview" class="w-3.5 h-3.5 mr-1.5 animate-spin" />
              <FolderOpen v-else class="w-3.5 h-3.5 mr-1.5" />
              {{ t("sqlFile.browse") }}
            </Button>
          </div>

          <div class="space-y-1.5">
            <Label for="sql-file-encoding" class="text-xs">{{ t("tableImport.encoding") }}</Label>
            <Select v-model="encoding" :disabled="executionLocked || selectingFile || loadingPreview">
              <SelectTrigger id="sql-file-encoding" class="h-8 text-xs"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem v-for="option in TABLE_IMPORT_ENCODING_OPTIONS" :key="option.value" :value="option.value">{{ t(option.labelKey) }}</SelectItem>
              </SelectContent>
            </Select>
            <p class="text-xs text-muted-foreground">{{ t("sqlFile.encodingHint") }}</p>
            <p v-if="previewError" class="break-words text-xs text-destructive" role="alert">{{ previewError }}</p>
            <p v-else-if="hasConnectionDirectives" class="break-words text-xs text-destructive" role="alert">{{ t("multiDbExecute.scriptRequired") }}</p>
          </div>

          <div v-if="previews.length" class="flex min-w-0 gap-3">
            <div v-if="previews.length > 1" class="flex w-48 shrink-0 flex-col rounded-md border bg-muted/20">
              <div class="flex shrink-0 items-center gap-2 rounded-t-md border-b bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                <FileCode class="w-3.5 h-3.5 shrink-0" />
                <span class="font-medium">{{ previews.length }}</span>
              </div>
              <!-- Keep this max-height in sync with the preview viewer so the list
                   matches the preview pane height and scrolls internally. -->
              <div class="max-h-[min(46vh,420px)] min-h-0 overflow-y-auto p-1">
                <Tooltip v-for="item in previews" :key="item.filePath">
                  <TooltipTrigger as-child>
                    <button type="button" class="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs" :class="item.filePath === activePreviewPath ? 'bg-primary/10 text-primary font-medium' : 'text-muted-foreground hover:bg-muted'" @click="activePreviewPath = item.filePath">
                      <FileCode class="w-3.5 h-3.5 shrink-0" />
                      <span class="min-w-0 flex-1 truncate">{{ displayFileNames.get(item.filePath) ?? item.fileName }}</span>
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="right" class="max-w-[360px] break-all">{{ tooltipText(item) }}</TooltipContent>
                </Tooltip>
              </div>
            </div>

            <div v-if="activePreview" class="min-w-0 flex-1 flex flex-col">
              <div class="flex items-center justify-between gap-3 rounded-t-md border border-b-0 px-3 py-2 text-xs bg-muted/40">
                <div class="min-w-0 flex items-center gap-2">
                  <FileCode class="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                  <span class="font-medium truncate">{{ displayFileNames.get(activePreview.filePath) ?? activePreview.fileName }}</span>
                </div>
                <div class="flex shrink-0 items-center gap-2 text-muted-foreground">
                  <span>{{ previewLineSummary(activePreview) }}</span>
                  <span class="h-3 w-px bg-border" />
                  <span>{{ formatBytes(activePreview.sizeBytes) }}</span>
                  <span v-if="activePreview.packagePartCount">{{ t("sqlFile.packageParts", { count: activePreview.packagePartCount }) }}</span>
                </div>
              </div>
              <div class="sql-file-preview-viewer max-w-full overflow-auto bg-muted/15 text-xs rounded-b-md border border-t-0" :class="previews.length === 1 ? 'min-h-56 max-h-[min(46vh,420px)]' : 'min-h-0 max-h-[min(46vh,420px)]'">
                <div class="flex min-h-full min-w-max items-stretch">
                  <div class="sticky left-0 z-10 shrink-0 select-none border-r bg-background-solid px-2 py-3 text-right font-mono leading-5 text-muted-foreground/70">
                    <div v-for="n in previewLineCount(activePreview)" :key="n">{{ n }}</div>
                  </div>
                  <pre class="min-w-0 flex-1 p-3 font-mono leading-5 whitespace-pre" v-html="activePreviewHtml"></pre>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div class="min-w-0 space-y-3">
          <div class="text-xs font-medium text-muted-foreground uppercase tracking-wider">
            {{ t("sqlFile.target") }}
          </div>

          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div class="space-y-1.5">
              <div class="flex items-center justify-between gap-2">
                <Label class="text-xs">{{ t("sqlFile.connection") }}</Label>
                <Button v-if="isDesktopRuntime" variant="ghost" size="sm" class="h-5 px-1.5 text-[11px]" data-sql-file-new-sqlite :disabled="executionLocked || selectingFile" @click="createSqliteTarget">
                  {{ t("connection.createSqliteFile") }}
                </Button>
              </div>
              <Select v-model="connectionId" :disabled="executionLocked" data-sql-file-connection>
                <SelectTrigger class="h-8 text-xs">
                  <div v-if="connectionId" class="flex items-center gap-1.5 min-w-0">
                    <ConnectionPickerIcon :connection="selectedConnection" class="w-3.5 h-3.5 shrink-0" />
                    <span class="truncate">{{ selectedConnection?.name ?? connectionId }}</span>
                  </div>
                  <SelectValue v-else :placeholder="t('sqlFile.selectConnection')" />
                </SelectTrigger>
                <SelectContent position="popper">
                  <SelectItem v-for="c in sqlConnections" :key="c.id" :value="c.id">
                    <div class="flex min-w-0 items-center gap-1.5">
                      <ConnectionPickerIcon :connection="c" class="w-3.5 h-3.5 shrink-0" />
                      <ConnectionGroupBadge :connection-id="c.id" />
                      <span class="min-w-0 flex-1 truncate">{{ c.name }}</span>
                    </div>
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div class="space-y-1.5">
              <div class="flex items-center justify-between gap-2">
                <Label class="text-xs">{{ t(namespacePickerListsSchemas ? "sqlFile.schema" : "sqlFile.database") }}</Label>
                <Button v-if="canCreateTargetDatabase && !newDatabaseOpen" variant="ghost" size="sm" class="h-5 px-1.5 text-[11px]" data-sql-file-new-database :disabled="executionLocked || loadingDatabases" @click="openNewDatabase">
                  {{ t("sqlFile.newDatabase") }}
                </Button>
              </div>
              <SearchableSelect
                :object-kind="namespacePickerListsSchemas ? 'SCHEMA' : 'DATABASE'"
                v-if="databaseOptions.length"
                v-model="targetNamespace"
                :options="databaseOptions"
                :placeholder="t(namespacePickerListsSchemas ? 'sqlFile.schemaPlaceholder' : 'sqlFile.selectDatabase')"
                :search-placeholder="t(namespacePickerListsSchemas ? 'transfer.searchSchema' : 'transfer.searchDatabase')"
                :empty-text="t('common.noResults')"
                :disabled="executionLocked || loadingDatabases"
                trigger-class="h-8 w-full justify-between text-xs"
                content-class="w-[var(--reka-popover-trigger-width)]"
              />
              <div v-else class="relative">
                <Input v-model="targetNamespace" class="h-8 text-xs" :disabled="executionLocked || loadingDatabases" :placeholder="t(namespacePickerListsSchemas ? 'sqlFile.schemaPlaceholder' : 'sqlFile.databasePlaceholder')" />
                <Loader2 v-if="loadingDatabases" class="absolute right-2 top-2 w-3.5 h-3.5 animate-spin text-muted-foreground" />
              </div>
            </div>

            <div v-if="canCreateTargetDatabase && newDatabaseOpen" class="flex items-center gap-1.5" data-sql-file-new-database-form>
              <Input v-model="newDatabaseName" class="h-8 min-w-0 flex-1 text-xs" :disabled="executionLocked" :placeholder="t('sqlFile.newDatabasePlaceholder')" @keydown.enter.prevent="createTargetDatabase" />
              <Button size="sm" class="h-8 shrink-0 text-xs" :disabled="executionLocked || loadingDatabases || !newDatabaseName.trim()" @click="createTargetDatabase">
                <Loader2 v-if="creatingDatabase" class="mr-1 h-3.5 w-3.5 animate-spin" />
                {{ t("sqlFile.newDatabaseCreate") }}
              </Button>
              <Button variant="outline" size="sm" class="h-8 shrink-0 text-xs" :disabled="executionLocked" @click="newDatabaseOpen = false">{{ t("common.cancel") }}</Button>
            </div>

            <div v-if="schemaPickerApplies" class="space-y-1.5" data-sql-file-schema>
              <Label class="text-xs">{{ t("sqlFile.schema") }}</Label>
              <div class="relative">
                <Select :model-value="targetSchema || defaultSchemaOption" :disabled="executionLocked || loadingSchemas || !targetNamespace.trim()" @update:model-value="targetSchema = String($event) === defaultSchemaOption ? '' : String($event)">
                  <SelectTrigger class="h-8 text-xs">
                    <SelectValue :placeholder="t('sqlFile.schemaPlaceholder')" />
                  </SelectTrigger>
                  <SelectContent position="popper">
                    <SelectItem :value="defaultSchemaOption">{{ t("sqlFile.schemaDefault") }}</SelectItem>
                    <SelectItem v-for="schema in namedSchemaOptions" :key="schema" :value="schema">{{ schema }}</SelectItem>
                  </SelectContent>
                </Select>
                <Loader2 v-if="loadingSchemas" class="pointer-events-none absolute right-7 top-2 w-3.5 h-3.5 animate-spin text-muted-foreground" />
              </div>
            </div>
          </div>
        </div>

        <div v-if="canSelectTables" class="min-w-0 space-y-2.5" data-table-restore>
          <Label class="text-xs">{{ t("sqlFile.restoreScope") }}</Label>
          <div class="flex items-center gap-4 text-xs">
            <label class="flex items-center gap-2"><input v-model="restoreSelectedTables" type="radio" :value="false" :disabled="executionLocked" name="sql-file-restore-scope" />{{ t("sqlFile.restoreAll") }}</label>
            <label class="flex items-center gap-2"><input v-model="restoreSelectedTables" type="radio" :value="true" :disabled="executionLocked" name="sql-file-restore-scope" />{{ t("sqlFile.restoreSelectedTables") }}</label>
          </div>
          <template v-if="restoreSelectedTables">
            <p class="text-xs text-muted-foreground">{{ t("sqlFile.restoreTablesOnly") }}</p>
            <div v-if="loadingTables" class="flex items-center gap-2 text-xs" role="status"><Loader2 class="h-3.5 w-3.5 animate-spin" />{{ t("sqlFile.scanningTables") }}</div>
            <p v-else-if="tableScanError" class="break-words text-xs text-destructive" role="alert">{{ tableScanError }}</p>
            <template v-else>
              <Input v-model="tableSearch" :placeholder="t('sqlFile.searchBackupTables')" :aria-label="t('sqlFile.searchBackupTables')" :disabled="executionLocked" class="h-8 text-xs" />
              <div class="flex items-center justify-between gap-3 text-xs">
                <label class="flex items-center gap-2"><input type="checkbox" :checked="allFilteredTablesSelected" :disabled="executionLocked || filteredBackupTables.length === 0" @change="toggleFilteredTables" />{{ t("sqlFile.selectVisibleTables") }}</label>
                <span>{{ t("sqlFile.selectedTableCount", { selected: selectedTables.length, total: backupTables.length }) }}</span>
              </div>
              <div class="max-h-44 overflow-y-auto border rounded-md p-2 text-xs">
                <label v-for="table in filteredBackupTables" :key="tableKey(table)" class="flex min-w-0 items-center gap-2 py-1">
                  <input type="checkbox" :checked="selectedTableKeys.has(tableKey(table))" :disabled="executionLocked" @change="toggleTable(table)" />
                  <ObjectIcon kind="TABLE" /><span class="min-w-0 break-all">{{ tableLabel(table) }}</span>
                </label>
                <p v-if="filteredBackupTables.length === 0" class="text-muted-foreground">{{ t("sqlFile.noBackupTables") }}</p>
              </div>
            </template>
          </template>
        </div>

        <div class="min-w-0 space-y-2.5">
          <div class="text-xs font-medium text-muted-foreground uppercase tracking-wider">
            {{ t("sqlFile.options") }}
          </div>

          <div v-if="canUseManualTransaction" class="space-y-1">
            <label class="flex items-center gap-2 text-xs">
              <input v-model="manualTransaction" type="checkbox" class="size-3.5 shrink-0 accent-primary" :disabled="executionLocked" :aria-describedby="manualTransaction ? manualTransactionHintId : undefined" />
              <span>{{ t("toolbar.manualTransaction") }}</span>
            </label>
            <p v-if="manualTransaction" :id="manualTransactionHintId" class="ps-5.5 text-xs text-muted-foreground">{{ t("sqlFile.manualTransactionHint") }}</p>
          </div>
          <div v-if="canDisableMysqlAutocommit && !manualTransaction" class="space-y-1">
            <label class="flex items-center gap-2 text-xs">
              <input v-model="mysqlDisableAutocommit" type="checkbox" class="size-3.5 shrink-0 accent-primary" :disabled="executionLocked" :aria-describedby="mysqlDisableAutocommit ? mysqlDisableAutocommitHintId : undefined" />
              <span>{{ t("sqlFile.mysqlDisableAutocommit") }}</span>
            </label>
            <p v-if="mysqlDisableAutocommit" :id="mysqlDisableAutocommitHintId" class="ps-5.5 text-xs text-muted-foreground">{{ t("sqlFile.mysqlDisableAutocommitHint") }}</p>
          </div>
          <div v-if="isDesktopRuntime" class="space-y-1">
            <label class="flex items-center gap-2 text-xs">
              <input v-model="resolveIncludes" type="checkbox" class="size-3.5 shrink-0 accent-primary" :disabled="executionLocked || !canResolveIncludes" :aria-describedby="resolveIncludes ? resolveIncludesHintId : undefined" />
              <span>{{ t("sqlFile.resolveIncludes") }}</span>
            </label>
            <p v-if="resolveIncludes" :id="resolveIncludesHintId" class="ps-5.5 text-xs text-muted-foreground">{{ t("sqlFile.resolveIncludesHint") }}</p>
          </div>
          <label class="flex items-center gap-2 text-xs">
            <input :checked="!manualTransaction && continueOnError" type="checkbox" class="size-3.5 shrink-0 accent-primary" :disabled="executionLocked || manualTransaction" @change="continueOnError = ($event.target as HTMLInputElement).checked" />
            <span>{{ t("sqlFile.continueOnError") }}</span>
          </label>
          <label v-if="supportsRelationalConstraintBypass" class="flex items-center gap-2 text-xs">
            <input v-model="skipRelationalConstraints" type="checkbox" class="size-3.5 shrink-0 accent-primary" :disabled="executionLocked || manualTransaction" />
            <span>{{ t("sqlFile.skipRelationalConstraints") }}</span>
          </label>
          <label class="flex items-center gap-2 text-xs">
            <input v-model="closeOnSuccess" type="checkbox" class="size-3.5 shrink-0 accent-primary" :disabled="executionLocked" />
            <span>{{ t("sqlFile.closeOnSuccess") }}</span>
          </label>
        </div>

        <div v-if="running || terminalStatus !== 'idle' || progress" class="min-w-0 space-y-3">
          <div class="flex items-center justify-between gap-3 text-xs">
            <div class="flex items-center gap-1.5 min-w-0" :class="statusTone">
              <component :is="statusIcon" class="w-3.5 h-3.5 shrink-0" :class="{ 'animate-spin': running }" />
              <span class="font-medium truncate">
                {{ cancelling ? t("sqlFile.cancelling") : statusLabel(terminalStatus) }}
              </span>
            </div>
            <span v-if="progress" class="text-muted-foreground shrink-0">
              {{ formatElapsed(progress.elapsedMs) }}
            </span>
          </div>

          <SqlFileProgressIndicator :status="terminalStatus" :bytes-read="progress?.bytesRead" :total-bytes="progress?.totalBytes" :phase="progress?.phase" />

          <div v-if="running && previews.length > 1 && currentFileIndex >= 0" class="flex items-center gap-1.5 text-xs text-muted-foreground">
            <FileCode class="w-3.5 h-3.5 shrink-0" />
            <span class="truncate tabular-nums">{{ t("sqlFile.fileProgress", { current: currentFileIndex + 1, total: previews.length }) }} — {{ currentFileName }}</span>
          </div>

          <template v-if="!running && previews.length > 1 && perFileResults.length > 0">
            <div class="max-h-[min(22vh,200px)] min-w-0 overflow-y-auto rounded-md border text-xs">
              <!-- Keep aggregate columns readable when a file name is long. -->
              <table class="w-full table-fixed">
                <colgroup>
                  <col />
                  <col class="w-[4.5rem]" />
                  <col class="w-[4.5rem]" />
                  <col class="w-[4.5rem]" />
                  <col class="w-[5.5rem]" />
                </colgroup>
                <thead class="sticky top-0 z-10 border-b border-border bg-muted text-foreground shadow-[0_1px_4px_rgb(0_0_0_/_0.06)]">
                  <tr>
                    <th class="px-2.5 py-2 text-left font-semibold">{{ t("sqlFile.fileColumn") }}</th>
                    <th class="px-2 py-2 text-right font-semibold whitespace-nowrap">{{ t("sqlFile.statement") }}</th>
                    <th class="px-2 py-2 text-right font-semibold whitespace-nowrap">{{ t("sqlFile.succeeded") }}</th>
                    <th class="px-2 py-2 text-right font-semibold whitespace-nowrap">{{ t("sqlFile.failed") }}</th>
                    <th class="px-2.5 py-2 text-right font-semibold whitespace-nowrap">{{ t("sqlFile.affectedRows") }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="(item, index) in perFileResults" :key="index" class="border-t">
                    <td class="px-2.5 py-1.5 truncate" :title="item.fileName">{{ item.fileName }}</td>
                    <td class="px-2 py-1.5 text-right tabular-nums">{{ item.statementIndex }}</td>
                    <td class="px-2 py-1.5 text-right tabular-nums text-green-600">{{ item.successCount }}</td>
                    <td class="px-2 py-1.5 text-right tabular-nums" :class="{ 'text-destructive': item.failureCount > 0 }">{{ item.failureCount }}</td>
                    <td class="px-2.5 py-1.5 text-right tabular-nums">{{ item.affectedRows.toLocaleString() }}</td>
                  </tr>
                </tbody>
                <tfoot class="sticky bottom-0 z-10 border-t-2 border-primary/35 bg-muted font-semibold text-foreground shadow-[0_-2px_6px_rgb(0_0_0_/_0.08)]">
                  <tr>
                    <th scope="row" class="px-2.5 py-2 text-left">{{ t("sqlFile.totalFiles", { count: perFileResults.length }) }}</th>
                    <td class="px-2 py-2 text-right tabular-nums font-bold">{{ progress?.statementIndex ?? 0 }}</td>
                    <td class="px-2 py-2 text-right tabular-nums font-bold text-green-600">{{ progress?.successCount ?? 0 }}</td>
                    <td class="px-2 py-2 text-right tabular-nums font-bold" :class="{ 'text-destructive': (progress?.failureCount ?? 0) > 0 }">{{ progress?.failureCount ?? 0 }}</td>
                    <td class="px-2.5 py-2 text-right tabular-nums font-bold">{{ (progress?.affectedRows ?? 0).toLocaleString() }}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </template>

          <template v-else>
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
              <div class="border rounded-md px-2 py-1.5 min-w-0">
                <div class="text-muted-foreground truncate">{{ t("sqlFile.statement") }}</div>
                <div class="font-medium truncate tabular-nums">{{ progress?.statementIndex ?? 0 }}</div>
              </div>
              <div class="border rounded-md px-2 py-1.5 min-w-0">
                <div class="text-muted-foreground truncate">{{ t("sqlFile.succeeded") }}</div>
                <div class="font-medium text-green-600 truncate tabular-nums">
                  {{ progress?.successCount ?? 0 }}
                </div>
              </div>
              <div class="border rounded-md px-2 py-1.5 min-w-0">
                <div class="text-muted-foreground truncate">{{ t("sqlFile.failed") }}</div>
                <div class="font-medium text-destructive truncate tabular-nums">
                  {{ progress?.failureCount ?? 0 }}
                </div>
              </div>
              <div class="border rounded-md px-2 py-1.5 min-w-0">
                <div class="text-muted-foreground truncate">{{ t("sqlFile.affectedRows") }}</div>
                <div class="font-medium truncate tabular-nums">
                  {{ (progress?.affectedRows ?? 0).toLocaleString() }}
                </div>
              </div>
            </div>
          </template>

          <div v-if="progress?.statementSummary" class="space-y-1">
            <Label class="text-xs">{{ t("sqlFile.currentStatement") }}</Label>
            <div class="max-h-20 max-w-full overflow-auto rounded-md border bg-muted/15 p-2 text-xs font-mono whitespace-pre">
              {{ progress.statementSummary }}
            </div>
          </div>

          <!-- The list is capped in memory while the backend log keeps every
               failed statement, so the export/copy actions live in the shared
               component that also renders these rows (dbx#11619). -->
          <FailureDetailsList
            v-if="sqlFileFailureCount > 0"
            v-model:expanded="failureDetailsExpanded"
            :execution-id="executionId || activeExecutionTask?.exportId || undefined"
            :failures="sqlFileFailures"
            :omitted="activeExecutionTask?.sqlFileFailuresOmitted ?? 0"
            :file-name-hint="failureLogFileNameHint"
            variant="dialog"
          />

          <div v-if="unlistedTerminalError" class="max-w-full overflow-auto rounded-md border bg-destructive/5 p-2 text-xs text-destructive whitespace-pre-wrap">
            {{ translateBackendError(t, unlistedTerminalError) }}
          </div>
        </div>
      </div>

      <DialogFooter class="shrink-0">
        <template v-if="running">
          <p v-if="manualTransaction" class="mr-auto text-xs text-muted-foreground">{{ t("sqlFile.manualCancelHint") }}</p>
          <Button v-else variant="outline" size="sm" @click="handleOpenChange(false)">
            {{ t("sqlFile.runInBackground") }}
          </Button>
          <Button variant="destructive" size="sm" class="w-32" :disabled="cancelling" @click="cancelExecution">
            <Loader2 v-if="cancelling" class="w-3.5 h-3.5 mr-1.5 animate-spin" />
            <X v-else class="w-3.5 h-3.5 mr-1.5" />
            {{ cancelling ? t("sqlFile.cancelling") : t("sqlFile.cancel") }}
          </Button>
        </template>
        <template v-else-if="txnSessionId">
          <p class="mr-auto text-xs text-muted-foreground">{{ t("sqlFile.pendingTransaction") }}</p>
          <!-- Preserve the whole cancel hit area when execution finishes. -->
          <Button size="sm" :disabled="resolvingTransaction || commitUncertain || terminalStatus !== 'done'" @click="finishTransaction(true)">{{ t("toolbar.commit") }}</Button>
          <Button variant="outline" size="sm" class="w-32" :disabled="resolvingTransaction" @click="finishTransaction(false)">{{ t("toolbar.rollback") }}</Button>
        </template>
        <template v-else>
          <Button variant="outline" size="sm" @click="handleOpenChange(false)">
            {{ t("common.close") }}
          </Button>
          <Button size="sm" :disabled="!canStart" @click="startExecution">
            <Play class="w-3.5 h-3.5 mr-1.5" />
            {{ t("sqlFile.execute") }}
          </Button>
        </template>
      </DialogFooter>
    </DialogScrollContent>
  </Dialog>
</template>
