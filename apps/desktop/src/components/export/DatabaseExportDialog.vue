<script setup lang="ts">
import ObjectIcon from "@/components/icons/ObjectIcon.vue";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Dialog, DialogHeader, DialogTitle, DialogFooter, DialogContent } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useConnectionStore } from "@/stores/connectionStore";
import { mysqlDataCharsetEnabled } from "@/lib/connection/mysqlDataCharset";
import DatabaseIcon from "@/components/icons/DatabaseIcon.vue";
import ConnectionGroupBadge from "@/components/connection/ConnectionGroupBadge.vue";
import * as api from "@/lib/backend/api";
import type { DatabaseExportSelectedObject, ExportProgress } from "@/lib/backend/api";
import { isKnownBaseTableType } from "@/lib/table/tableEditing";
import { isSchemaAware, isSingleDatabase } from "@/lib/database/databaseFeatureSupport";
import { databaseOptionsForConnection, fetchNamespaceOptionsForConnection } from "@/composables/useDatabaseOptions";
import { buildAllDatabaseExportPlan, filterExportableSchemas, generateDatabaseExportId, runDatabaseExportUntilTerminal, runWithDatabaseBackupSnapshot, shouldUseDatabaseBackupSnapshot, type AllDatabaseExportPlanItem } from "@/lib/export/databaseExport";
import { buildSelectedTablesPayload, databaseExportSelectedObjectsRequest, isDatabaseExportTableSelectionValid, splitDatabaseExportObjectSelection } from "@/lib/export/databaseExportSelection";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { promptExportSavePath } from "@/lib/export/exportPath";
import { useToast } from "@/composables/useToast";
import { Input } from "@/components/ui/input";
import { Download, Square, CheckSquare, Search, X, Loader2, Wrench, FolderOpen } from "@lucide/vue";
import { formatDataTransferDuration, useExportTracker } from "@/composables/useExportTracker";
import { isQueryTimeoutErrorMessage } from "@/lib/sql/queryError";
import type { SqlInsertDialect, SqlInsertMode } from "@/lib/export/sqlInsertMode";
import { revealExportedPath } from "@/lib/export/exportPath";
import { translateBackendError } from "@/i18n/backend-errors";
import {
  databaseExportFileStem,
  DEFAULT_DATABASE_EXPORT_OPTIONS,
  loadSavedDatabaseExportOptions,
  MAX_ROWS_PER_TABLE_LIMIT,
  MAX_SPLIT_SQL_PART_MB,
  MIN_ROWS_PER_TABLE_LIMIT,
  MIN_SPLIT_SQL_PART_MB,
  normalizeRowsPerTableLimit,
  saveDatabaseExportOptions,
  sortDatabaseTableNames,
} from "@/lib/export/databaseExportOptions";
import { notifyExportComplete } from "@/lib/export/exportReveal";
import ExportExecutionMode from "@/components/export/ExportExecutionMode.vue";
import { getDefaultExportExecutionMode } from "@/lib/export/exportExecutionMode";
import type { ManualExportMode } from "@/lib/export/manualExportQueue";
import type { ExportTask } from "@/composables/useExportTracker";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { SnapshotCompletionError } from "@/lib/export/snapshotCompletion";
import { filterTableNames } from "./databaseExportTableFilter";

const { t } = useI18n();
const { toast } = useToast();
const exportTracker = useExportTracker();
const { addDatabaseExportTask, updateDatabaseExportTask } = exportTracker;
const open = defineModel<boolean>("open", { default: false });
const store = useConnectionStore();

const props = defineProps<{
  prefillConnectionId?: string;
  prefillDatabase?: string;
  prefillSchema?: string;
  prefillTable?: string;
  prefillTables?: string[];
  prefillObjects?: DatabaseExportSelectedObject[];
  prefillAllDatabases?: boolean;
  singleTableSql?: boolean;
}>();

const emit = defineEmits<{
  openConnectionSettings: [connectionId: string];
}>();

// Connection / Database / Schema selectors
const connectionId = ref("");
const database = ref("");
const databases = ref<string[]>([]);
const selectedDatabases = ref<string[]>([]);
const databaseFilter = ref("");
const schema = ref("");
const schemas = ref<string[]>([]);
const loadingMeta = ref(false);
const tables = ref<string[]>([]);
const selectedTables = ref<string[]>([]);
// Set when the dialog opens with objects picked in the object browser: the picked
// objects the table list cannot show (routines, sequences, packages, ...). The whole
// selection is then sent as typed `selectedObjects` (#13940).
const selectedOtherObjects = ref<DatabaseExportSelectedObject[] | null>(null);
const viewNames = ref<ReadonlySet<string>>(new Set());
const loadingTables = ref(false);
const singleTableFingerprint = ref("");
const tableFilter = ref("");
const filteredTables = computed(() => {
  return filterTableNames(tables.value, tableFilter.value);
});
const tableError = ref<string | null>(null);
const POSTGRES_ALL_SCHEMAS = "__DBX_ALL_SCHEMAS__";

// Options
const savedOptions = loadSavedDatabaseExportOptions();
const includeStructure = ref(savedOptions.includeStructure);
const includeData = ref(savedOptions.includeData);
const insertDialect = ref<SqlInsertDialect>(savedOptions.insertDialect);
const insertMode = ref<SqlInsertMode>(savedOptions.insertMode);
const includeObjects = ref(savedOptions.includeObjects);
const includeCreateDatabase = ref(savedOptions.includeCreateDatabase);
const dropTableIfExists = ref(savedOptions.dropTableIfExists);
const omitAutoIncrement = ref(savedOptions.omitAutoIncrement);
const omitDatabaseQualifier = ref(savedOptions.omitDatabaseQualifier);
const preserveOriginalLanguage = ref(savedOptions.preserveOriginalLanguage);
const splitSqlOutput = ref(savedOptions.splitSqlOutput);
const splitSqlPartMaxMb = ref(savedOptions.splitSqlPartMaxMb);
const limitRowsPerTable = ref(savedOptions.limitRowsPerTable);
const rowsPerTableLimitInput = ref<string>(savedOptions.rowsPerTableLimit.toString());
const rowLimitSortColumnInput = ref(savedOptions.rowLimitSortColumn);
const rowLimitSortDescending = ref(savedOptions.rowLimitSortDescending);
const executionMode = ref<ManualExportMode>("immediate");
const desktopTaskStatus = ref<ExportTask["status"] | null>(null);
let disposed = false;

function applyStoredExportOptions() {
  const saved = props.singleTableSql ? { ...DEFAULT_DATABASE_EXPORT_OPTIONS, includeObjects: false } : loadSavedDatabaseExportOptions();
  includeStructure.value = saved.includeStructure;
  includeData.value = saved.includeData;
  insertDialect.value = saved.insertDialect;
  insertMode.value = saved.insertMode;
  includeObjects.value = saved.includeObjects;
  includeCreateDatabase.value = saved.includeCreateDatabase;
  dropTableIfExists.value = saved.dropTableIfExists;
  omitAutoIncrement.value = saved.omitAutoIncrement;
  omitDatabaseQualifier.value = saved.omitDatabaseQualifier;
  preserveOriginalLanguage.value = saved.preserveOriginalLanguage;
  splitSqlOutput.value = saved.splitSqlOutput;
  splitSqlPartMaxMb.value = saved.splitSqlPartMaxMb;
  limitRowsPerTable.value = saved.limitRowsPerTable;
  rowsPerTableLimitInput.value = saved.rowsPerTableLimit.toString();
  rowLimitSortColumnInput.value = saved.rowLimitSortColumn;
  rowLimitSortDescending.value = saved.rowLimitSortDescending;
}

function persistExportOptions() {
  saveDatabaseExportOptions({
    includeStructure: includeStructure.value,
    includeData: includeData.value,
    insertDialect: insertDialect.value,
    insertMode: insertMode.value,
    includeObjects: includeObjects.value,
    includeCreateDatabase: includeCreateDatabase.value,
    dropTableIfExists: dropTableIfExists.value,
    omitAutoIncrement: omitAutoIncrement.value,
    omitDatabaseQualifier: omitDatabaseQualifier.value,
    preserveOriginalLanguage: preserveOriginalLanguage.value,
    splitSqlOutput: splitSqlOutput.value,
    splitSqlPartMaxMb: normalizedSplitSqlPartMaxMb(),
    limitRowsPerTable: limitRowsPerTable.value,
    rowsPerTableLimit: normalizedRowsPerTableLimit(),
    rowLimitSortColumn: rowLimitSortColumnInput.value.trim(),
    rowLimitSortDescending: rowLimitSortDescending.value,
  });
}
// `AUTO_INCREMENT` stripping is a MySQL-only DDL transform (backend gates on
// db_type == mysql, which also covers MariaDB / TiDB / OceanBase-MySQL-mode).
const isMysqlFamily = computed(() => store.getConfig(connectionId.value)?.db_type === "mysql");
const isPostgresFamily = computed(() => store.getConfig(connectionId.value)?.db_type === "postgres");
const isPostgresAllSchemas = computed(() => store.getConfig(connectionId.value)?.db_type === "postgres" && schema.value === POSTGRES_ALL_SCHEMAS);
const canSplitSqlByTable = computed(() => (exportAllDatabases.value || !isPostgresAllSchemas.value) && (includeStructure.value || includeData.value));
const splitSqlBySize = computed(() => splitSqlOutput.value === true);
const splitSqlByTable = computed(() => canSplitSqlByTable.value && splitSqlOutput.value === "table");
const sqlOutputIsZip = computed(() => splitSqlBySize.value || splitSqlByTable.value);
const sqlSplitOptions = computed<Pick<api.DatabaseExportRequest, "splitMaxMb" | "outputCompression">>(() => {
  if (splitSqlByTable.value) return { outputCompression: "zipByTable" };
  return splitSqlBySize.value ? { splitMaxMb: normalizedSplitSqlPartMaxMb() } : {};
});

// Export state
const isExporting = ref(false);
const exportProgress = ref<ExportProgress | null>(null);
const exportId = ref("");
const exportDone = ref(false);
const exportError = ref<string | null>(null);
const exportWarning = ref<string | null>(null);
const exportCancelled = ref(false);
const exportStartedAt = ref<number | null>(null);
const exportFinishedAt = ref<number | null>(null);
const exportFilePath = ref("");
const isRevealing = ref(false);
const canRevealFile = computed(() => exportDone.value && !!exportFilePath.value && isTauriRuntime());

async function revealExportFile() {
  if (!exportFilePath.value || isRevealing.value) return;
  isRevealing.value = true;
  try {
    await revealExportedPath(exportFilePath.value);
  } catch (error) {
    toast(t("exportProgress.openFolderFailed", { message: translateBackendError(t, error) }), 5000);
  } finally {
    isRevealing.value = false;
  }
}

const currentTime = ref(Date.now());
const pendingPrefillTable = ref("");
const pendingPrefillTables = ref<string[]>([]);
const pendingPrefillObjects = ref<DatabaseExportSelectedObject[]>([]);
const exportAllDatabases = ref(false);
const batchDatabaseIndex = ref(0);
const batchDatabaseTotal = ref(0);
const batchRowsExported = ref(0);
const activeDatabaseExportId = ref("");

let elapsedTimer: ReturnType<typeof setInterval> | undefined;
onMounted(() => {
  elapsedTimer = setInterval(() => {
    currentTime.value = Date.now();
  }, 1000);
});
onBeforeUnmount(() => {
  disposed = true;
  if (elapsedTimer) clearInterval(elapsedTimer);
});

function finishExportTiming() {
  exportFinishedAt.value ??= Date.now();
}

const exportElapsedText = computed(() => {
  if (exportStartedAt.value === null) return "";
  return formatDataTransferDuration((exportFinishedAt.value ?? currentTime.value) - exportStartedAt.value);
});

const sqlConnections = computed(() => store.connections.filter((c) => !["redis", "mongodb", "elasticsearch", "easysearch", "meilisearch", "solr", "couchdb", "qdrant", "milvus", "weaviate", "chromadb", "etcd", "zookeeper", "consul", "mq", "nacos", "salesforce"].includes(c.db_type)));

const canExport = computed(() => {
  if (mysqlDataCharsetEnabled(store.getConfig(connectionId.value))) return false;
  if (props.singleTableSql) {
    const config = store.getConfig(connectionId.value);
    if (!config || connectionConfigFingerprint(config) !== singleTableFingerprint.value || isPostgresAllSchemas.value || selectedTables.value.length !== 1 || selectedTables.value[0] !== props.prefillTable) return false;
  }
  const hasContent = includeStructure.value || includeData.value || includeObjects.value;
  if (!connectionId.value || !hasContent || isExporting.value) return false;
  if (exportAllDatabases.value) return selectedDatabases.value.length > 0 && !loadingMeta.value;
  if (isPostgresAllSchemas.value) return database.value && schemas.value.length > 0 && !loadingMeta.value;
  return (
    database.value &&
    schema.value &&
    !loadingTables.value &&
    !tableError.value &&
    (selectedOtherObjects.value
      ? // Picked routines, sequences and packages are only exported with "include objects".
        selectedTables.value.length > 0 || (includeObjects.value && selectedOtherObjects.value.length > 0)
      : isDatabaseExportTableSelectionValid({
          allTableCount: tables.value.length,
          selectedTableCount: selectedTables.value.length,
          includeStructure: includeStructure.value,
          includeData: includeData.value,
        }))
  );
});

function selectedTablesRequest(): string[] | undefined {
  if (isPostgresAllSchemas.value || selectedOtherObjects.value) return undefined;
  return includeStructure.value || includeData.value ? buildSelectedTablesPayload(tables.value, selectedTables.value) : undefined;
}

function selectedObjectsRequest(): DatabaseExportSelectedObject[] | undefined {
  if (isPostgresAllSchemas.value || !selectedOtherObjects.value) return undefined;
  return databaseExportSelectedObjectsRequest(selectedTables.value, viewNames.value, selectedOtherObjects.value);
}

const selectedObjectCount = computed(() => selectedTables.value.length + (selectedOtherObjects.value?.length ?? 0));
const selectedObjectNames = () => [...selectedTables.value, ...(selectedOtherObjects.value ?? []).map((object) => object.name)];

const selectedTableSet = computed(() => new Set(selectedTables.value));
const selectedDatabaseSet = computed(() => new Set(selectedDatabases.value));
const filteredDatabases = computed(() => {
  const q = databaseFilter.value.trim().toLowerCase();
  if (!q) return databases.value;
  return databases.value.filter((name) => name.toLowerCase().includes(q));
});

function connectionIconType(connId: string) {
  const config = store.getConfig(connId);
  return config?.driver_profile || config?.db_type || "mysql";
}

// 当前连接是否为单数据库架构（达梦、Oracle 等），这类数据库的"源数据库"与"Schema"没有层级关系
const isSingleDb = computed(() => {
  if (!connectionId.value) return false;
  const config = store.getConfig(connectionId.value);
  return isSingleDatabase(config?.db_type);
});

function sanitizeFileName(value: string): string {
  return (value || "database").replace(/[\\/:*?"<>|]+/g, "_").trim() || "database";
}

function joinExportPath(directory: string, fileName: string): string {
  const separator = directory.includes("\\") ? "\\" : "/";
  return `${directory.replace(/[\\/]+$/, "")}${separator}${fileName}`;
}

function normalizedSplitSqlPartMaxMb(): number {
  const value = Number(splitSqlPartMaxMb.value);
  if (!Number.isFinite(value)) return 100;
  return Math.min(MAX_SPLIT_SQL_PART_MB, Math.max(MIN_SPLIT_SQL_PART_MB, Math.round(value)));
}

/**
 * The rows-per-table cap as the request carries it: `undefined` when the user
 * did not enable the limit, a positive safe integer otherwise. Invalid or blank
 * input falls back to the smallest cap instead of silently disabling the
 * enabled toggle.
 */
function rowsPerTableLimitRequest(): number | undefined {
  if (!limitRowsPerTable.value) return undefined;
  return normalizeRowsPerTableLimit(Number(rowsPerTableLimitInput.value));
}

/** The rows-per-table cap as the preference stores it, so a reload keeps the user's intent. */
function normalizedRowsPerTableLimit(): number {
  return normalizeRowsPerTableLimit(Number(rowsPerTableLimitInput.value));
}

/**
 * Sort column for the per-table cap (review on #14799): `undefined` when the
 * limit is off or the field is blank — blank keeps the existing read order.
 */
function rowLimitSortColumnRequest(): string | undefined {
  if (!limitRowsPerTable.value) return undefined;
  return rowLimitSortColumnInput.value.trim() || undefined;
}

/**
 * Direction for the sort column; only carried when a column is set, so the
 * backend never applies a direction to the default read order.
 */
function rowLimitSortDescendingRequest(): boolean | undefined {
  if (rowLimitSortColumnRequest() === undefined) return undefined;
  return rowLimitSortDescending.value;
}

// Lenient exports write per-object failures into the SQL file as `-- ERROR`
// comments and still finish; completion must warn instead of reporting plain
// success (#8184).
function toastDatabaseExportCompletion(errorCount: number, errorSummary: string | null, filePath?: string | null) {
  if (errorCount > 0) {
    notifyExportComplete({
      filePath,
      message: t("databaseExport.exportSuccessWithErrors", { count: errorCount, firstError: errorSummary ?? "" }),
      openFolderLabel: t("exportProgress.openFolder"),
      toast,
      duration: 8000,
    });
    return;
  }
  notifyExportComplete({
    filePath,
    message: t("databaseExport.exportSuccess"),
    openFolderLabel: t("exportProgress.openFolder"),
    toast,
    duration: 3000,
  });
}

const canChangeQueryTimeout = computed(() => !!connectionId.value && !!exportWarning.value && isQueryTimeoutErrorMessage(exportWarning.value));

async function loadDatabases(connId: string) {
  if (!connId) return;
  loadingMeta.value = true;
  try {
    await store.ensureConnected(connId);
    const config = store.getConfig(connId);
    let names: string[];
    if (config?.db_type === "dameng") {
      // 达梦的"数据库"概念对应 schema，使用 fetchNamespaceOptionsForConnection
      // 内部已正确处理达梦：通过 listSchemas 获取 schema 列表而非用户列表
      names = await fetchNamespaceOptionsForConnection(connId, config);
    } else {
      const dbs = await api.listDatabases(connId);
      names = databaseOptionsForConnection(
        dbs.map((d) => d.name),
        config,
      );
    }
    databases.value = names;
    selectedDatabases.value = exportAllDatabases.value ? [...names] : [];
    tables.value = [];
    selectedTables.value = [];

    // 单数据库架构下（达梦、Oracle 等），databases 实际是 schema 列表，
    // 直接作为 schemas 使用，并将 database 初始值设为第一个 schema
    // 这样做的原因是：单数据库架构中"源数据库"与"Schema"没有层级关系，
    // 所有 schema 都在同一个数据库实例中，因此 schema 同时作为 database 参数
    if (config?.db_type && isSingleDatabase(config.db_type)) {
      schemas.value = names;
      schema.value = names.length === 1 ? names[0] : "";
      database.value = schema.value;
    } else {
      database.value = names.length === 1 ? names[0] : "";
      schemas.value = [];
      schema.value = "";
    }
  } catch {
    databases.value = [];
  } finally {
    loadingMeta.value = false;
  }
}

async function loadSchemas(preferredSchema = "") {
  if (!connectionId.value || !database.value) return;
  const config = store.getConfig(connectionId.value);
  if (!isSchemaAware(config?.db_type)) {
    schemas.value = [];
    schema.value = database.value;
    return;
  }

  const schemaList = filterExportableSchemas(await api.listSchemas(connectionId.value, database.value), config?.db_type);
  const selected = preferredSchema && schemaList.includes(preferredSchema) ? preferredSchema : schemaList.includes("public") ? "public" : (schemaList[0] ?? "");
  schemas.value = schemaList;
  schema.value = selected;
}

async function loadTables(preferredTable = "", preferredTables: string[] = [], preferredObjects: DatabaseExportSelectedObject[] = []) {
  if (schema.value === POSTGRES_ALL_SCHEMAS) {
    tables.value = [];
    selectedTables.value = [];
    loadingTables.value = false;
    tableError.value = null;
    return;
  }
  if (!connectionId.value || !database.value || !schema.value) return;
  loadingTables.value = true;
  tableError.value = null;
  tables.value = [];
  selectedTables.value = [];
  selectedOtherObjects.value = null;
  try {
    if (props.singleTableSql) await store.ensureConnected(connectionId.value);
    const tableInfos = await api.listTables(connectionId.value, database.value, schema.value);
    if (props.singleTableSql) {
      if (!preferredTable || !tableInfos.some((table) => table.name === preferredTable && isKnownBaseTableType(table.table_type))) {
        tableError.value = t("databaseExport.noTables");
        return;
      }
      // 即使当前库只有这一张表，也要明确传递对象，避免导出时把空选择解释为整库。
      tables.value = [preferredTable];
      selectedTables.value = [preferredTable];
      selectedOtherObjects.value = [];
      viewNames.value = new Set();
      return;
    }
    const names = sortDatabaseTableNames(tableInfos.map((table) => table.name));
    tables.value = names;
    // Kingbase 系的 listTables 同时返回视图（relkind v/m）；预填里命中视图的项
    // 必须走 include_objects 通道，否则后端对象门会静默丢弃它们。
    const viewTypeNames = new Set(tableInfos.filter((table) => table.table_type.toUpperCase().includes("VIEW")).map((table) => table.name));
    viewNames.value = viewTypeNames;
    if (preferredObjects.length > 0) {
      const selection = splitDatabaseExportObjectSelection(preferredObjects, names);
      selectedTables.value = selection.tables;
      selectedOtherObjects.value = selection.others;
      if (selection.others.length > 0 || selection.tables.some((name) => viewTypeNames.has(name))) includeObjects.value = true;
      return;
    }
    const preferredSet = new Set(preferredTables.filter((name) => names.includes(name) && !viewTypeNames.has(name)));
    const nonTablePrefills = preferredTables.filter((name) => !names.includes(name) || viewTypeNames.has(name));
    if (nonTablePrefills.length > 0) {
      includeObjects.value = true;
    }
    const matchedTableNames = names.filter((name) => preferredSet.has(name));
    selectedTables.value = preferredSet.size > 0 || nonTablePrefills.length > 0 ? [...matchedTableNames, ...nonTablePrefills] : preferredTable && names.includes(preferredTable) ? [preferredTable] : [...names];
  } catch (e: any) {
    tableError.value = e?.message || String(e);
  } finally {
    loadingTables.value = false;
  }
}

function toggleTable(table: string) {
  const selected = new Set(selectedTables.value);
  if (selected.has(table)) {
    selected.delete(table);
  } else {
    selected.add(table);
  }
  selectedTables.value = tables.value.filter((name) => selected.has(name));
}

function selectAllTables() {
  const selected = new Set(selectedTables.value);
  for (const name of filteredTables.value) selected.add(name);
  selectedTables.value = tables.value.filter((name) => selected.has(name));
}

function clearSelectedTables() {
  const removing = new Set(filteredTables.value);
  selectedTables.value = selectedTables.value.filter((name) => !removing.has(name));
}

function toggleDatabase(db: string) {
  const selected = new Set(selectedDatabases.value);
  if (selected.has(db)) {
    selected.delete(db);
  } else {
    selected.add(db);
  }
  selectedDatabases.value = databases.value.filter((name) => selected.has(name));
}

function selectAllDatabases() {
  const selected = new Set(selectedDatabases.value);
  for (const name of filteredDatabases.value) selected.add(name);
  selectedDatabases.value = databases.value.filter((name) => selected.has(name));
}

function clearSelectedDatabases() {
  const removing = new Set(filteredDatabases.value);
  selectedDatabases.value = selectedDatabases.value.filter((name) => !removing.has(name));
}

async function buildExportPlanForDatabases(dbs: string[]): Promise<AllDatabaseExportPlanItem[]> {
  const config = store.getConfig(connectionId.value);
  const dbType = config?.db_type;
  const schemaAware = isSchemaAware(dbType);
  const schemasByDatabase: Record<string, string[]> = {};
  if (schemaAware) {
    for (const db of dbs) {
      schemasByDatabase[db] = filterExportableSchemas(await api.listSchemas(connectionId.value, db), dbType);
    }
  }
  return buildAllDatabaseExportPlan({ databases: dbs, schemaAware, schemasByDatabase, dbType });
}

async function startDesktopExport() {
  const config = store.getConfig(connectionId.value);
  if (!config) return;
  const captured = {
    connectionId: connectionId.value,
    fingerprint: connectionConfigFingerprint(config),
    connectionType: config.db_type,
    database: database.value,
    schema: isPostgresAllSchemas.value ? "" : schema.value,
    allDatabases: exportAllDatabases.value,
    databases: [...selectedDatabases.value],
    tables: [...selectedTables.value],
    objectNames: selectedObjectNames(),
    mode: executionMode.value,
    split: sqlOutputIsZip.value,
    request: {
      selectedTables: selectedTablesRequest(),
      selectedObjects: selectedObjectsRequest(),
      includeStructure: includeStructure.value,
      includeData: includeData.value,
      insertDialect: insertDialect.value,
      insertMode: insertMode.value,
      includeObjects: includeObjects.value,
      includeCreateDatabase: includeCreateDatabase.value,
      dropTableIfExists: dropTableIfExists.value,
      omitAutoIncrement: omitAutoIncrement.value,
      omitDatabaseQualifier: omitDatabaseQualifier.value,
      preserveOriginalLanguage: preserveOriginalLanguage.value,
      batchSize: 1000,
      ...sqlSplitOptions.value,
      rowLimitPerTable: rowsPerTableLimitRequest(),
      rowLimitSortColumn: rowLimitSortColumnRequest(),
      rowLimitSortDescending: rowLimitSortDescendingRequest(),
    },
  };
  let destination: string;
  try {
    if (captured.allDatabases) {
      const { open: openDialog } = await import("@tauri-apps/plugin-dialog");
      const path = await openDialog({ directory: true, multiple: false, title: t("databaseExport.selectExportDirectory") });
      if (typeof path !== "string") return;
      destination = path;
    } else {
      const name = sanitizeFileName(databaseExportFileStem(captured.database || "database", captured.objectNames) || "database");
      const path = await promptExportSavePath({ defaultFileName: `${name}.${captured.split ? "zip" : "sql"}`, filters: [{ name: captured.split ? "ZIP" : "SQL", extensions: [captured.split ? "zip" : "sql"] }] });
      if (!path) return;
      destination = path;
    }
    const { dirname } = await import("@tauri-apps/api/path");
    await api.recordDatabaseExportDestination(captured.allDatabases ? destination : await dirname(destination));
  } catch (error) {
    toast(translateBackendError(t, error), 5000);
    return;
  }
  const currentConfig = store.getConfig(captured.connectionId);
  if (
    disposed ||
    !currentConfig ||
    connectionId.value !== captured.connectionId ||
    database.value !== captured.database ||
    (isPostgresAllSchemas.value ? "" : schema.value) !== captured.schema ||
    exportAllDatabases.value !== captured.allDatabases ||
    connectionConfigFingerprint(currentConfig) !== captured.fingerprint ||
    JSON.stringify(selectedTables.value) !== JSON.stringify(captured.tables) ||
    JSON.stringify(selectedDatabases.value) !== JSON.stringify(captured.databases)
  ) {
    toast(t("exportProgress.connectionChanged"), 5000);
    return;
  }
  const id = generateDatabaseExportId();
  const label = captured.allDatabases ? t("databaseExport.allDatabasesTask", { count: captured.databases.length }) : captured.database || "database";
  const task = addDatabaseExportTask(id, label, destination);
  exportId.value = id;
  exportFilePath.value = destination;
  exportDone.value = false;
  exportError.value = null;
  exportWarning.value = null;
  exportCancelled.value = false;
  exportFinishedAt.value = null;
  batchDatabaseIndex.value = 0;
  batchDatabaseTotal.value = 0;
  batchRowsExported.value = 0;
  exportProgress.value = { exportId: id, currentObject: "", objectIndex: 0, totalObjects: 0, rowsExported: 0, totalRows: null, status: "Running", error: null, preparing: true };
  const ownsView = () => !task.removed && !disposed && exportId.value === id;
  const sync = () => {
    if (!ownsView()) return;
    desktopTaskStatus.value = task.status;
    exportStartedAt.value = task.startedAt ?? null;
    exportFinishedAt.value = task.finishedAt ?? null;
    isExporting.value = task.status === "Queued" || task.status === "Running" || task.status === "Writing" || task.status === "Cancelling";
    exportDone.value = task.status === "Done";
    exportCancelled.value = task.status === "Cancelled";
    exportError.value = task.status === "Unknown" || task.status === "Error" ? task.errorMessage || t("exportProgress.unknown") : null;
  };
  let completion: Promise<"settled" | "unknown"> | undefined;
  const execute = async (): Promise<"settled" | "unknown"> => {
    const controller = new AbortController();
    let activeExport = "";
    let unknown = false;
    let rows = 0;
    let completedItems = 0;
    let totalItems = 0;
    let lenientErrors = 0;
    let firstError: string | null = null;
    let firstFile = "";
    let confirmedCancelled = false;
    let lastProgress: ExportProgress | undefined;
    const check = () => {
      if (controller.signal.aborted) throw new SnapshotCompletionError("cancelled", "Export cancelled");
      const current = store.getConfig(captured.connectionId);
      if (!current || connectionConfigFingerprint(current) !== captured.fingerprint) throw new SnapshotCompletionError("failed", t("exportProgress.connectionChanged"));
    };
    exportTracker.registerTaskCancelHandler(id, async () => {
      controller.abort();
      task.status = "Cancelling";
      sync();
      if (activeExport) await api.cancelDatabaseExport(activeExport);
    });
    try {
      check();
      let plan: AllDatabaseExportPlanItem[];
      if (captured.allDatabases) {
        const schemaAware = isSchemaAware(captured.connectionType);
        const schemasByDatabase: Record<string, string[]> = {};
        if (schemaAware)
          for (const database of captured.databases) {
            check();
            try {
              schemasByDatabase[database] = filterExportableSchemas(await api.listSchemas(captured.connectionId, database), captured.connectionType);
            } catch (error) {
              throw new SnapshotCompletionError("unknown", error instanceof Error ? error.message : String(error));
            }
            check();
          }
        plan = buildAllDatabaseExportPlan({ databases: captured.databases, schemaAware, schemasByDatabase, dbType: captured.connectionType });
      } else plan = [{ database: captured.database, schema: captured.schema, displayName: label, fileStem: label }];
      totalItems = plan.length;
      if (ownsView()) batchDatabaseTotal.value = captured.allDatabases ? totalItems : 0;
      for (const [index, item] of plan.entries()) {
        check();
        if (ownsView()) batchDatabaseIndex.value = index + 1;
        const filePath = captured.allDatabases ? joinExportPath(destination, `${sanitizeFileName(item.fileStem)}.${captured.split ? "zip" : "sql"}`) : destination;
        firstFile ||= filePath;
        let itemRows = 0;
        const currentId = captured.allDatabases ? `${id}-${index + 1}` : id;
        const terminal = await runWithDatabaseBackupSnapshot({ connectionId: captured.connectionId, database: item.database, enabled: shouldUseDatabaseBackupSnapshot(captured.connectionType, captured.request.includeData, true), reportCompletion: true }, async (snapshotSessionId) => {
          check();
          activeExport = currentId;
          try {
            return await runDatabaseExportUntilTerminal(
              {
                ...captured.request,
                selectedTables: captured.allDatabases ? undefined : captured.request.selectedTables,
                selectedObjects: captured.allDatabases ? undefined : captured.request.selectedObjects,
                exportId: currentId,
                connectionId: captured.connectionId,
                database: item.database,
                schema: item.schema,
                filePath,
                snapshotSessionId,
              },
              (progress) => {
                lastProgress = progress;
                const nextRows = Math.max(0, progress.rowsExported);
                rows += Math.max(0, nextRows - itemRows);
                itemRows = nextRows;
                const combined: ExportProgress = { ...progress, exportId: id, status: "Running", rowsExported: rows, ...(captured.allDatabases ? { currentObject: `${item.displayName}: ${progress.currentObject || item.displayName}`, objectIndex: index, totalObjects: plan.length } : {}) };
                updateDatabaseExportTask(id, combined);
                if (controller.signal.aborted) task.status = "Cancelling";
                if (ownsView()) {
                  exportProgress.value = combined;
                  batchRowsExported.value = rows;
                }
                sync();
              },
              true,
            );
          } finally {
            activeExport = "";
          }
        });
        completedItems = index + 1;
        lenientErrors += terminal.errorCount ?? 0;
        firstError ??= terminal.errorSummary ?? null;
        if (terminal.status === "Cancelled") {
          confirmedCancelled = true;
          controller.abort();
          break;
        }
      }
      const cancelled = confirmedCancelled || (controller.signal.aborted && completedItems < totalItems);
      const final: ExportProgress = {
        exportId: id,
        currentObject: captured.allDatabases ? label : lastProgress?.currentObject || label,
        objectIndex: captured.allDatabases ? completedItems : (lastProgress?.objectIndex ?? completedItems),
        totalObjects: captured.allDatabases ? totalItems : (lastProgress?.totalObjects ?? totalItems),
        rowsExported: rows,
        totalRows: captured.allDatabases ? null : (lastProgress?.totalRows ?? null),
        status: cancelled ? "Cancelled" : "Done",
        error: null,
        errorCount: lenientErrors,
        errorSummary: firstError,
      };
      updateDatabaseExportTask(id, final);
      if (ownsView()) {
        exportProgress.value = final;
        exportWarning.value = firstError;
      }
      if (!cancelled && !task.removed) {
        if (captured.allDatabases)
          notifyExportComplete({
            filePath: firstFile || destination,
            message: lenientErrors ? t("databaseExport.exportAllSuccessWithErrors", { count: captured.databases.length, errorCount: lenientErrors, firstError: firstError ?? "" }) : t("databaseExport.exportAllSuccess", { count: captured.databases.length }),
            openFolderLabel: t("exportProgress.openFolder"),
            toast,
            duration: lenientErrors ? 8000 : 3000,
          });
        else toastDatabaseExportCompletion(lenientErrors, firstError, destination);
      }
      return "settled";
    } catch (error) {
      unknown = error instanceof SnapshotCompletionError && error.status === "unknown";
      task.status = unknown ? "Unknown" : error instanceof SnapshotCompletionError && error.status === "cancelled" ? "Cancelled" : "Error";
      task.errorMessage = error instanceof Error ? error.message : String(error);
      task.finishedAt = unknown ? undefined : Date.now();
      return unknown ? "unknown" : "settled";
    } finally {
      if (!unknown) exportTracker.unregisterTaskCancelHandler(id);
      task.canCancel = false;
      sync();
    }
  };
  exportTracker.submitExportTask(task, captured.mode, () => (completion = execute()), sync);
  if (captured.mode === "immediate") await completion;
}

async function startExport() {
  if (mysqlDataCharsetEnabled(store.getConfig(connectionId.value))) return;
  if (!canExport.value) return;
  if (isTauriRuntime()) {
    await startDesktopExport();
    return;
  }
  if (exportAllDatabases.value) {
    await startAllDatabasesExport();
    return;
  }

  exportId.value = generateDatabaseExportId();

  let filePath = "";

  if (isTauriRuntime()) {
    try {
      const safeName = sanitizeFileName(databaseExportFileStem(database.value || "database", selectedObjectNames()) || "database");
      const path = await promptExportSavePath({
        defaultFileName: `${safeName}.${sqlOutputIsZip.value ? "zip" : "sql"}`,
        filters: [{ name: sqlOutputIsZip.value ? "ZIP" : "SQL", extensions: [sqlOutputIsZip.value ? "zip" : "sql"] }],
      });
      if (!path) return;
      filePath = path;
      const { dirname } = await import("@tauri-apps/api/path");
      await api.recordDatabaseExportDestination(await dirname(path));
    } catch (e: any) {
      toast(e?.message || String(e), 5000);
      return;
    }
  } else {
    // Web mode: use a temp path; the server will handle the file
    filePath = `__web_export_${exportId.value}.${splitSqlByTable.value ? "zip" : "sql"}`;
  }
  exportFilePath.value = filePath;

  // Switch to the progress view only after the save dialog closes, and seed a
  // preparing state so the dialog is never a blank panel while metadata loads.
  isExporting.value = true;
  exportStartedAt.value = Date.now();
  exportFinishedAt.value = null;
  exportDone.value = false;
  exportError.value = null;
  exportWarning.value = null;
  exportCancelled.value = false;
  exportProgress.value = {
    exportId: exportId.value,
    currentObject: "",
    objectIndex: 0,
    totalObjects: 0,
    rowsExported: 0,
    totalRows: null,
    status: "Running",
    error: null,
    preparing: true,
  };

  addDatabaseExportTask(exportId.value, database.value || "database", filePath);

  try {
    const connectionType = store.getConfig(connectionId.value)?.db_type;
    await runWithDatabaseBackupSnapshot(
      {
        connectionId: connectionId.value,
        database: database.value,
        enabled: shouldUseDatabaseBackupSnapshot(connectionType, includeData.value, isTauriRuntime()),
      },
      async (snapshotSessionId) => {
        const request: api.DatabaseExportRequest = {
          exportId: exportId.value,
          connectionId: connectionId.value,
          database: database.value,
          schema: isPostgresAllSchemas.value ? "" : schema.value,
          filePath,
          selectedTables: selectedTablesRequest(),
          selectedObjects: selectedObjectsRequest(),
          includeStructure: includeStructure.value,
          includeData: includeData.value,
          insertDialect: insertDialect.value,
          insertMode: insertMode.value,
          includeObjects: includeObjects.value,
          includeCreateDatabase: includeCreateDatabase.value,
          dropTableIfExists: dropTableIfExists.value,
          omitAutoIncrement: omitAutoIncrement.value,
          omitDatabaseQualifier: omitDatabaseQualifier.value,
          preserveOriginalLanguage: preserveOriginalLanguage.value,
          snapshotSessionId,
          batchSize: 1000,
          ...sqlSplitOptions.value,
          rowLimitPerTable: rowsPerTableLimitRequest(),
          rowLimitSortColumn: rowLimitSortColumnRequest(),
          rowLimitSortDescending: rowLimitSortDescendingRequest(),
        };
        return runDatabaseExportUntilTerminal(request, (progress) => {
          exportProgress.value = { ...progress };
          updateDatabaseExportTask(progress.exportId, progress);
          if (progress.status === "Done") {
            finishExportTiming();
            exportDone.value = true;
            exportWarning.value = progress.errorSummary ?? null;
            isExporting.value = false;
            toastDatabaseExportCompletion(progress.errorCount ?? 0, progress.errorSummary ?? null, filePath);
          } else if (progress.status === "Error") {
            finishExportTiming();
            exportError.value = progress.error;
            exportWarning.value = null;
            isExporting.value = false;
          } else if (progress.status === "Cancelled") {
            finishExportTiming();
            exportCancelled.value = true;
            isExporting.value = false;
          }
        });
      },
      (terminal) => terminal.status === "Done",
    );
  } catch (e: any) {
    exportError.value = e?.message || String(e);
    exportWarning.value = null;
    const lastProgress = exportProgress.value as api.ExportProgress | null;
    const fallbackProgress: api.ExportProgress = {
      exportId: exportId.value,
      currentObject: database.value || "database",
      objectIndex: lastProgress?.objectIndex ?? 0,
      totalObjects: lastProgress?.totalObjects ?? 0,
      rowsExported: lastProgress?.rowsExported ?? 0,
      totalRows: lastProgress?.totalRows ?? null,
      status: "Error",
      error: exportError.value,
    };
    updateDatabaseExportTask(exportId.value, fallbackProgress);
    finishExportTiming();
    isExporting.value = false;
  }
}

async function startAllDatabasesExport() {
  if (!canExport.value) return;

  let directoryPath = "";
  if (isTauriRuntime()) {
    try {
      const { open: openDialog } = await import("@tauri-apps/plugin-dialog");
      const path = await openDialog({
        directory: true,
        multiple: false,
        title: t("databaseExport.selectExportDirectory"),
      });
      if (!path || Array.isArray(path)) return;
      directoryPath = path;
      await api.recordDatabaseExportDestination(path);
    } catch (e: any) {
      toast(e?.message || String(e), 5000);
      return;
    }
  }

  isExporting.value = true;
  exportStartedAt.value = Date.now();
  exportFinishedAt.value = null;
  exportDone.value = false;
  exportError.value = null;
  exportWarning.value = null;
  exportCancelled.value = false;
  batchDatabaseIndex.value = 0;
  batchRowsExported.value = 0;
  let batchLenientErrorCount = 0;
  let batchFirstErrorSummary: string | null = null;

  const dbs = [...selectedDatabases.value];
  const connectionType = store.getConfig(connectionId.value)?.db_type;
  const batchId = generateDatabaseExportId();
  exportId.value = batchId;
  exportFilePath.value = directoryPath;
  exportProgress.value = {
    exportId: batchId,
    currentObject: "",
    objectIndex: 0,
    totalObjects: 0,
    rowsExported: 0,
    totalRows: null,
    status: "Running",
    error: null,
    preparing: true,
  };
  addDatabaseExportTask(batchId, t("databaseExport.allDatabasesTask", { count: dbs.length }), directoryPath);
  let exportPlan: AllDatabaseExportPlanItem[] = [];

  try {
    exportPlan = await buildExportPlanForDatabases(dbs);
    batchDatabaseTotal.value = exportPlan.length;
    exportProgress.value = {
      exportId: batchId,
      currentObject: "",
      objectIndex: 0,
      totalObjects: exportPlan.length,
      rowsExported: 0,
      totalRows: null,
      status: "Running",
      error: null,
      preparing: true,
    };

    let firstExportedFilePath = "";

    for (let index = 0; index < exportPlan.length; index += 1) {
      if (exportCancelled.value) break;
      const item = exportPlan[index]!;
      batchDatabaseIndex.value = index + 1;
      const currentExportId = `${batchId}-${index + 1}`;
      activeDatabaseExportId.value = currentExportId;
      const filePath = isTauriRuntime() ? joinExportPath(directoryPath, `${sanitizeFileName(item.fileStem)}.${sqlOutputIsZip.value ? "zip" : "sql"}`) : `__web_export_${currentExportId}.${sqlOutputIsZip.value ? "zip" : "sql"}`;
      if (!firstExportedFilePath && isTauriRuntime()) {
        firstExportedFilePath = filePath;
      }
      let currentDatabaseRowsExported = 0;

      const terminal = await runWithDatabaseBackupSnapshot(
        {
          connectionId: connectionId.value,
          database: item.database,
          enabled: shouldUseDatabaseBackupSnapshot(connectionType, includeData.value, isTauriRuntime()),
        },
        (snapshotSessionId) =>
          runDatabaseExportUntilTerminal(
            {
              exportId: currentExportId,
              connectionId: connectionId.value,
              database: item.database,
              schema: item.schema,
              filePath,
              includeStructure: includeStructure.value,
              includeData: includeData.value,
              insertDialect: insertDialect.value,
              insertMode: insertMode.value,
              includeObjects: includeObjects.value,
              includeCreateDatabase: includeCreateDatabase.value,
              dropTableIfExists: dropTableIfExists.value,
              omitAutoIncrement: omitAutoIncrement.value,
              omitDatabaseQualifier: omitDatabaseQualifier.value,
              preserveOriginalLanguage: preserveOriginalLanguage.value,
              snapshotSessionId,
              batchSize: 1000,
              ...sqlSplitOptions.value,
              rowLimitPerTable: rowsPerTableLimitRequest(),
              rowLimitSortColumn: rowLimitSortColumnRequest(),
              rowLimitSortDescending: rowLimitSortDescendingRequest(),
            },
            (progress) => {
              const nextRowsExported = Math.max(0, progress.rowsExported);
              batchRowsExported.value += Math.max(0, nextRowsExported - currentDatabaseRowsExported);
              currentDatabaseRowsExported = nextRowsExported;
              exportProgress.value = {
                ...progress,
                exportId: batchId,
                currentObject: `${item.displayName}: ${progress.currentObject || item.displayName}`,
                rowsExported: batchRowsExported.value,
              };
              updateDatabaseExportTask(batchId, {
                ...progress,
                exportId: batchId,
                currentObject: item.displayName,
                objectIndex: index,
                totalObjects: exportPlan.length,
                rowsExported: batchRowsExported.value,
              });
              if (progress.status === "Error") {
                finishExportTiming();
                exportError.value = progress.error;
                exportWarning.value = null;
                isExporting.value = false;
              } else if (progress.status === "Cancelled") {
                finishExportTiming();
                exportCancelled.value = true;
                isExporting.value = false;
              }
            },
          ),
        (terminal) => terminal.status === "Done",
      );

      batchLenientErrorCount += terminal.errorCount ?? 0;
      batchFirstErrorSummary ??= terminal.errorSummary ?? null;
      if (exportError.value || exportCancelled.value) break;
      activeDatabaseExportId.value = "";
    }

    if (!exportError.value && !exportCancelled.value) {
      exportDone.value = true;
      exportWarning.value = batchFirstErrorSummary;
      finishExportTiming();
      isExporting.value = false;
      const finalProgress: api.ExportProgress = {
        exportId: batchId,
        currentObject: t("databaseExport.allDatabasesTask", { count: dbs.length }),
        objectIndex: exportPlan.length,
        totalObjects: exportPlan.length,
        rowsExported: batchRowsExported.value,
        totalRows: null,
        status: "Done",
        error: null,
        errorCount: batchLenientErrorCount,
        errorSummary: batchFirstErrorSummary,
      };
      exportProgress.value = finalProgress;
      updateDatabaseExportTask(batchId, finalProgress);
      // On Linux, revealPathInFileManager on a directory path opens the parent directory
      // rather than opening into the directory itself. Revealing the first exported file
      // navigates directly into the target export directory across all platforms.
      const targetPath = firstExportedFilePath || directoryPath;
      if (batchLenientErrorCount > 0) {
        notifyExportComplete({
          filePath: targetPath,
          message: t("databaseExport.exportAllSuccessWithErrors", { count: dbs.length, errorCount: batchLenientErrorCount, firstError: batchFirstErrorSummary ?? "" }),
          openFolderLabel: t("exportProgress.openFolder"),
          toast,
          duration: 8000,
        });
      } else {
        notifyExportComplete({
          filePath: targetPath,
          message: t("databaseExport.exportAllSuccess", { count: dbs.length }),
          openFolderLabel: t("exportProgress.openFolder"),
          toast,
          duration: 3000,
        });
      }
    }
  } catch (e: any) {
    exportError.value = e?.message || String(e);
    exportWarning.value = null;
    updateDatabaseExportTask(batchId, {
      exportId: batchId,
      currentObject: t("databaseExport.allDatabasesTask", { count: dbs.length }),
      objectIndex: Math.max(0, batchDatabaseIndex.value - 1),
      totalObjects: batchDatabaseTotal.value || dbs.length,
      rowsExported: batchRowsExported.value,
      totalRows: null,
      status: "Error",
      error: exportError.value,
    });
    finishExportTiming();
    isExporting.value = false;
  }
}

async function cancelExport() {
  if (isTauriRuntime() && desktopTaskStatus.value && exportId.value) {
    await exportTracker.cancelTask(exportId.value);
    return;
  }
  if (exportId.value) {
    if (exportAllDatabases.value) {
      exportCancelled.value = true;
      finishExportTiming();
      isExporting.value = false;
      if (activeDatabaseExportId.value) {
        await api.cancelDatabaseExport(activeDatabaseExportId.value);
      }
    } else {
      await api.cancelDatabaseExport(exportId.value);
    }
  }
}

function resetState() {
  desktopTaskStatus.value = null;
  executionMode.value = getDefaultExportExecutionMode();
  connectionId.value = "";
  database.value = "";
  databases.value = [];
  schema.value = "";
  schemas.value = [];
  tables.value = [];
  selectedTables.value = [];
  selectedOtherObjects.value = null;
  tableError.value = null;
  pendingPrefillTable.value = "";
  pendingPrefillTables.value = [];
  pendingPrefillObjects.value = [];
  exportAllDatabases.value = false;
  selectedDatabases.value = [];
  databaseFilter.value = "";
  applyStoredExportOptions();
  isExporting.value = false;
  exportProgress.value = null;
  exportDone.value = false;
  exportError.value = null;
  exportWarning.value = null;
  exportCancelled.value = false;
  exportStartedAt.value = null;
  exportFinishedAt.value = null;
  exportFilePath.value = "";
  exportId.value = "";
  batchDatabaseIndex.value = 0;
  batchDatabaseTotal.value = 0;
  batchRowsExported.value = 0;
  activeDatabaseExportId.value = "";
}

const progressPercent = computed(() => {
  if (exportAllDatabases.value && batchDatabaseTotal.value > 0) {
    if (exportDone.value) return 100;
    const current = exportProgress.value;
    const currentDatabaseProgress = current && !current.preparing && current.totalObjects > 0 ? current.objectIndex / current.totalObjects : 0;
    return Math.round(Math.min(1, (Math.max(0, batchDatabaseIndex.value - 1) + currentDatabaseProgress) / batchDatabaseTotal.value) * 100);
  }
  const p = exportProgress.value;
  if (!p || p.preparing || p.totalObjects === 0) return 0;
  return Math.round((p.objectIndex / p.totalObjects) * 100);
});

/** True while schema metadata is still loading — before objects are written. */
const isPreparingExport = computed(() => {
  if (desktopTaskStatus.value === "Queued") return false;
  if (!isExporting.value) return false;
  if (exportDone.value || exportError.value || exportCancelled.value) return false;
  const p = exportProgress.value;
  if (!p) return true;
  return !!p.preparing || p.totalObjects <= 0;
});

const progressStatusText = computed(() => {
  if (desktopTaskStatus.value === "Queued") return t("exportProgress.queued");
  if (desktopTaskStatus.value === "Cancelling") return t("databaseBackup.cancelling");
  const p = exportProgress.value;
  if (isPreparingExport.value) {
    // Keep it as presence feedback only — no second progress counter that later resets.
    if (p?.currentObject) {
      return t("databaseExport.preparingObject", { object: p.currentObject });
    }
    return t("databaseExport.preparing");
  }
  if (!p) return t("databaseExport.exporting");
  return t("databaseExport.currentTable", {
    table: p.currentObject,
    current: p.objectIndex,
    total: p.totalObjects,
  });
});

const skipConnectionWatch = ref(false);

watch(connectionId, (id) => {
  if (skipConnectionWatch.value) {
    skipConnectionWatch.value = false;
    return;
  }
  database.value = "";
  databases.value = [];
  selectedDatabases.value = [];
  schemas.value = [];
  schema.value = "";
  tables.value = [];
  selectedTables.value = [];
  tableError.value = null;
  loadDatabases(id);
});

watch(database, (db) => {
  if (props.singleTableSql || exportAllDatabases.value) return;
  // 单数据库架构下，"源数据库"由 schema 驱动，跳过此处的 schema 重新加载
  if (isSingleDb.value) return;
  schema.value = "";
  schemas.value = [];
  tables.value = [];
  selectedTables.value = [];
  tableError.value = null;
  if (db) loadSchemas(props.prefillSchema).catch((e) => toast(String(e), 5000));
});

watch(schema, (value) => {
  if (props.singleTableSql || exportAllDatabases.value) return;
  // 单数据库架构下，schema 即 database，同步 database 值
  if (isSingleDb.value) {
    database.value = value;
  }
  tables.value = [];
  selectedTables.value = [];
  selectedOtherObjects.value = null;
  tableError.value = null;
  const preferredTable = pendingPrefillTable.value;
  const preferredTables = pendingPrefillTables.value;
  const preferredObjects = pendingPrefillObjects.value;
  pendingPrefillTable.value = "";
  pendingPrefillTables.value = [];
  pendingPrefillObjects.value = [];
  if (value === POSTGRES_ALL_SCHEMAS) return;
  if (value) loadTables(preferredTable, preferredTables, preferredObjects).catch((e) => toast(String(e), 5000));
});

watch(
  open,
  async (val) => {
    if (val) {
      resetState();
      if (props.singleTableSql) {
        const config = store.getConfig(props.prefillConnectionId ?? "");
        if (!config || !props.prefillDatabase || !props.prefillTable || mysqlDataCharsetEnabled(config)) return;
        skipConnectionWatch.value = true;
        connectionId.value = config.id;
        singleTableFingerprint.value = connectionConfigFingerprint(config);
        database.value = isSingleDb.value ? props.prefillSchema || props.prefillDatabase : props.prefillDatabase;
        schema.value = isSchemaAware(config.db_type) && !isSingleDb.value ? props.prefillSchema || "" : database.value;
        if (!schema.value || isPostgresAllSchemas.value) {
          tableError.value = t("databaseExport.noTables");
          return;
        }
        await loadTables(props.prefillTable);
        return;
      }
      exportAllDatabases.value = props.prefillAllDatabases ?? false;
      pendingPrefillTable.value = props.prefillTable ?? "";
      pendingPrefillTables.value = props.prefillTables ?? [];
      pendingPrefillObjects.value = props.prefillObjects ?? [];
      if (props.prefillConnectionId) {
        skipConnectionWatch.value = true;
        connectionId.value = props.prefillConnectionId;
        await loadDatabases(props.prefillConnectionId);
        if (props.prefillDatabase) {
          database.value = props.prefillDatabase;
          await loadSchemas(props.prefillSchema);
        }
      }
    }
  },
  { immediate: true },
);

watch(
  [
    includeStructure,
    includeData,
    insertDialect,
    insertMode,
    includeObjects,
    includeCreateDatabase,
    dropTableIfExists,
    omitAutoIncrement,
    omitDatabaseQualifier,
    preserveOriginalLanguage,
    splitSqlOutput,
    splitSqlPartMaxMb,
    limitRowsPerTable,
    rowsPerTableLimitInput,
    rowLimitSortColumnInput,
    rowLimitSortDescending,
  ],
  () => {
    if (open.value && !props.singleTableSql) {
      persistExportOptions();
    }
  },
);
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="flex max-h-[85vh] w-full max-w-[min(720px,calc(100vw-2rem))] flex-col overflow-hidden" @interact-outside.prevent>
      <DialogHeader>
        <DialogTitle class="flex items-center gap-2">
          <Download class="w-4 h-4" />
          {{ singleTableSql ? `SQL · ${t("transfer.contentStructureAndData")}` : t("databaseExport.title") }}
        </DialogTitle>
      </DialogHeader>

      <div class="flex-1 min-h-0 overflow-y-auto overflow-x-hidden space-y-4 py-2 pr-1">
        <p v-if="mysqlDataCharsetEnabled(store.getConfig(connectionId))" class="text-xs text-muted-foreground">{{ t("connection.mysqlDataCharsetExportHint") }}</p>
        <!-- Connection / Database / Schema Selection -->
        <div v-if="singleTableSql && !isExporting && !exportDone && !exportError && !exportCancelled" class="space-y-3 break-words text-sm">
          <div class="text-muted-foreground">{{ [store.getConfig(connectionId)?.name, database, schema !== database ? schema : ""].filter(Boolean).join(" / ") }}</div>
          <div class="rounded-md border border-border bg-muted/30 p-3">
            <p class="break-all font-mono font-medium">{{ prefillTable }}</p>
            <p class="mt-1 text-xs text-muted-foreground">{{ t("databaseExport.includeStructure") }} + {{ t("databaseExport.includeData") }} · .sql</p>
          </div>
          <p v-if="loadingTables" class="text-xs text-muted-foreground">{{ t("databaseExport.loadingTables") }}</p>
          <p v-else-if="tableError" class="text-xs text-destructive">{{ t("databaseExport.tableLoadError", { error: tableError }) }}</p>
          <p v-else-if="!canExport" class="text-xs text-destructive">{{ t("exportProgress.connectionChanged") }}</p>
          <label v-if="isMysqlFamily" class="flex items-center gap-2 text-xs"><input v-model="omitDatabaseQualifier" type="checkbox" class="accent-primary" />{{ t("databaseExport.omitDatabaseQualifier") }}</label>
          <ExportExecutionMode v-if="isTauriRuntime()" v-model="executionMode" />
        </div>
        <div v-else-if="!isExporting && !exportDone && !exportError && !exportCancelled" class="space-y-3">
          <div class="min-w-0 space-y-1.5">
            <Label class="text-xs">{{ t("transfer.sourceConnection") }}</Label>
            <Select :model-value="connectionId" @update:model-value="(v: any) => (connectionId = String(v))">
              <SelectTrigger class="h-8 w-full text-xs">
                <div class="flex min-w-0 items-center gap-2">
                  <DatabaseIcon v-if="connectionId" :db-type="connectionIconType(connectionId)" class="w-3.5 h-3.5 shrink-0" />
                  <SelectValue :placeholder="t('diff.selectConnection')" />
                </div>
              </SelectTrigger>
              <SelectContent position="popper" align="start">
                <SelectItem v-for="c in sqlConnections" :key="c.id" :value="c.id">
                  <div class="flex min-w-0 items-center gap-2">
                    <DatabaseIcon :db-type="c.driver_profile || c.db_type" class="w-3.5 h-3.5 shrink-0" />
                    <ConnectionGroupBadge :connection-id="c.id" />
                    <span class="min-w-0 flex-1 truncate">{{ c.name }}</span>
                  </div>
                </SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div v-if="exportAllDatabases && databases.length" class="space-y-2">
            <div class="flex items-center justify-between gap-2">
              <Label class="text-xs">{{ t("databaseExport.databaseSelection") }}</Label>
              <div class="text-[11px] text-muted-foreground">
                {{ t("databaseExport.selectedDatabases", { selected: selectedDatabases.length, total: databases.length }) }}
              </div>
            </div>
            <div class="space-y-2 rounded border border-border/60 p-2">
              <div class="flex flex-wrap items-center gap-2">
                <div class="relative min-w-0 flex-1 basis-56">
                  <Search class="absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input v-model="databaseFilter" class="h-7 pl-7 text-xs" :placeholder="t('databaseExport.filterDatabases')" />
                </div>
                <div class="flex shrink-0 items-center gap-2">
                  <Button variant="outline" size="sm" class="h-7 px-2.5 text-xs" @click="selectAllDatabases">
                    {{ t("databaseExport.selectAllDatabases") }}
                  </Button>
                  <Button variant="outline" size="sm" class="h-7 px-2.5 text-xs" @click="clearSelectedDatabases">
                    {{ t("databaseExport.clearDatabases") }}
                  </Button>
                </div>
              </div>
              <div class="max-h-44 overflow-auto space-y-1 pr-1">
                <button v-for="db in filteredDatabases" :key="db" type="button" class="flex w-full min-w-0 items-center gap-2 rounded px-1.5 py-1 text-left text-xs hover:bg-muted" @click="toggleDatabase(db)">
                  <CheckSquare v-if="selectedDatabaseSet.has(db)" class="w-3.5 h-3.5 text-primary shrink-0" />
                  <Square v-else class="w-3.5 h-3.5 text-muted-foreground/40 shrink-0" />
                  <span class="truncate">{{ db }}</span>
                </button>
              </div>
            </div>
          </div>

          <div v-else-if="(databases.length && !isSingleDb) || schemas.length" class="grid grid-cols-1 gap-3" :class="databases.length && !isSingleDb && schemas.length ? 'sm:grid-cols-2' : ''">
            <div v-if="databases.length && !isSingleDb" class="min-w-0 space-y-1.5">
              <Label class="text-xs">{{ t("transfer.sourceDatabase") }}</Label>
              <Select :model-value="database" @update:model-value="(v: any) => (database = String(v))">
                <SelectTrigger class="h-8 w-full text-xs">
                  <SelectValue :placeholder="t('diff.selectDatabase')" />
                </SelectTrigger>
                <SelectContent position="popper" align="start">
                  <SelectItem v-for="db in databases" :key="db" :value="db">{{ db }}</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div v-if="schemas.length" class="min-w-0 space-y-1.5">
              <Label class="text-xs">{{ t("diff.selectSchema") }}</Label>
              <Select :model-value="schema" @update:model-value="(v: any) => (schema = String(v))">
                <SelectTrigger class="h-8 w-full text-xs">
                  <SelectValue :placeholder="t('diff.selectSchema')" />
                </SelectTrigger>
                <SelectContent position="popper" align="start">
                  <SelectItem v-if="store.getConfig(connectionId)?.db_type === 'postgres'" :value="POSTGRES_ALL_SCHEMAS">{{ t("databaseExport.allSchemas") }}</SelectItem>
                  <SelectItem v-for="s in schemas" :key="s" :value="s">{{ s }}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div v-if="!exportAllDatabases && schema && !isPostgresAllSchemas" class="space-y-2">
            <div class="flex items-center justify-between gap-2">
              <Label class="text-xs">{{ t("databaseExport.tableSelection") }}</Label>
              <div v-if="tables.length" class="text-[11px] text-muted-foreground">
                {{ t("databaseExport.selectedTables", { selected: selectedObjectCount, total: tables.length }) }}
              </div>
            </div>

            <div v-if="loadingTables" class="text-xs text-muted-foreground">
              {{ t("databaseExport.loadingTables") }}
            </div>
            <div v-else-if="tableError" class="text-xs text-destructive">
              {{ t("databaseExport.tableLoadError", { error: tableError }) }}
            </div>
            <div v-else-if="tables.length" class="space-y-2 rounded border border-border/60 p-2">
              <div class="flex flex-wrap items-center gap-2">
                <div class="relative min-w-0 flex-1 basis-56">
                  <Search class="absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input v-model="tableFilter" class="h-7 pl-7 text-xs" :placeholder="t('databaseExport.filterTables')" />
                </div>
                <div class="flex shrink-0 items-center gap-2">
                  <Button variant="outline" size="sm" class="h-7 px-2.5 text-xs" @click="selectAllTables">
                    {{ t("databaseExport.selectAllTables") }}
                  </Button>
                  <Button variant="outline" size="sm" class="h-7 px-2.5 text-xs" @click="clearSelectedTables">
                    {{ t("databaseExport.clearTables") }}
                  </Button>
                </div>
              </div>
              <div class="max-h-40 overflow-auto space-y-1 pr-1">
                <button v-for="table in filteredTables" :key="table" type="button" class="flex w-full min-w-0 items-center gap-2 rounded px-1.5 py-1 text-left text-xs hover:bg-muted" @click="toggleTable(table)">
                  <CheckSquare v-if="selectedTableSet.has(table)" class="w-3.5 h-3.5 text-primary shrink-0" />
                  <Square v-else class="w-3.5 h-3.5 text-muted-foreground/40 shrink-0" />
                  <ObjectIcon kind="TABLE" /><span class="truncate">{{ table }}</span>
                </button>
              </div>
            </div>
            <div v-else class="text-xs text-muted-foreground">
              {{ t("databaseExport.noTables") }}
            </div>
          </div>

          <!-- Options -->
          <div class="space-y-2.5 pt-1">
            <div class="text-xs font-medium text-muted-foreground uppercase tracking-wider">
              {{ t("databaseExport.options") }}
            </div>
            <div class="flex items-center gap-2 cursor-pointer text-xs" @click="includeStructure = !includeStructure">
              <CheckSquare v-if="includeStructure" class="w-3.5 h-3.5 text-primary shrink-0" />
              <Square v-else class="w-3.5 h-3.5 text-muted-foreground/40 shrink-0" />
              {{ t("databaseExport.includeStructure") }}
            </div>
            <div v-if="isMysqlFamily" class="flex items-center gap-2 cursor-pointer text-xs" @click="includeCreateDatabase = !includeCreateDatabase">
              <CheckSquare v-if="includeCreateDatabase" class="w-3.5 h-3.5 text-primary shrink-0" />
              <Square v-else class="w-3.5 h-3.5 text-muted-foreground/40 shrink-0" />
              {{ t("databaseExport.includeCreateDatabase") }}
            </div>
            <div class="flex items-center gap-2 text-xs" :class="includeStructure ? 'cursor-pointer' : 'cursor-not-allowed text-muted-foreground/50'" @click="includeStructure && (dropTableIfExists = !dropTableIfExists)">
              <CheckSquare v-if="dropTableIfExists && includeStructure" class="w-3.5 h-3.5 text-primary shrink-0" />
              <Square v-else class="w-3.5 h-3.5 text-muted-foreground/40 shrink-0" />
              {{ t("databaseExport.dropTableIfExists") }}
            </div>
            <p v-if="isPostgresFamily && includeStructure && dropTableIfExists && !includeObjects" class="pl-5 text-[11px] leading-relaxed text-muted-foreground">
              {{ t("databaseExport.dropTableIfExistsWithoutObjects") }}
            </p>
            <div v-if="includeStructure && isMysqlFamily" class="flex items-center gap-2 cursor-pointer text-xs" @click="omitAutoIncrement = !omitAutoIncrement">
              <CheckSquare v-if="omitAutoIncrement" class="w-3.5 h-3.5 text-primary shrink-0" />
              <Square v-else class="w-3.5 h-3.5 text-muted-foreground/40 shrink-0" />
              {{ t("databaseExport.omitAutoIncrement") }}
            </div>
            <div v-if="(includeData || includeObjects) && isMysqlFamily" class="flex items-center gap-2 cursor-pointer text-xs" @click="omitDatabaseQualifier = !omitDatabaseQualifier">
              <CheckSquare v-if="omitDatabaseQualifier" class="w-3.5 h-3.5 text-primary shrink-0" />
              <Square v-else class="w-3.5 h-3.5 text-muted-foreground/40 shrink-0" />
              {{ t("databaseExport.omitDatabaseQualifier") }}
            </div>
            <div v-if="includeData" class="flex items-center gap-2 cursor-pointer text-xs" @click="preserveOriginalLanguage = !preserveOriginalLanguage">
              <CheckSquare v-if="preserveOriginalLanguage" class="w-3.5 h-3.5 text-primary shrink-0" />
              <Square v-else class="w-3.5 h-3.5 text-muted-foreground/40 shrink-0" />
              {{ t("databaseExport.preserveOriginalLanguage") }}
            </div>
            <div class="flex items-center gap-2 cursor-pointer text-xs" @click="includeData = !includeData">
              <CheckSquare v-if="includeData" class="w-3.5 h-3.5 text-primary shrink-0" />
              <Square v-else class="w-3.5 h-3.5 text-muted-foreground/40 shrink-0" />
              {{ t("databaseExport.includeData") }}
            </div>
            <div class="space-y-1">
              <button type="button" class="flex items-center gap-2 text-left text-xs" :class="includeData ? 'cursor-pointer' : 'cursor-not-allowed text-muted-foreground/50'" :disabled="!includeData" @click="insertDialect = insertDialect === 'standard' ? 'source' : 'standard'">
                <CheckSquare v-if="includeData && insertDialect === 'standard'" class="w-3.5 h-3.5 text-primary shrink-0" />
                <Square v-else class="w-3.5 h-3.5 text-muted-foreground/40 shrink-0" />
                {{ t("databaseExport.standardSqlInsert") }}
              </button>
              <p class="pl-5 text-[11px] leading-relaxed text-muted-foreground">
                {{ t("databaseExport.standardSqlInsertDescription") }}
              </p>
            </div>
            <div v-if="includeData" class="space-y-1.5 pt-0.5">
              <div class="text-xs font-medium">{{ t("grid.sqlInsertModeTitle") }}</div>
              <div class="flex flex-wrap items-center gap-x-5 gap-y-1.5">
                <label class="flex cursor-pointer items-center gap-2 text-xs">
                  <input v-model="insertMode" type="radio" value="batch" class="h-3.5 w-3.5" />
                  <span>{{ t("grid.sqlInsertModeBatch") }}</span>
                </label>
                <label class="flex cursor-pointer items-center gap-2 text-xs">
                  <input v-model="insertMode" type="radio" value="single" class="h-3.5 w-3.5" />
                  <span>{{ t("grid.sqlInsertModeSingle") }}</span>
                </label>
              </div>
              <p class="text-[11px] leading-relaxed text-muted-foreground">
                {{ insertMode === "single" ? t("grid.sqlInsertModeSingleDescription") : t("grid.sqlInsertModeBatchDescription") }}
              </p>
            </div>
            <div class="flex items-center gap-2 cursor-pointer text-xs" @click="includeObjects = !includeObjects">
              <CheckSquare v-if="includeObjects" class="w-3.5 h-3.5 text-primary shrink-0" />
              <Square v-else class="w-3.5 h-3.5 text-muted-foreground/40 shrink-0" />
              {{ t("databaseExport.includeObjects") }}
            </div>
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
              <button type="button" class="flex min-w-0 items-center gap-2 text-left" :aria-pressed="splitSqlBySize" @click="splitSqlOutput = !splitSqlBySize">
                <CheckSquare v-if="splitSqlBySize" class="w-3.5 h-3.5 text-primary shrink-0" />
                <Square v-else class="w-3.5 h-3.5 text-muted-foreground/40 shrink-0" />
                <span>{{ t("databaseExport.splitSqlOutput") }}</span>
              </button>
              <Input
                v-if="splitSqlBySize"
                v-model.number="splitSqlPartMaxMb"
                type="number"
                inputmode="numeric"
                :min="MIN_SPLIT_SQL_PART_MB"
                :max="MAX_SPLIT_SQL_PART_MB"
                class="h-7 w-24 shrink-0 text-xs"
                :aria-label="t('databaseExport.splitSqlPartMaxMb')"
                @blur="splitSqlPartMaxMb = normalizedSplitSqlPartMaxMb()"
              />
            </div>
            <p v-if="splitSqlBySize" class="pl-5 text-[11px] leading-relaxed text-muted-foreground">
              {{ t("databaseExport.splitSqlOutputDescription", { min: MIN_SPLIT_SQL_PART_MB, max: MAX_SPLIT_SQL_PART_MB }) }}
            </p>
            <button v-if="canSplitSqlByTable" type="button" class="flex min-w-0 items-center gap-2 text-left text-xs" :aria-pressed="splitSqlByTable" @click="splitSqlOutput = splitSqlByTable ? false : 'table'">
              <CheckSquare v-if="splitSqlByTable" class="w-3.5 h-3.5 text-primary shrink-0" />
              <Square v-else class="w-3.5 h-3.5 text-muted-foreground/40 shrink-0" />
              <span>{{ t("databaseExport.splitSqlByTable") }}</span>
            </button>
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
              <button type="button" class="flex min-w-0 items-center gap-2 text-left" :class="includeData ? 'cursor-pointer' : 'cursor-not-allowed text-muted-foreground/50'" :disabled="!includeData" @click="includeData && (limitRowsPerTable = !limitRowsPerTable)">
                <CheckSquare v-if="limitRowsPerTable" class="w-3.5 h-3.5 text-primary shrink-0" />
                <Square v-else class="w-3.5 h-3.5 text-muted-foreground/40 shrink-0" />
                <span>{{ t("databaseExport.limitRowsPerTable") }}</span>
              </button>
              <Input
                v-if="includeData && limitRowsPerTable"
                v-model="rowsPerTableLimitInput"
                type="number"
                inputmode="numeric"
                :min="MIN_ROWS_PER_TABLE_LIMIT"
                :max="MAX_ROWS_PER_TABLE_LIMIT"
                class="h-7 w-28 shrink-0 text-xs"
                :aria-label="t('databaseExport.rowsPerTableLimit')"
                @blur="rowsPerTableLimitInput = normalizedRowsPerTableLimit().toString()"
              />
            </div>
            <p v-if="includeData && limitRowsPerTable" class="pl-5 text-[11px] leading-relaxed text-muted-foreground">
              {{ t("databaseExport.limitRowsPerTableDescription") }}
            </p>
            <div v-if="includeData && limitRowsPerTable" class="pl-5 space-y-1.5">
              <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
                <div class="flex items-center gap-2">
                  <label for="database-export-row-limit-sort-column" class="shrink-0 text-xs text-muted-foreground">
                    {{ t("databaseExport.rowLimitSortColumn") }}
                  </label>
                  <Input id="database-export-row-limit-sort-column" v-model="rowLimitSortColumnInput" class="h-7 w-44 text-xs" :placeholder="t('databaseExport.rowLimitSortColumnPlaceholder')" :aria-label="t('databaseExport.rowLimitSortColumn')" />
                </div>
                <div class="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs" role="radiogroup" :aria-label="t('databaseExport.rowLimitSortDirection')">
                  <label class="flex cursor-pointer items-center gap-1.5">
                    <input v-model="rowLimitSortDescending" type="radio" :value="false" name="row-limit-sort-direction" class="accent-primary" />
                    <span>{{ t("databaseExport.rowLimitSortEarliestFirst") }}</span>
                  </label>
                  <label class="flex cursor-pointer items-center gap-1.5">
                    <input v-model="rowLimitSortDescending" type="radio" :value="true" name="row-limit-sort-direction" class="accent-primary" />
                    <span>{{ t("databaseExport.rowLimitSortLatestFirst") }}</span>
                  </label>
                </div>
              </div>
              <p class="text-[11px] leading-relaxed text-muted-foreground">
                {{ t("databaseExport.rowLimitSortDescription") }}
              </p>
            </div>
            <div v-if="isTauriRuntime()" class="border-t border-border/60 pt-2.5">
              <ExportExecutionMode v-model="executionMode" />
            </div>
          </div>
        </div>

        <!-- Progress View -->
        <div v-if="isExporting || exportDone || exportError || exportCancelled" class="py-3 space-y-3">
          <div v-if="exportAllDatabases && batchDatabaseTotal" class="text-xs text-muted-foreground">
            {{ t("databaseExport.currentDatabase", { current: batchDatabaseIndex, total: batchDatabaseTotal }) }}
          </div>
          <div class="space-y-2">
            <div v-if="!exportAllDatabases || !exportDone" class="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 v-if="isExporting && desktopTaskStatus !== 'Queued' && !exportDone && !exportError && !exportCancelled" class="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
              <span>{{ progressStatusText }}</span>
            </div>

            <div v-if="desktopTaskStatus !== 'Queued'" class="w-full bg-muted rounded-full h-2 overflow-hidden">
              <div v-if="isPreparingExport" class="database-export-progress-indeterminate h-full rounded-full bg-primary" />
              <div v-else class="h-full rounded-full transition-[width] duration-300" :class="exportError ? 'bg-destructive' : exportCancelled ? 'bg-yellow-500' : exportDone ? 'bg-green-500' : 'bg-primary'" :style="{ width: `${exportDone ? 100 : progressPercent}%` }" />
            </div>

            <div v-if="exportProgress && desktopTaskStatus !== 'Queued' && !isPreparingExport" class="text-xs text-muted-foreground tabular-nums">
              {{ exportAllDatabases ? t("databaseExport.allRowsExported", { count: exportProgress.rowsExported.toLocaleString() }) : t("databaseExport.rowsExported", { current: exportProgress.objectIndex, total: exportProgress.totalObjects, count: exportProgress.rowsExported.toLocaleString() }) }}
            </div>
            <div v-if="exportElapsedText" class="text-xs text-muted-foreground tabular-nums">
              {{ t("exportProgress.elapsed", { duration: exportElapsedText }) }}
            </div>
          </div>

          <!-- Status messages -->
          <div v-if="exportDone" class="text-xs text-green-600 font-medium">
            {{ t("databaseExport.exportSuccess") }}
          </div>
          <div v-if="exportDone && exportWarning" class="space-y-2">
            <div class="whitespace-pre-wrap break-words text-xs text-amber-600 dark:text-amber-400">
              {{ exportWarning }}
            </div>
            <Button v-if="canChangeQueryTimeout" variant="outline" size="sm" @click="emit('openConnectionSettings', connectionId)">
              <Wrench class="mr-1 h-3.5 w-3.5" />
              {{ t("editor.changeQueryTimeout") }}
            </Button>
          </div>
          <div v-else-if="exportError" class="text-xs text-destructive font-medium">
            {{ t("databaseExport.exportError", { error: exportError }) }}
          </div>
          <div v-else-if="exportCancelled" class="text-xs text-yellow-600 font-medium">
            {{ t("databaseExport.exportCancelled") }}
          </div>
        </div>
      </div>

      <DialogFooter>
        <template v-if="!isExporting && !exportDone && !exportError && !exportCancelled">
          <Button variant="outline" size="sm" @click="open = false">
            {{ t("transfer.cancel") }}
          </Button>
          <Button size="sm" :disabled="!canExport" @click="startExport">
            <Download class="w-3.5 h-3.5 mr-1.5" />
            {{ exportAllDatabases ? t("databaseExport.exportAllDatabases") : t("databaseExport.export") }}
          </Button>
        </template>
        <template v-else-if="isExporting">
          <Button variant="outline" size="sm" @click="open = false">
            {{ t("databaseExport.runInBackground") }}
          </Button>
          <Button variant="destructive" size="sm" :disabled="desktopTaskStatus === 'Cancelling'" @click="cancelExport">
            <X class="w-3.5 h-3.5 mr-1.5" />
            {{ t("transfer.cancel") }}
          </Button>
        </template>
        <template v-else>
          <Button v-if="canRevealFile" size="sm" :disabled="isRevealing" @click="revealExportFile">
            <Loader2 v-if="isRevealing" class="mr-1 h-3.5 w-3.5 animate-spin" />
            <FolderOpen v-else class="mr-1 h-3.5 w-3.5" />
            {{ t("exportProgress.openFolder") }}
          </Button>
          <Button size="sm" variant="outline" @click="open = false">
            {{ t("common.close") }}
          </Button>
        </template>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
.database-export-progress-indeterminate {
  width: 42%;
  animation: database-export-progress-slide 1.15s ease-in-out infinite;
}

@keyframes database-export-progress-slide {
  0% {
    transform: translateX(-110%);
  }
  50% {
    transform: translateX(70%);
  }
  100% {
    transform: translateX(250%);
  }
}
</style>
