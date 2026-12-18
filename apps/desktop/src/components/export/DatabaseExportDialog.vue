<script setup lang="ts">
import ObjectIcon from "@/components/icons/ObjectIcon.vue";
import { normalizeExportBatchSize } from "@/lib/export/exportReadOptions";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Dialog, DialogHeader, DialogTitle, DialogFooter, DialogContent } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { HelpTooltip } from "@/components/ui/tooltip";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import DatabaseExportCheckbox from "./DatabaseExportCheckbox.vue";
import ExportAdvancedSettings from "./ExportAdvancedSettings.vue";
import { mysqlDataCharsetEnabled } from "@/lib/connection/mysqlDataCharset";
import ConnectionTreeSelect from "@/components/connection/ConnectionTreeSelect.vue";
import SearchableSelect from "@/components/ui/searchable-select/SearchableSelect.vue";
import * as api from "@/lib/backend/api";
import type { DatabaseExportSelectedObject, ExportProgress } from "@/lib/backend/api";
import { isSchemaAware, isSingleDatabase } from "@/lib/database/databaseFeatureSupport";
import { databaseOptionsForConnection, fetchNamespaceOptionsForConnection } from "@/composables/useDatabaseOptions";
import { buildAllDatabaseExportPlan, filterExportableSchemas, generateDatabaseExportId, runDatabaseExportUntilTerminal, runWithDatabaseBackupSnapshot, shouldUseDatabaseBackupSnapshot, type AllDatabaseExportPlanItem } from "@/lib/export/databaseExport";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { promptExportSavePath } from "@/lib/export/exportPath";
import { useToast } from "@/composables/useToast";
import { Input } from "@/components/ui/input";
import { Download, Search, X, Loader2, Wrench, FolderOpen } from "@lucide/vue";
import { formatDataTransferDuration, useExportTracker } from "@/composables/useExportTracker";
import { isQueryTimeoutErrorMessage } from "@/lib/sql/queryError";
import type { SqlInsertDialect, SqlInsertMode } from "@/lib/export/sqlInsertMode";
import { revealExportedPath } from "@/lib/export/exportPath";
import { translateBackendError } from "@/i18n/backend-errors";
import { databaseExportFileStem, loadSavedDatabaseExportOptions, MAX_ROWS_PER_TABLE_LIMIT, MAX_SPLIT_SQL_PART_MB, MIN_ROWS_PER_TABLE_LIMIT, MIN_SPLIT_SQL_PART_MB, normalizeRowsPerTableLimit, saveDatabaseExportOptions, type DatabaseExportOrganization } from "@/lib/export/databaseExportOptions";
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
const settings = useSettingsStore();
const batchSize = ref(settings.editorSettings.exportBatchSize);

const props = defineProps<{
  prefillConnectionId?: string;
  prefillDatabase?: string;
  prefillSchema?: string;
  prefillTable?: string;
  prefillTables?: string[];
  prefillObjects?: DatabaseExportSelectedObject[];
  prefillAllDatabases?: boolean;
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
const objects = ref<DatabaseExportSelectedObject[]>([]);
const objectScope = ref<"schema" | "objects">("schema");
const selectedKeys = ref(new Set<string>());
const objectTypeFilter = ref("");
const loadingTables = ref(false);
const tableFilter = ref("");
const tableError = ref<string | null>(null);
const objectCatalogError = ref<string | null>(null);
let metadataLoadId = 0;
let schemaLoadId = 0;
let objectLoadId = 0;

function objectKey(object: DatabaseExportSelectedObject) {
  return JSON.stringify([object.objectType, object.name, object.signature?.trim() || null]);
}

function normalizedObject(object: DatabaseExportSelectedObject): DatabaseExportSelectedObject {
  return { ...object, objectType: object.objectType.trim().toUpperCase().replaceAll(" ", "_") };
}

function resetObjectSelection() {
  objectLoadId++;
  objects.value = [];
  selectedKeys.value = new Set();
  objectTypeFilter.value = "";
  tableFilter.value = "";
  objectScope.value = "schema";
  tableError.value = null;
  objectCatalogError.value = null;
  loadingTables.value = false;
}

const exportableObjects = computed(() => objects.value.filter((object) => (object.objectType === "TABLE" ? includeStructure.value || includeData.value : includeObjects.value)));
const objectTypes = computed(() => [...new Set(exportableObjects.value.map((object) => object.objectType))].sort());
const filteredObjects = computed(() => {
  const matchingNames = new Set(
    filterTableNames(
      exportableObjects.value.map((object) => object.name),
      tableFilter.value,
    ),
  );
  return exportableObjects.value.filter((object) => matchingNames.has(object.name) && (!objectTypeFilter.value || object.objectType === objectTypeFilter.value));
});
const selectedObjects = computed(() => exportableObjects.value.filter((object) => selectedKeys.value.has(objectKey(object))));
const contentMode = computed(() => {
  if (includeStructure.value) return includeData.value ? "both" : "structure";
  if (includeData.value && !includeObjects.value) return "data";
  return null;
});
let objectsBeforeDataPreset: boolean | undefined;

function setContentMode(mode: "both" | "structure" | "data") {
  includeData.value = mode !== "structure";
  includeStructure.value = mode !== "data";
  if (mode === "data") {
    objectsBeforeDataPreset ??= includeObjects.value;
    includeObjects.value = false;
  } else if (objectsBeforeDataPreset !== undefined) {
    includeObjects.value = objectsBeforeDataPreset;
    objectsBeforeDataPreset = undefined;
  }
}

function setIncludeObjects(included: boolean) {
  objectsBeforeDataPreset = undefined;
  includeObjects.value = included;
}

function selectObject(object: DatabaseExportSelectedObject, selected: boolean) {
  const next = new Set(selectedKeys.value);
  if (selected) next.add(objectKey(object));
  else next.delete(objectKey(object));
  selectedKeys.value = next;
}

function setMatchingObjects(selected: boolean) {
  const next = new Set(selectedKeys.value);
  for (const object of filteredObjects.value) {
    if (selected) next.add(objectKey(object));
    else next.delete(objectKey(object));
  }
  selectedKeys.value = next;
}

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
const oracleDrop = ref(false);
const omitAutoIncrement = ref(savedOptions.omitAutoIncrement);
const omitDatabaseQualifier = ref(savedOptions.omitDatabaseQualifier);
const preserveOriginalLanguage = ref(savedOptions.preserveOriginalLanguage);
const outputOrganization = ref<DatabaseExportOrganization>(savedOptions.outputOrganization);
const objectDestination = ref(savedOptions.objectDestination);
const mergePackageBody = ref(savedOptions.mergePackageBody);
const omitSourceSchema = ref(savedOptions.omitSourceSchema);
const oracleOmitSourceSchema = ref(false);
const includeStorage = ref(false);
const includeGrants = ref(false);
const oracleFamilyExport = computed(() => ["oracle", "oceanbase-oracle"].includes(store.getConfig(connectionId.value)?.db_type ?? ""));
const activeDrop = computed({
  get: () => (oracleFamilyExport.value ? oracleDrop.value : dropTableIfExists.value),
  set: (value) => {
    const option = oracleFamilyExport.value ? oracleDrop : dropTableIfExists;
    option.value = value;
  },
});
const activeOmitSourceSchema = computed({
  get: () => (oracleFamilyExport.value ? oracleOmitSourceSchema.value : omitSourceSchema.value),
  set: (value) => {
    const option = oracleFamilyExport.value ? oracleOmitSourceSchema : omitSourceSchema;
    option.value = value;
  },
});
const canAddDrop = computed(() => includeStructure.value || (oracleFamilyExport.value && includeObjects.value));
const canIncludeStorage = computed(() => includeStructure.value && oracleFamilyExport.value);
const canIncludeGrants = computed(() => (includeStructure.value || includeObjects.value) && oracleFamilyExport.value);
const canOutputObjectFiles = computed(() => !exportAllDatabases.value && !isPostgresAllSchemas.value);
const effectiveOutputOrganization = computed(() => ((outputOrganization.value === "objects" && !canOutputObjectFiles.value) || (outputOrganization.value === "table" && !canSplitSqlByTable.value) ? "single" : outputOrganization.value));
const splitSqlOutput = computed(() => effectiveOutputOrganization.value === "split");
const archiveOutput = computed(() => effectiveOutputOrganization.value !== "single");

function objectOutputRequest(): api.DatabaseExportRequest["objectOutput"] {
  if (effectiveOutputOrganization.value !== "objects") return undefined;
  return {
    destination: isTauriRuntime() ? objectDestination.value : "zip",
    mergePackageBody: includeObjects.value && mergePackageBody.value,
  };
}
const splitSqlPartMaxMb = ref(savedOptions.splitSqlPartMaxMb);
const limitRowsPerTable = ref(savedOptions.limitRowsPerTable);
const rowsPerTableLimitInput = ref<string>(savedOptions.rowsPerTableLimit.toString());
const rowLimitSortColumnInput = ref(savedOptions.rowLimitSortColumn);
const rowLimitSortDescending = ref(savedOptions.rowLimitSortDescending);
const executionMode = ref<ManualExportMode>("immediate");
const desktopTaskStatus = ref<ExportTask["status"] | null>(null);
let disposed = false;

function applyStoredExportOptions() {
  batchSize.value = settings.editorSettings.exportBatchSize;
  const saved = loadSavedDatabaseExportOptions();
  includeStructure.value = saved.includeStructure;
  includeData.value = saved.includeData;
  insertDialect.value = saved.insertDialect;
  insertMode.value = saved.insertMode;
  includeObjects.value = saved.includeObjects;
  objectsBeforeDataPreset = undefined;
  includeCreateDatabase.value = saved.includeCreateDatabase;
  dropTableIfExists.value = saved.dropTableIfExists;
  oracleDrop.value = false;
  omitAutoIncrement.value = saved.omitAutoIncrement;
  omitDatabaseQualifier.value = saved.omitDatabaseQualifier;
  preserveOriginalLanguage.value = saved.preserveOriginalLanguage;
  outputOrganization.value = saved.outputOrganization;
  objectDestination.value = saved.objectDestination;
  mergePackageBody.value = saved.mergePackageBody;
  omitSourceSchema.value = saved.omitSourceSchema;
  oracleOmitSourceSchema.value = false;
  includeStorage.value = false;
  includeGrants.value = false;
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
    outputOrganization: outputOrganization.value,
    objectDestination: objectDestination.value,
    mergePackageBody: mergePackageBody.value,
    omitSourceSchema: omitSourceSchema.value,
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
const splitSqlByTable = computed(() => effectiveOutputOrganization.value === "table");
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
  const hasContent = includeStructure.value || includeData.value || includeObjects.value;
  if (!connectionId.value || !hasContent || isExporting.value) return false;
  if (exportAllDatabases.value) return selectedDatabases.value.length > 0 && !loadingMeta.value;
  if (isPostgresAllSchemas.value) return database.value && schemas.value.length > 0 && !loadingMeta.value;
  return !!(database.value && schema.value && !loadingTables.value && !tableError.value && (objectScope.value === "schema" || selectedObjects.value.length > 0));
});

function selectedObjectsRequest(): DatabaseExportSelectedObject[] | undefined {
  if (exportAllDatabases.value || isPostgresAllSchemas.value || objectScope.value === "schema") return undefined;
  return selectedObjects.value;
}

function exportSqlOptions(): api.DatabaseExportRequest["sqlOptions"] {
  const options = {
    omitSourceSchema: canOutputObjectFiles.value && activeOmitSourceSchema.value,
    includeStorage: canIncludeStorage.value && includeStorage.value,
    includeGrants: canIncludeGrants.value && includeGrants.value,
  };
  return oracleFamilyExport.value || options.omitSourceSchema ? options : undefined;
}

function exportRequestOptions() {
  const objects = selectedObjectsRequest();
  return {
    selectedObjects: objects,
    exactObjectSelection: objects !== undefined,
    objectOutput: objectOutputRequest(),
    sqlOptions: exportSqlOptions(),
    includeStructure: includeStructure.value,
    includeData: includeData.value,
    insertDialect: insertDialect.value,
    insertMode: insertMode.value,
    includeObjects: includeObjects.value,
    includeCreateDatabase: effectiveOutputOrganization.value !== "objects" && includeCreateDatabase.value,
    dropTableIfExists: canAddDrop.value && activeDrop.value,
    omitAutoIncrement: omitAutoIncrement.value,
    omitDatabaseQualifier: omitDatabaseQualifier.value,
    preserveOriginalLanguage: preserveOriginalLanguage.value,
    batchSize: normalizeExportBatchSize(batchSize.value, settings.editorSettings.exportBatchSize),
    ...sqlSplitOptions.value,
    rowLimitPerTable: rowsPerTableLimitRequest(),
    rowLimitSortColumn: rowLimitSortColumnRequest(),
    rowLimitSortDescending: rowLimitSortDescendingRequest(),
  };
}

const selectedObjectCount = computed(() => (objectScope.value === "schema" ? exportableObjects.value : selectedObjects.value).length);
const selectedObjectNames = () => (objectScope.value === "objects" ? selectedObjects.value.map((object) => object.name) : []);
const filePreview = ref<api.PlannedDatabaseExportFile[]>([]);
const filePreviewError = ref<string | null>(null);
const previewRequestKey = computed(() => {
  const config = store.getConfig(connectionId.value);
  if (!open.value || !config || !canExport.value || !objectOutputRequest()) return "";
  return JSON.stringify({
    fingerprint: connectionConfigFingerprint(config),
    request: { exportId: "", filePath: "", connectionId: connectionId.value, database: database.value, schema: schema.value, ...exportRequestOptions() },
  });
});
const previewFileName = computed(() => {
  const stem = sanitizeFileName(isTauriRuntime() ? databaseExportFileStem(database.value, selectedObjectNames()) : database.value);
  return `${stem}.${archiveOutput.value ? "zip" : "sql"}`;
});

watch(previewRequestKey, (key, _, onCleanup) => {
  filePreview.value = [];
  filePreviewError.value = null;
  if (!key) return;
  let stale = false;
  const timer = setTimeout(async () => {
    try {
      const { request }: { request: api.DatabaseExportRequest } = JSON.parse(key);
      const files = await api.planDatabaseObjectExport(request);
      if (!stale && key === previewRequestKey.value) filePreview.value = files;
    } catch (error) {
      if (!stale && key === previewRequestKey.value) filePreviewError.value = translateBackendError(t, error);
    }
  }, 120);
  onCleanup(() => {
    stale = true;
    clearTimeout(timer);
  });
});

const selectedDatabaseSet = computed(() => new Set(selectedDatabases.value));
const filteredDatabases = computed(() => {
  const q = databaseFilter.value.trim().toLowerCase();
  if (!q) return databases.value;
  return databases.value.filter((name) => name.toLowerCase().includes(q));
});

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
  const request = ++metadataLoadId;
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
    if (request !== metadataLoadId || connectionId.value !== connId || !open.value) return;
    databases.value = names;
    selectedDatabases.value = exportAllDatabases.value ? [...names] : [];
    resetObjectSelection();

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
    if (request === metadataLoadId && connectionId.value === connId) databases.value = [];
  } finally {
    if (request === metadataLoadId) loadingMeta.value = false;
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

  const [connection, db] = [connectionId.value, database.value];
  const request = ++schemaLoadId;
  const schemaList = filterExportableSchemas(await api.listSchemas(connection, db), config?.db_type);
  if (request !== schemaLoadId || !open.value || connectionId.value !== connection || database.value !== db) return;
  const selected = preferredSchema && schemaList.includes(preferredSchema) ? preferredSchema : schemaList.includes("public") ? "public" : (schemaList[0] ?? "");
  schemas.value = schemaList;
  schema.value = selected;
}

async function loadTables(preferredTable = "", preferredTables: string[] = [], preferredObjects: DatabaseExportSelectedObject[] = []) {
  resetObjectSelection();
  const [connection, db, owner] = [connectionId.value, database.value, schema.value];
  if (!connection || !db || !owner || owner === POSTGRES_ALL_SCHEMAS) return;
  const request = objectLoadId;
  const current = () => request === objectLoadId && open.value && connectionId.value === connection && database.value === db && schema.value === owner;
  loadingTables.value = true;
  try {
    const [relations, catalog] = await Promise.allSettled([api.listTables(connection, db, owner), api.listObjects(connection, db, owner)]);
    if (!current()) return;
    if (relations.status === "rejected") throw relations.reason;
    const mysql = store.getConfig(connection)?.db_type === "mysql";
    const relationKinds = ["TABLE", "VIEW", "MATERIALIZED_VIEW"];
    const definitionKinds = new Set([...relationKinds, "PROCEDURE", "FUNCTION", "SEQUENCE", "PACKAGE", "PACKAGE_BODY", ...(mysql ? ["TRIGGER", "EVENT"] : [])]);
    const byIdentity = new Map<string, DatabaseExportSelectedObject>();
    const add = (object: DatabaseExportSelectedObject) => {
      const normalized = normalizedObject(object);
      if (definitionKinds.has(normalized.objectType)) byIdentity.set(objectKey(normalized), normalized);
    };
    for (const table of relations.value) {
      const kind = table.table_type.toUpperCase();
      add({ name: table.name, objectType: kind.includes("MATERIALIZED") && kind.includes("VIEW") ? "MATERIALIZED_VIEW" : kind.includes("VIEW") ? "VIEW" : "TABLE" });
    }
    if (catalog.status === "fulfilled") {
      for (const object of catalog.value) {
        if (!object.object_type.toUpperCase().includes("TABLE") && !object.object_type.toUpperCase().includes("VIEW")) {
          add({ name: object.name, objectType: object.object_type, signature: object.signature ?? undefined });
        }
      }
    } else {
      objectCatalogError.value = translateBackendError(t, catalog.reason);
    }
    for (const object of preferredObjects) add(object);
    objects.value = [...byIdentity.values()].sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
    const preferred = new Set(preferredObjects.map((object) => objectKey(normalizedObject(object))));
    const names = new Set([...preferredTables, ...(preferredTable ? [preferredTable] : [])]);
    if (preferred.size || names.size) {
      objectScope.value = "objects";
      const picked = objects.value.filter((object) => (preferred.size ? preferred.has(objectKey(object)) : relationKinds.includes(object.objectType) && names.has(object.name)));
      selectedKeys.value = new Set(picked.map(objectKey));
      if (picked.some((object) => object.objectType !== "TABLE")) includeObjects.value = true;
    }
  } catch (error) {
    if (current()) tableError.value = error instanceof Error ? error.message : String(error);
  } finally {
    if (current()) loadingTables.value = false;
  }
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
    objectKeys: [...selectedKeys.value],
    objectScope: objectScope.value,
    output: objectOutputRequest(),
    objectNames: selectedObjectNames(),
    mode: executionMode.value,
    split: sqlOutputIsZip.value,
    archive: archiveOutput.value,
    request: exportRequestOptions(),
  };
  let destination: string;
  try {
    if (captured.allDatabases || captured.output?.destination === "directory") {
      const { open: openDialog } = await import("@tauri-apps/plugin-dialog");
      const path = await openDialog({ directory: true, multiple: false, title: t("databaseExport.selectExportDirectory") });
      if (typeof path !== "string") return;
      destination = path;
    } else {
      const name = sanitizeFileName(databaseExportFileStem(captured.database || "database", captured.objectNames) || "database");
      const path = await promptExportSavePath({ defaultFileName: `${name}.${captured.archive ? "zip" : "sql"}`, filters: [{ name: captured.archive ? "ZIP" : "SQL", extensions: [captured.archive ? "zip" : "sql"] }] });
      if (!path) return;
      destination = path;
    }
    const { dirname } = await import("@tauri-apps/api/path");
    await api.recordDatabaseExportDestination(captured.allDatabases || captured.output?.destination === "directory" ? destination : await dirname(destination));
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
    objectScope.value !== captured.objectScope ||
    JSON.stringify([...selectedKeys.value]) !== JSON.stringify(captured.objectKeys) ||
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
    let cancellationDetail: string | null = null;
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
          cancellationDetail = terminal.error ?? null;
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
        error: cancelled ? cancellationDetail : null,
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

  // Web selects the filename and manages the server-side destination.
  const filePath = `__web_export_${exportId.value}.${archiveOutput.value ? "zip" : "sql"}`;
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
          ...exportRequestOptions(),
          snapshotSessionId,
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
              dropTableIfExists: canAddDrop.value && activeDrop.value,
              sqlOptions: exportSqlOptions(),
              omitAutoIncrement: omitAutoIncrement.value,
              omitDatabaseQualifier: omitDatabaseQualifier.value,
              preserveOriginalLanguage: preserveOriginalLanguage.value,
              snapshotSessionId,
              batchSize: normalizeExportBatchSize(batchSize.value, settings.editorSettings.exportBatchSize),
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
  metadataLoadId++;
  schemaLoadId++;
  loadingMeta.value = false;
  desktopTaskStatus.value = null;
  executionMode.value = getDefaultExportExecutionMode();
  connectionId.value = "";
  database.value = "";
  databases.value = [];
  schema.value = "";
  schemas.value = [];
  resetObjectSelection();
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
  resetObjectSelection();
  loadDatabases(id);
});

watch(database, (db) => {
  if (exportAllDatabases.value) return;
  // 单数据库架构下，"源数据库"由 schema 驱动，跳过此处的 schema 重新加载
  if (isSingleDb.value) return;
  schema.value = "";
  schemas.value = [];
  resetObjectSelection();
  if (db) loadSchemas(props.prefillSchema).catch((e) => toast(String(e), 5000));
});

watch(schema, (value) => {
  if (exportAllDatabases.value) return;
  // 单数据库架构下，schema 即 database，同步 database 值
  if (isSingleDb.value) {
    database.value = value;
  }
  resetObjectSelection();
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
    outputOrganization,
    objectDestination,
    mergePackageBody,
    omitSourceSchema,
    splitSqlPartMaxMb,
    limitRowsPerTable,
    rowsPerTableLimitInput,
    rowLimitSortColumnInput,
    rowLimitSortDescending,
  ],
  () => {
    if (open.value) {
      persistExportOptions();
    }
  },
);
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="flex max-h-[85vh] w-full max-w-[min(960px,calc(100vw-2rem))] flex-col overflow-hidden" @interact-outside.prevent>
      <DialogHeader>
        <DialogTitle class="flex items-center gap-2">
          <Download class="w-4 h-4" />
          {{ t("databaseExport.title") }}
        </DialogTitle>
      </DialogHeader>

      <div class="flex-1 min-h-0 overflow-auto space-y-4 py-2">
        <p v-if="mysqlDataCharsetEnabled(store.getConfig(connectionId))" class="text-xs text-muted-foreground">{{ t("connection.mysqlDataCharsetExportHint") }}</p>
        <!-- Connection / Database / Schema Selection -->
        <div v-if="!isExporting && !exportDone && !exportError && !exportCancelled" class="grid grid-cols-1 gap-6 md:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
          <div class="min-w-0 space-y-4">
            <div class="min-w-0 space-y-1.5">
              <Label class="text-xs">{{ t("transfer.sourceConnection") }}</Label>
              <ConnectionTreeSelect
                v-model="connectionId"
                :connections="sqlConnections"
                :layout="store.sidebarLayout"
                :placeholder="t('diff.selectConnection')"
                :search-placeholder="t('transfer.searchConnection')"
                :empty-text="t('common.noResults')"
                trigger-class="h-8 w-full max-w-none justify-between gap-1.5 text-xs"
                list-class="w-[var(--reka-popover-trigger-width)]"
              >
                <template #trigger-label="{ value, label }">{{ [...(store.connectionGroupPaths.get(value) ?? []), label].join(" / ") }}</template>
              </ConnectionTreeSelect>
            </div>

            <div v-if="exportAllDatabases && databases.length" class="space-y-2">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <Label class="text-xs">{{ t("databaseExport.databaseSelection") }}</Label>
                <div class="text-px-11 text-muted-foreground">
                  {{ t("databaseExport.selectedDatabases", { selected: selectedDatabases.length, total: databases.length }) }}
                </div>
              </div>
              <div class="space-y-2 rounded border border-border/60 p-2">
                <div class="relative">
                  <Search class="absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input v-model="databaseFilter" class="h-7 pl-7 text-xs" :placeholder="t('databaseExport.filterDatabases')" />
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <Button variant="outline" size="sm" class="h-7 px-2 text-xs" @click="selectAllDatabases">
                    {{ t("databaseExport.selectAllDatabases") }}
                  </Button>
                  <Button variant="outline" size="sm" class="h-7 px-2 text-xs" @click="clearSelectedDatabases">
                    {{ t("databaseExport.clearDatabases") }}
                  </Button>
                </div>
                <div class="max-h-44 overflow-auto space-y-1 pr-1">
                  <DatabaseExportCheckbox v-for="db in filteredDatabases" :key="db" :model-value="selectedDatabaseSet.has(db)" class="w-full min-w-0 rounded px-1.5 py-1 hover:bg-muted" @update:model-value="toggleDatabase(db)">
                    <span class="truncate">{{ db }}</span>
                  </DatabaseExportCheckbox>
                </div>
              </div>
            </div>

            <div v-else-if="(databases.length && !isSingleDb) || schemas.length" class="grid grid-cols-1 gap-3" :class="databases.length && !isSingleDb && schemas.length ? 'sm:grid-cols-2' : ''">
              <div v-if="databases.length && !isSingleDb" class="min-w-0 space-y-1.5">
                <Label class="text-xs">{{ t("transfer.sourceDatabase") }}</Label>
                <SearchableSelect v-model="database" :options="databases" :placeholder="t('diff.selectDatabase')" :search-placeholder="t('transfer.searchDatabase')" :empty-text="t('common.noResults')" trigger-variant="outline" trigger-class="h-8 w-full justify-between text-xs" />
              </div>

              <div v-if="schemas.length" class="min-w-0 space-y-1.5">
                <Label class="text-xs">{{ t("diff.selectSchema") }}</Label>
                <SearchableSelect
                  v-model="schema"
                  :options="store.getConfig(connectionId)?.db_type === 'postgres' ? [POSTGRES_ALL_SCHEMAS, ...schemas] : schemas"
                  :display-name="(value) => (value === POSTGRES_ALL_SCHEMAS ? t('databaseExport.allSchemas') : value)"
                  :placeholder="t('diff.selectSchema')"
                  :search-placeholder="t('diff.selectSchema')"
                  :empty-text="t('common.noResults')"
                  trigger-variant="outline"
                  trigger-class="h-8 w-full justify-between text-xs"
                />
              </div>
            </div>

            <fieldset class="space-y-2">
              <legend class="text-sm font-medium">{{ t("databaseExport.contentHeading") }}</legend>
              <div class="flex flex-wrap gap-4">
                <label v-for="mode in ['both', 'structure', 'data'] as const" :key="mode" class="flex cursor-pointer items-center gap-2 text-xs">
                  <input type="radio" name="database-export-content" :checked="contentMode === mode" @change="setContentMode(mode)" />
                  {{ t(`databaseExport.contentModes.${mode}`) }}
                </label>
              </div>
              <div class="flex flex-wrap gap-x-4 gap-y-1">
                <DatabaseExportCheckbox v-model="includeStructure">{{ t("databaseExport.includeStructure") }}</DatabaseExportCheckbox>
                <DatabaseExportCheckbox v-model="includeData">{{ t("databaseExport.includeData") }}</DatabaseExportCheckbox>
                <DatabaseExportCheckbox :model-value="includeObjects" @update:model-value="setIncludeObjects">{{ t("databaseExport.includeObjects") }}</DatabaseExportCheckbox>
              </div>
            </fieldset>

            <fieldset v-if="!exportAllDatabases && schema && !isPostgresAllSchemas" class="space-y-2">
              <legend class="text-sm font-medium">{{ t("databaseExport.scopeHeading") }}</legend>
              <div class="flex flex-wrap gap-4">
                <label class="flex cursor-pointer items-center gap-2 text-xs"><input v-model="objectScope" type="radio" name="database-export-scope" value="schema" />{{ t("databaseExport.wholeSchema") }}</label>
                <label class="flex cursor-pointer items-center gap-2 text-xs"><input v-model="objectScope" type="radio" name="database-export-scope" value="objects" />{{ t("databaseExport.chooseObjects") }}</label>
              </div>
              <p v-if="loadingTables" role="status" class="text-xs text-muted-foreground">{{ t("databaseExport.loadingTables") }}</p>
              <p v-else-if="tableError" role="alert" class="text-xs text-destructive">{{ t("databaseExport.tableLoadError", { error: tableError }) }}</p>
              <template v-else-if="objectScope === 'objects'">
                <p v-if="objectCatalogError" role="status" class="text-xs text-muted-foreground">{{ t("databaseExport.objectCatalogWarning", { error: objectCatalogError }) }}</p>
                <div class="flex min-w-0 flex-wrap items-center gap-2">
                  <div class="relative min-w-32 flex-1">
                    <Search class="absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                    <Input v-model="tableFilter" class="h-8 pl-7 text-xs" :aria-label="t('databaseExport.filterObjects')" :placeholder="t('databaseExport.filterObjects')" />
                  </div>
                  <Select :model-value="objectTypeFilter || 'all'" @update:model-value="(value) => (objectTypeFilter = value === 'all' ? '' : String(value))">
                    <SelectTrigger class="h-8 w-auto text-xs" :aria-label="t('databaseExport.allObjectTypes')"><SelectValue /></SelectTrigger>
                    <SelectContent position="popper" align="start">
                      <SelectItem value="all">{{ t("databaseExport.allObjectTypes") }}</SelectItem>
                      <SelectItem v-for="kind in objectTypes" :key="kind" :value="kind">{{ kind }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <Button variant="outline" size="sm" class="h-7 text-xs" :disabled="!filteredObjects.length" @click="setMatchingObjects(true)">{{ t("databaseExport.selectAllTables") }}</Button>
                  <Button variant="outline" size="sm" class="h-7 text-xs" :disabled="!filteredObjects.length" @click="setMatchingObjects(false)">{{ t("databaseExport.clearTables") }}</Button>
                  <span class="text-xs text-muted-foreground">{{ t("databaseExport.objectSelectionCount", { selected: selectedObjectCount, matched: filteredObjects.length }) }}</span>
                </div>
                <div class="max-h-56 overflow-auto rounded-md border border-border">
                  <DatabaseExportCheckbox v-for="object in filteredObjects" :key="objectKey(object)" :model-value="selectedKeys.has(objectKey(object))" class="min-w-0 border-b border-border/60 px-2.5 py-1.5 last:border-b-0 hover:bg-muted/60" @update:model-value="selectObject(object, $event)">
                    <ObjectIcon v-if="object.objectType === 'TABLE'" kind="TABLE" />
                    <span class="min-w-0 flex-1 truncate" :title="object.signature ? object.name + ' ' + object.signature : object.name"
                      >{{ object.name }}<span v-if="object.signature" class="text-muted-foreground"> {{ object.signature }}</span></span
                    >
                    <span class="shrink-0 text-muted-foreground">{{ object.objectType }}</span>
                  </DatabaseExportCheckbox>
                  <p v-if="!filteredObjects.length" class="px-2.5 py-2 text-xs text-muted-foreground">{{ t("common.noResults") }}</p>
                </div>
              </template>
            </fieldset>
          </div>

          <!-- Options -->
          <div class="min-w-0 space-y-4 border-t border-border pt-4 md:border-l md:border-t-0 md:pl-5 md:pt-0">
            <fieldset class="space-y-2">
              <legend class="text-sm font-medium">{{ t("databaseExport.outputHeading") }}</legend>
              <div class="divide-y divide-border overflow-hidden rounded-md border border-border">
                <label v-for="organization in ['single', 'objects', 'split', 'table'] as const" :key="organization" class="flex items-center gap-2 px-3 py-2 text-xs" :class="effectiveOutputOrganization === organization ? 'bg-muted' : 'hover:bg-muted/50'">
                  <input
                    type="radio"
                    name="database-export-output"
                    :value="organization"
                    :checked="effectiveOutputOrganization === organization"
                    :disabled="(organization === 'table' && !canSplitSqlByTable) || (organization === 'objects' && !canOutputObjectFiles)"
                    @change="outputOrganization = organization"
                  />
                  <span>{{ organization === "table" ? t("databaseExport.splitSqlByTable") : t(`databaseExport.outputModes.${organization}`) }}</span>
                </label>
              </div>
              <div v-if="effectiveOutputOrganization === 'objects'" class="space-y-2">
                <div v-if="isTauriRuntime()" class="flex flex-wrap items-center gap-4 text-xs">
                  <label class="flex items-center gap-2"><input v-model="objectDestination" type="radio" name="database-export-destination" value="directory" />{{ t("databaseExport.outputDirectory") }}</label>
                  <label class="flex items-center gap-2"><input v-model="objectDestination" type="radio" name="database-export-destination" value="zip" />ZIP</label>
                </div>
                <DatabaseExportCheckbox v-if="includeObjects" v-model="mergePackageBody">{{ t("databaseExport.mergePackageBody") }}</DatabaseExportCheckbox>
              </div>
              <label v-if="splitSqlOutput" class="flex flex-wrap items-center gap-2 text-xs">
                {{ t("databaseExport.splitSqlPartMaxMb") }}
                <Input v-model.number="splitSqlPartMaxMb" type="number" inputmode="numeric" :min="MIN_SPLIT_SQL_PART_MB" :max="MAX_SPLIT_SQL_PART_MB" class="h-7 w-24 text-xs" :aria-label="t('databaseExport.splitSqlPartMaxMb')" @blur="splitSqlPartMaxMb = normalizedSplitSqlPartMaxMb()" />
              </label>
              <p v-if="splitSqlOutput" class="text-xs text-muted-foreground">{{ t("databaseExport.splitSqlOutputDescription", { min: MIN_SPLIT_SQL_PART_MB, max: MAX_SPLIT_SQL_PART_MB }) }}</p>
            </fieldset>
            <div v-if="!exportAllDatabases && database" class="space-y-2">
              <div class="text-sm font-medium">{{ t("databaseExport.filePreview") }}</div>
              <p v-if="effectiveOutputOrganization !== 'objects'" class="break-all font-mono text-xs">{{ previewFileName }}</p>
              <p v-else-if="filePreviewError" class="break-words text-xs text-destructive" role="status">{{ filePreviewError }}</p>
              <ul v-else-if="filePreview.length" class="max-h-36 space-y-1 overflow-auto rounded-md border border-border p-2 font-mono text-xs">
                <li v-for="file in filePreview" :key="file.path" class="break-all">{{ file.path }}</li>
              </ul>
              <Loader2 v-else-if="previewRequestKey" class="h-3.5 w-3.5 animate-spin text-muted-foreground" aria-hidden="true" />
            </div>
            <ExportAdvancedSettings v-model="batchSize" :default-batch-size="settings.editorSettings.exportBatchSize">
              <DatabaseExportCheckbox v-if="isMysqlFamily && effectiveOutputOrganization !== 'objects'" v-model="includeCreateDatabase">
                {{ t("databaseExport.includeCreateDatabase") }}
              </DatabaseExportCheckbox>
              <DatabaseExportCheckbox v-model="activeDrop" :disabled="!canAddDrop" :class="canAddDrop && activeDrop ? 'text-destructive' : undefined">
                {{ t("databaseExport.dropTableIfExists") }}
              </DatabaseExportCheckbox>
              <p v-if="isPostgresFamily && includeStructure && activeDrop && effectiveOutputOrganization === 'objects'" class="pl-5 text-[11px] leading-relaxed text-muted-foreground">
                {{ t("databaseExport.independentObjectDrop") }}
              </p>
              <p v-else-if="isPostgresFamily && includeStructure && activeDrop && !includeObjects" class="pl-5 text-[11px] leading-relaxed text-muted-foreground">
                {{ t("databaseExport.dropTableIfExistsWithoutObjects") }}
              </p>
              <DatabaseExportCheckbox v-model="activeOmitSourceSchema" :disabled="!canOutputObjectFiles">
                {{ t("databaseExport.omitSourceSchema") }}
              </DatabaseExportCheckbox>
              <DatabaseExportCheckbox v-if="oracleFamilyExport" v-model="includeStorage" :disabled="!canIncludeStorage">
                {{ t("databaseExport.includeStorage") }}
              </DatabaseExportCheckbox>
              <DatabaseExportCheckbox v-if="oracleFamilyExport" v-model="includeGrants" :disabled="!canIncludeGrants">
                {{ t("databaseExport.includeGrants") }}
              </DatabaseExportCheckbox>
              <DatabaseExportCheckbox v-if="includeStructure && isMysqlFamily" v-model="omitAutoIncrement">
                {{ t("databaseExport.omitAutoIncrement") }}
              </DatabaseExportCheckbox>
              <DatabaseExportCheckbox v-if="includeData && isMysqlFamily" v-model="omitDatabaseQualifier">
                {{ t("databaseExport.omitDatabaseQualifier") }}
              </DatabaseExportCheckbox>
              <DatabaseExportCheckbox v-if="includeData" v-model="preserveOriginalLanguage">
                {{ t("databaseExport.preserveOriginalLanguage") }}
              </DatabaseExportCheckbox>
              <div class="flex items-center gap-2">
                <DatabaseExportCheckbox :model-value="insertDialect === 'standard'" :disabled="!includeData" @update:model-value="insertDialect = $event ? 'standard' : 'source'">
                  {{ t("databaseExport.standardSqlInsert") }}
                </DatabaseExportCheckbox>
                <HelpTooltip :label="t('databaseExport.standardSqlInsert')">{{ t("databaseExport.standardSqlInsertDescription") }}</HelpTooltip>
              </div>
              <div v-if="includeData" class="space-y-1">
                <div class="flex items-center gap-2 text-xs font-medium">
                  {{ t("grid.sqlInsertModeTitle") }}<HelpTooltip :label="t('grid.sqlInsertModeTitle')">{{ insertMode === "single" ? t("grid.sqlInsertModeSingleDescription") : t("grid.sqlInsertModeBatchDescription") }}</HelpTooltip>
                </div>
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
              </div>
              <div v-if="includeData" class="space-y-1.5">
                <div class="flex flex-wrap items-center gap-2 text-xs">
                  <DatabaseExportCheckbox v-model="limitRowsPerTable">
                    {{ t("databaseExport.limitRowsPerTable") }}
                  </DatabaseExportCheckbox>
                  <HelpTooltip :label="t('databaseExport.limitRowsPerTable')">{{ t("databaseExport.limitRowsPerTableDescription") }}</HelpTooltip>
                  <Input
                    v-if="limitRowsPerTable"
                    v-model="rowsPerTableLimitInput"
                    type="number"
                    inputmode="numeric"
                    :min="MIN_ROWS_PER_TABLE_LIMIT"
                    :max="MAX_ROWS_PER_TABLE_LIMIT"
                    class="h-7 w-28 text-xs"
                    :aria-label="t('databaseExport.rowsPerTableLimit')"
                    @blur="rowsPerTableLimitInput = normalizedRowsPerTableLimit().toString()"
                  />
                </div>
                <template v-if="limitRowsPerTable">
                  <div class="flex flex-wrap items-center gap-2 text-xs">
                    <Label for="database-export-row-limit-sort-column">{{ t("databaseExport.rowLimitSortColumn") }}</Label>
                    <Input id="database-export-row-limit-sort-column" v-model="rowLimitSortColumnInput" class="h-7 w-44 text-xs" :placeholder="t('databaseExport.rowLimitSortColumnPlaceholder')" />
                    <HelpTooltip :label="t('databaseExport.rowLimitSortColumn')">{{ t("databaseExport.rowLimitSortDescription") }}</HelpTooltip>
                  </div>
                  <div class="flex flex-wrap items-center gap-4 text-xs" role="radiogroup" :aria-label="t('databaseExport.rowLimitSortDirection')">
                    <label class="flex cursor-pointer items-center gap-1.5">
                      <input v-model="rowLimitSortDescending" type="radio" :value="false" name="row-limit-sort-direction" />
                      {{ t("databaseExport.rowLimitSortEarliestFirst") }}
                    </label>
                    <label class="flex cursor-pointer items-center gap-1.5">
                      <input v-model="rowLimitSortDescending" type="radio" :value="true" name="row-limit-sort-direction" />
                      {{ t("databaseExport.rowLimitSortLatestFirst") }}
                    </label>
                  </div>
                </template>
              </div>
            </ExportAdvancedSettings>
            <ExportExecutionMode v-if="isTauriRuntime()" v-model="executionMode" />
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
              <div v-if="isPreparingExport" data-indeterminate-progress class="database-export-progress-indeterminate h-full rounded-full bg-primary" />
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
            {{ exportProgress?.error || t("databaseExport.exportCancelled") }}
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
