<script setup lang="ts">
import { tableReads } from "@/lib/metadata/tableMetadataReads";
import { reactive, ref, computed, watch, type ComponentPublicInstance } from "vue";
import { useToast } from "@/composables/useToast";
import { useI18n } from "vue-i18n";
import dayjs from "dayjs";
import { useConnectionStore } from "@/stores/connectionStore";
import * as api from "@/lib/backend/api";
import { BackendErrorException } from "@/lib/backend/errorUtils";
import type { ColumnGenerateConfig, TableGenerateConfig } from "@/lib/dataGrid/dataGenerate";
import {
  defaultGeneratorParams,
  displayGeneratedValue,
  findGeneratorKey,
  fitsGeneratedPreviewString,
  formatGeneratedPreview,
  formatGeneratedValue,
  generateTableData,
  isUniqueGeneratedColumn,
  nextIntegerSequenceStart,
  supportsGeneratedMultiRowValues,
  UniqueValueGenerationError,
} from "@/lib/dataGrid/dataGenerate";
import { qualifiedTableName, quoteTableIdentifier } from "@/lib/table/tableSelectSql";
import { isComputedOrGeneratedColumnInfo } from "@/lib/table/tableEditing";
import { constrainMysqlGenerateColumns, mysqlGeneratePartitionQuery, MysqlGeneratePartitionError, type MysqlGeneratePartition } from "@/lib/dataGrid/mysqlGeneratePartitions";
import { loadSqlServerGenerateColumns } from "@/lib/dataGrid/sqlServerGenerateColumns";
import { SQLSERVER_LEGACY_COMPATIBILITY_DRIVER_KEY } from "@/lib/connection/sqlServerLegacyCompatibility";
import { isSqlServerInsertableColumn } from "@/lib/sql/insertValueHintColumns";
import { uniqueConstraintColumns } from "@/lib/table/uniqueConstraintColumns";
import { DATA_GRID_COL_AUTO_FIT_MAX_WIDTH, DATA_GRID_COL_MIN_WIDTH } from "@/lib/dataGrid/dataGridColumnWidth";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { truncateTableStatement } from "@/lib/database/dbAdminSql";
import { executeWithProductionSqlGuard } from "@/lib/database/productionExecutionGuard";
import GeneratorParamsPanel from "./params/GeneratorParamsPanel.vue";
import type { ColumnInfo, TableInfo } from "@/types/database";
import { cancelDataGenerateSession, getDataGenerateSession, startDataGenerateSession, type DataGenerateTarget } from "@/composables/useDataGenerateSession";

import { Dialog, DialogHeader, DialogTitle, DialogScrollContent, DialogContent, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Database, Table, Columns, Loader2, Save, Upload, Settings, ChevronRight, X, AlertCircle, ArrowUp, ArrowDown, Minimize2 } from "@lucide/vue";

const { t } = useI18n();
const { toast } = useToast();
const store = useConnectionStore();
const dbType = computed(() => effectiveDatabaseTypeForConnection(store.getConfig(props.prefillConnectionId ?? "")));
const open = defineModel<boolean>("open", { default: false });

const props = defineProps<{
  prefillConnectionId?: string;
  prefillDatabase?: string;
  prefillSchema?: string;
  prefillTable?: string;
  sessionId?: string | null;
}>();

// Left tree state
const schemas = ref<string[]>([]);
const expandedSchemas = reactive<Record<string, boolean>>({});
const schemaTables = reactive<Record<string, TableInfo[]>>({});
const schemaLoading = reactive<Record<string, boolean>>({});
const schemaError = reactive<Record<string, string>>({});
const loading = ref(false);

// Table expansion and columns cache
const expandedTables = reactive<Record<string, boolean>>({});
const tableColumnsExt = reactive<Record<string, ColumnInfo[]>>({});
const tableColumnsLoading = reactive<Record<string, boolean>>({});

// Config cache
const configs = reactive<Record<string, TableGenerateConfig>>({});
const checkedTables = reactive<Record<string, boolean>>({});
const checkedColumns = reactive<Record<string, boolean>>({});

// Selecting a column replaces the table list with its generator settings.
const panelTableKey = ref<string | null>(null);
const panelColumnName = ref<string | null>(null);

// Step state: config -> preview
const currentStep = ref<"config" | "preview" | "result">("config");
type GeneratedTableResult = DataGenerateTarget;
const generatedResults = ref<GeneratedTableResult[]>([]);
const generationError = ref("");

/**
 * Preview only materializes a small sample. Generating the full row set up
 * front froze the UI for hundreds of thousands of rows and exhausted memory
 * at millions of rows.
 */
const PREVIEW_SAMPLE_ROWS = 50;
const MAX_ROW_COUNT = 100_000_000;
const DEFAULT_BATCH_ROWS = 1000;
const LARGE_ROW_COUNT_HINT = 100_000;

function normalizeRowCount(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(MAX_ROW_COUNT, Math.floor(value)));
}

const connectionName = computed(() => (props.prefillConnectionId ? store.getConfig(props.prefillConnectionId)?.name : ""));

function tableKey(schema: string, table: string) {
  return `${schema}.${table}`;
}
function colKey(schema: string, table: string, column: string) {
  return `${schema}.${table}.${column}`;
}

function tableInfo(schema: string, table: string): TableInfo | undefined {
  return schemaTables[schema]?.find((item) => item.name === table);
}

function isTdengineTagColumn(column: ColumnInfo): boolean {
  return (column.extra ?? "").toUpperCase().includes("TAG") || (column.comment ?? "").toUpperCase() === "TAG";
}

// Derived state for template
const activeCol = computed(() => {
  if (!panelTableKey.value || !panelColumnName.value) return null;
  return configs[panelTableKey.value]?.columns.find((c) => c.columnName === panelColumnName.value) ?? null;
});

async function loadSchemas() {
  const cid = props.prefillConnectionId;
  const db = props.prefillDatabase;
  if (!cid || !db) return;
  loading.value = true;
  try {
    await store.ensureConnected(cid);

    let schemaList: string[];
    try {
      schemaList = await api.listSchemas(cid, db);
    } catch {
      schemaList = [];
    }
    if (schemaList.length === 0) {
      schemaList = [props.prefillSchema || db || "main"];
    }
    schemas.value = schemaList;

    const schemaCandidates = props.prefillSchema && schemaList.includes(props.prefillSchema) ? [props.prefillSchema] : [schemaList[0]];

    if (props.prefillTable && schemaCandidates[0]) {
      for (const targetSchema of schemaCandidates) {
        if (!targetSchema) continue;
        expandedSchemas[targetSchema] = true;
        try {
          const tables = await api.listTables(cid, db, targetSchema);
          schemaTables[targetSchema] = tables;
          if (tables.some((table) => table.name === props.prefillTable)) {
            await updateTableSelection(targetSchema, props.prefillTable, true);
            break;
          }
        } catch {
          // try next schema
        }
      }
    }
  } catch {
    // silently fail
  } finally {
    loading.value = false;
  }
}

/**
 * Columns covered by a single-column unique constraint (PRIMARY KEY or UNIQUE
 * index). The generator switches per-column uniqueness on for them so an
 * INSERT batch never repeats a value the server will reject (#5958).
 */
async function singleColumnUniqueConstraints(cid: string, db: string, schema: string, table: string): Promise<Set<string>> {
  try {
    return uniqueConstraintColumns(await tableReads.listIndexes(cid, db, schema, table));
  } catch {
    // Index metadata is a best-effort hint: without it the generator keeps the
    // previous behaviour instead of failing to open the dialog.
    return new Set<string>();
  }
}

async function toggleSchema(schema: string) {
  if (expandedSchemas[schema]) {
    expandedSchemas[schema] = false;
    return;
  }
  expandedSchemas[schema] = true;
  if (!schemaTables[schema] && props.prefillConnectionId && props.prefillDatabase) {
    schemaLoading[schema] = true;
    schemaError[schema] = "";
    try {
      const tables = await api.listTables(props.prefillConnectionId, props.prefillDatabase, schema);
      schemaTables[schema] = tables;
    } catch (e: any) {
      schemaError[schema] = String(e?.message ?? e);
    } finally {
      schemaLoading[schema] = false;
    }
  }
}

function canGenerateColumn(column: ColumnInfo): boolean {
  return dbType.value === "sqlserver" ? isSqlServerInsertableColumn(column) : !isComputedOrGeneratedColumnInfo(column);
}

async function readTableColumns(schema: string, table: string) {
  const key = tableKey(schema, table);
  if (tableColumnsExt[key]) return tableColumnsExt[key];
  const cid = props.prefillConnectionId!;
  const database = props.prefillDatabase!;
  const connection = store.getConfig(cid);
  const jdbc = connection?.db_type === "jdbc" || connection?.driver_profile?.trim().toLowerCase() === SQLSERVER_LEGACY_COMPATIBILITY_DRIVER_KEY;
  const columns = dbType.value === "sqlserver" ? await loadSqlServerGenerateColumns(cid, database, schema, table, jdbc) : await tableReads.getColumns(cid, database, schema, table);
  tableColumnsExt[key] = columns;
  return columns;
}

async function toggleTable(schema: string, table: string) {
  const key = tableKey(schema, table);
  if (expandedTables[key]) {
    expandedTables[key] = false;
    return;
  }
  expandedTables[key] = true;
  if (!tableColumnsExt[key] && props.prefillConnectionId && props.prefillDatabase) {
    tableColumnsLoading[key] = true;
    try {
      await readTableColumns(schema, table);
    } catch (error) {
      generationError.value = generationErrorMessage(error);
    } finally {
      tableColumnsLoading[key] = false;
    }
  }
}

async function loadColumns(schema: string, table: string) {
  const key = tableKey(schema, table);
  if (configs[key]) return configs[key];
  if (!props.prefillConnectionId || !props.prefillDatabase) return null;
  const cols = await readTableColumns(schema, table);
  const uniqueColumns = await singleColumnUniqueConstraints(props.prefillConnectionId, props.prefillDatabase, schema, table);
  const cfg: TableGenerateConfig = {
    tableName: table,
    tableType: tableInfo(schema, table)?.table_type,
    schema,
    database: props.prefillDatabase,
    rowCount: 1000,
    columns: cols.filter(canGenerateColumn).map((c) => {
      const isAI = c.extra === "auto_increment" || (c.column_default?.toLowerCase().includes("nextval") ?? false);
      const gKey = findGeneratorKey(c.name, c.data_type, isAI);
      const attrs = {
        dataType: c.data_type,
        isAutoIncrement: isAI,
        columnDefault: c.column_default,
        numericPrecision: c.numeric_precision,
        numericScale: c.numeric_scale,
        characterMaximumLength: c.character_maximum_length,
        isPrimaryKey: c.is_primary_key,
        uniqueConstraint: c.is_unique === true || uniqueColumns.has(c.name),
        collation: c.collation,
        codePage: "code_page" in c && typeof c.code_page === "number" ? c.code_page : undefined,
      };
      return {
        ...attrs,
        columnName: c.name,
        rowCount: 1000,
        generatorKey: gKey,
        generatorParams: defaultGeneratorParams(c.name, attrs, gKey, dbType.value),
        isTag: isTdengineTagColumn(c),
      };
    }),
  };
  configs[key] = cfg;
  for (const c of cols) {
    const ck = colKey(schema, table, c.name);
    if (checkedColumns[ck] === undefined) checkedColumns[ck] = false;
  }
  return cfg;
}

async function updateTableSelection(schema: string, table: string, checked: boolean) {
  const key = tableKey(schema, table);
  panelColumnName.value = null;
  if (checked) {
    panelTableKey.value = key;
    checkedTables[key] = true;
    try {
      await loadColumns(schema, table);
    } catch (error) {
      delete checkedTables[key];
      generationError.value = generationErrorMessage(error);
      return;
    }
    if (!checkedTables[key]) return;
  } else {
    delete checkedTables[key];
    if (panelTableKey.value === key) panelTableKey.value = null;
  }
  for (const col of configs[key]?.columns ?? []) {
    checkedColumns[colKey(schema, table, col.columnName)] = checked;
  }
}

async function activateTable(schema: string, table: string) {
  const key = tableKey(schema, table);
  if (!checkedTables[key]) return updateTableSelection(schema, table, true);
  panelTableKey.value = key;
  panelColumnName.value = null;
}

async function toggleColumn(schema: string, table: string, column: ColumnInfo) {
  if (!canGenerateColumn(column)) return;
  const ck = colKey(schema, table, column.name);
  const key = tableKey(schema, table);
  checkedColumns[ck] = !checkedColumns[ck];
  if (checkedColumns[ck]) {
    checkedTables[key] = true;
    if (!configs[key]) {
      try {
        await loadColumns(schema, table);
      } catch (error) {
        delete checkedTables[key];
        checkedColumns[ck] = false;
        generationError.value = generationErrorMessage(error);
      }
    }
  } else {
    const hasAny = configs[key]?.columns.some((c) => checkedColumns[colKey(schema, table, c.columnName)]);
    if (!hasAny) delete checkedTables[key];
  }
}

async function showColumn(schema: string, table: string, column: string) {
  const key = tableKey(schema, table);
  if (!configs[key]) {
    try {
      await loadColumns(schema, table);
    } catch {
      return;
    }
  }
  panelTableKey.value = key;
  panelColumnName.value = column;
}

const previewTableIndex = ref(0);
const previewColWidths = reactive<Record<number, number>>({});
const activePreviewResize = ref<{ column: number; x: number; width: number } | null>(null);
const regenerating = ref(false);

function onPreviewColResizeStart(column: number, event: PointerEvent) {
  if (event.button !== 0) return;
  event.preventDefault();
  const handle = event.currentTarget as HTMLElement;
  activePreviewResize.value = { column, x: event.clientX, width: handle.parentElement!.getBoundingClientRect().width };
  handle.setPointerCapture(event.pointerId);
}

function onPreviewColResizeMove(event: PointerEvent) {
  const resize = activePreviewResize.value;
  if (resize) previewColWidths[resize.column] = Math.max(DATA_GRID_COL_MIN_WIDTH, resize.width + event.clientX - resize.x);
}

function autoFitPreviewColumn(column: number, event: MouseEvent) {
  const table = (event.currentTarget as HTMLElement).closest("table");
  if (!table) return;
  const range = document.createRange();
  let width = DATA_GRID_COL_MIN_WIDTH;
  for (const row of table.rows) {
    const cell = row.cells[column + 1];
    if (!cell) continue;
    range.selectNodeContents(cell.firstElementChild ?? cell);
    const style = getComputedStyle(cell);
    const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    const border = parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
    width = Math.max(width, Math.ceil(range.getBoundingClientRect().width + padding + border + 1));
  }
  previewColWidths[column] = Math.min(width, DATA_GRID_COL_AUTO_FIT_MAX_WIDTH);
}
const currentPreview = computed<GeneratedTableResult>(
  () =>
    generatedResults.value[previewTableIndex.value] ?? {
      tableName: "",
      schema: "",
      database: "",
      columns: [],
      rows: [],
      sql: "",
      statements: [],
      targetRowCount: 0,
      isSample: false,
      resolvedColumns: [],
    },
);
const currentPreviewConfig = computed(() => Object.values(configs).find((config) => config.schema === currentPreview.value.schema && config.tableName === currentPreview.value.tableName));
const previewWidths = computed(() => currentPreview.value.columns.map((_, index) => previewColWidths[index] ?? 120));
const previewTableWidth = computed(() => previewWidths.value.reduce((total, width) => total + width, 40));

function changePreviewRowCount(event: Event) {
  const input = event.currentTarget as HTMLInputElement;
  const config = currentPreviewConfig.value;
  if (!config || regenerating.value || executing.value) return;
  const rowCount = normalizeRowCount(input.valueAsNumber);
  input.value = String(rowCount);
  config.rowCount = rowCount;
  if (currentPreview.value.targetRowCount !== rowCount || generationError.value) void regenerate();
}

function canEditPreviewCell(cell: unknown, index: number) {
  const column = currentPreview.value.resolvedColumns[index];
  return typeof cell === "string" && !/[\r\n]/.test(cell) && dbType.value !== "tdengine" && column?.uniqueConstraint === false && !isUniqueGeneratedColumn(column);
}

function updatePreviewCell(row: number, index: number, input: HTMLInputElement) {
  const value = input.value;
  const target = currentPreview.value;
  if (executing.value || regenerating.value || !canEditPreviewCell(target.rows[row]?.[index], index) || value === target.rows[row][index]) return;
  const column = target.resolvedColumns[index];
  if (!fitsGeneratedPreviewString(column, dbType.value, value)) {
    input.value = String(target.rows[row][index]);
    toast(t("dataGenerate.previewTooLong", { column: column.columnName, type: column.dataType }), 5000);
    return;
  }
  const rows = target.rows.slice();
  rows[row] = rows[row].slice();
  rows[row][index] = value;
  const config = { ...target, columns: target.resolvedColumns, rowCount: target.targetRowCount };
  const preview = formatGeneratedPreview(config, dbType.value, rows);
  generatedResults.value[previewTableIndex.value] = { ...target, ...preview };
}

function displayPreviewCell(cell: unknown): string {
  return displayGeneratedValue(cell);
}

async function fetchMaxValues(cfg: TableGenerateConfig): Promise<Record<string, number | string>> {
  const starts: Record<string, number | string> = {};
  const aiCols = cfg.columns.filter((c) => {
    const ck = colKey(cfg.schema, cfg.tableName, c.columnName);
    return c.isAutoIncrement && checkedColumns[ck] !== false;
  });
  if (aiCols.length === 0) return starts;
  const cid = props.prefillConnectionId!;
  const db = props.prefillDatabase!;
  for (const col of aiCols) {
    try {
      const schemaPart = cfg.schema ? `${quoteTableIdentifier(dbType.value, cfg.schema)}.` : "";
      const sql = `SELECT COALESCE(MAX(${quoteTableIdentifier(dbType.value, col.columnName)}), 0) FROM ${schemaPart}${quoteTableIdentifier(dbType.value, cfg.tableName)}`;
      const result = await api.executeQuery(cid, db, sql, cfg.schema, undefined, { maxRows: 1 });
      starts[col.columnName] = result.rows.length > 0 ? nextIntegerSequenceStart(result.rows[0][0]) : 1;
    } catch {
      starts[col.columnName] = 1;
    }
  }
  return starts;
}

async function constrainPartitionColumns(cfg: TableGenerateConfig, columns: ColumnGenerateConfig[]): Promise<ColumnGenerateConfig[]> {
  if (dbType.value !== "mysql") return columns;
  // Native MySQL listPartitions currently returns no metadata. Use the catalog
  // directly, and propagate read failures rather than inserting unconstrained rows.
  const result = await api.executeQuery(props.prefillConnectionId!, props.prefillDatabase!, mysqlGeneratePartitionQuery(cfg.schema || cfg.database, cfg.tableName), cfg.schema, undefined, { maxRows: 8192 });
  if (result.execution_error || result.error) throw new BackendErrorException(result.error || "Partition metadata query failed.");
  if (result.truncated || result.has_more) throw new MysqlGeneratePartitionError(cfg.tableName, "incomplete partition metadata");
  const partitions: MysqlGeneratePartition[] = result.rows.map((row) => ({ method: String(row[0] ?? ""), expression: String(row[1] ?? ""), description: String(row[2] ?? "") }));
  return constrainMysqlGenerateColumns({ ...cfg, columns, rowCount: normalizeRowCount(cfg.rowCount) }, partitions);
}

function buildSampleResult(cfg: TableGenerateConfig, columns: ColumnGenerateConfig[], targetRowCount: number): GeneratedTableResult {
  const sampleCount = Math.min(targetRowCount, PREVIEW_SAMPLE_ROWS);
  const result = generateTableData({ ...cfg, columns, rowCount: sampleCount }, dbType.value);
  return {
    tableName: cfg.tableName,
    schema: cfg.schema,
    database: cfg.database,
    tableType: cfg.tableType,
    targetRowCount,
    isSample: targetRowCount > sampleCount,
    resolvedColumns: columns,
    ...result,
  };
}

async function doGenerate() {
  if (!hasSelectedTables.value) return;
  generationError.value = "";
  const results: GeneratedTableResult[] = [];
  try {
    for (const cfg of selectedTables.value) {
      let columns = cfg.columns.filter((col) => checkedColumns[colKey(cfg.schema, cfg.tableName, col.columnName)] !== false);
      if (columns.length === 0) continue;
      const aiStarts = await fetchMaxValues(cfg);
      if (Object.keys(aiStarts).length > 0) {
        columns = columns.map((col) => {
          const start = aiStarts[col.columnName];
          if (start !== undefined) {
            return { ...col, generatorKey: "sequence", generatorParams: { startValue: start, increment: 1 } };
          }
          return col;
        });
      }
      columns = await constrainPartitionColumns(cfg, columns);
      results.push(buildSampleResult(cfg, columns, normalizeRowCount(cfg.rowCount)));
    }
  } catch (error) {
    generationError.value = generationErrorMessage(error);
    return;
  }
  generatedResults.value = results;
  previewTableIndex.value = 0;
  currentStep.value = "preview";
}

async function regenerate() {
  const index = previewTableIndex.value;
  const preview = generatedResults.value[index];
  const configured = currentPreviewConfig.value;
  if (!preview || !configured || regenerating.value || executing.value) return;
  const cfg = { ...configured, rowCount: normalizeRowCount(configured.rowCount) };
  const current = () => generatedResults.value[index] === preview && open.value;
  regenerating.value = true;
  generationError.value = "";
  try {
    let columns = cfg.columns.filter((col) => checkedColumns[colKey(cfg.schema, cfg.tableName, col.columnName)] !== false);
    const aiStarts = await fetchMaxValues(cfg);
    if (Object.keys(aiStarts).length > 0) {
      columns = columns.map((col) => {
        const start = aiStarts[col.columnName];
        if (start !== undefined) return { ...col, generatorKey: "sequence", generatorParams: { startValue: start, increment: 1 } };
        return col;
      });
    }
    columns = await constrainPartitionColumns(cfg, columns);
    if (current()) generatedResults.value[index] = buildSampleResult(cfg, columns, cfg.rowCount);
  } catch (error) {
    if (current()) generationError.value = generationErrorMessage(error);
  } finally {
    regenerating.value = false;
  }
}

function generationErrorMessage(error: unknown): string {
  if (error instanceof MysqlGeneratePartitionError) {
    return t("dataGenerate.partitionValuesUnsupported", { table: error.table, expression: error.expression });
  }
  if (error instanceof UniqueValueGenerationError) {
    return t("dataGenerate.uniqueExhausted", { table: error.tableName, column: error.columnName, attempts: error.attempts });
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Copies the script behind the preview. The preview only materializes a
 * `PREVIEW_SAMPLE_ROWS` sample, so this is the sample script rather than the
 * full batch — the label says so, and the insert step generates the remaining
 * rows incrementally instead of holding them in memory.
 */
function copySampleSql() {
  const allSql = allSqlStatements().join("\n\n");
  void navigator.clipboard.writeText(allSql);
}

const activeSessionId = ref<string | null>(props.sessionId ?? null);
const activeSession = computed(() => getDataGenerateSession(activeSessionId.value));
const executing = computed(() => activeSession.value?.status === "running" || activeSession.value?.status === "cancelling");
const executeResults = computed(() => activeSession.value?.results ?? []);

const generateOptions = reactive({
  continueOnError: false,
  truncate: false,
  useTransaction: true,
  extendedInsert: true,
  /** 0 means "no timeout" — the backend maps 0 to an unbounded wait. */
  timeoutSecs: 0,
  batchRows: DEFAULT_BATCH_ROWS,
});
const supportsExtendedInsert = computed(() => supportsGeneratedMultiRowValues(dbType.value));
watch(
  supportsExtendedInsert,
  (supported) => {
    if (!supported) generateOptions.extendedInsert = false;
  },
  { immediate: true },
);

const optionsDialogOpen = ref(false);

const insertProgress = computed(() => activeSession.value?.progress ?? null);

const insertPercent = computed(() => {
  const p = insertProgress.value;
  if (!p || p.totalRows <= 0) return 0;
  return Math.min(100, Math.round((p.insertedRows / p.totalRows) * 100));
});

function cancelInsert() {
  if (!executing.value || !activeSessionId.value) return;
  void cancelDataGenerateSession(activeSessionId.value);
}

function normalizeTimeoutSecs(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.min(86_400, Math.floor(value));
}

function sqlStatementsForTable(r: GeneratedTableResult): string[] {
  const stmts: string[] = [];
  const targetTable = qualifiedTableName({ databaseType: dbType.value, schema: r.schema, tableName: r.tableName, database: props.prefillDatabase });
  if (generateOptions.truncate) {
    stmts.push(truncateTableStatement(dbType.value, targetTable));
  }
  if (generateOptions.extendedInsert || !supportsGeneratedMultiRowValues(dbType.value)) {
    stmts.push(...r.statements);
  } else {
    const colList = r.columns.map((c) => quoteTableIdentifier(dbType.value, c)).join(", ");
    // Match by column name: rows may carry a leading tbname (TDengine stable),
    // so positional indexes into resolvedColumns would drift.
    const dataTypeByName = new Map(r.resolvedColumns.map((c) => [c.columnName.toLowerCase(), c.dataType]));
    for (const row of r.rows) {
      const vals = row.map((value, index) => formatGeneratedValue(value, dbType.value, dataTypeByName.get(r.columns[index]?.toLowerCase() ?? ""))).join(", ");
      stmts.push(`INSERT INTO ${targetTable} (${colList}) VALUES (${vals});`);
    }
  }
  return stmts;
}

function allSqlStatements(): string[] {
  return generatedResults.value.flatMap((r) => sqlStatementsForTable(r));
}

async function startInsert() {
  if (executing.value || regenerating.value || generationError.value) return;
  const cid = props.prefillConnectionId;
  const db = props.prefillDatabase;
  if (!cid || !db) return;
  const targets = generatedResults.value.filter((r) => r.targetRowCount > 0 && r.resolvedColumns.length > 0);
  if (targets.length === 0) return;
  const guardSql = allSqlStatements().join("\n") || `INSERT INTO ${targets[0].tableName}`;
  try {
    await executeWithProductionSqlGuard({
      connection: store.getConfig(cid),
      database: db,
      sql: guardSql,
      source: t("production.sourceDataGenerate"),
      execute: async () => {
        const session = startDataGenerateSession(
          {
            connectionId: cid,
            database: db,
            prefillSchema: props.prefillSchema,
            databaseType: dbType.value,
            label: targets.length === 1 ? `${db}.${targets[0].tableName}` : `${db} (${targets.length})`,
            targets,
            options: {
              continueOnError: generateOptions.continueOnError,
              truncate: generateOptions.truncate,
              useTransaction: generateOptions.useTransaction,
              extendedInsert: generateOptions.extendedInsert,
              timeoutSecs: normalizeTimeoutSecs(generateOptions.timeoutSecs),
              batchRows: Math.max(1, Math.floor(generateOptions.batchRows) || DEFAULT_BATCH_ROWS),
            },
          },
          {
            invalidateMetadataCache: (connectionId, database, schema, table) => store.invalidateMetadataCache(connectionId, database, schema, table),
            formatGenerationError: generationErrorMessage,
          },
        );
        activeSessionId.value = session.id;
        applyDataGenerateSession(session);
        return true;
      },
    });
  } catch (error) {
    generationError.value = generationErrorMessage(error);
  }
}

function applyDataGenerateSession(session = activeSession.value) {
  if (!session) return;
  generatedResults.value = session.config.targets;
  generationError.value = session.error ?? "";
  previewTableIndex.value = Math.min(previewTableIndex.value, Math.max(0, generatedResults.value.length - 1));
  currentStep.value = session.status === "running" || session.status === "cancelling" ? "preview" : "result";
}

const orderDialogOpen = ref(false);
const tableOrder = ref<string[]>([]);

// Preserve the configured order, then append tables checked after the order dialog was closed.
const selectedKeys = computed(() => [...new Set([...tableOrder.value, ...Object.keys(checkedTables)])].filter((key) => checkedTables[key]));
const selectedTables = computed(() => selectedKeys.value.map((key) => configs[key]).filter(Boolean));
const hasSelectedTables = computed(() => {
  if (!selectedTables.value.length || selectedTables.value.length !== selectedKeys.value.length) return false;
  return selectedTables.value.every((cfg) => cfg.columns.some((col) => checkedColumns[colKey(cfg.schema, cfg.tableName, col.columnName)] !== false));
});

function openOrderDialog() {
  tableOrder.value = [...selectedKeys.value];
  orderDialogOpen.value = true;
}

function moveOrderItem(index: number, dir: -1 | 1) {
  const target = index + dir;
  if (target < 0 || target >= tableOrder.value.length) return;
  const arr = tableOrder.value;
  [arr[index], arr[target]] = [arr[target], arr[index]];
}

function isPartialTable(schema: string, table: string): boolean {
  const key = tableKey(schema, table);
  const cols = configs[key]?.columns;
  if (!cols || cols.length === 0) return false;
  let n = 0;
  for (const c of cols) {
    if (checkedColumns[colKey(schema, table, c.columnName)]) n++;
  }
  return n > 0 && n < cols.length;
}

const tableCheckboxRefs = reactive<Record<string, HTMLInputElement | null>>({});
function setTableRef(el: Element | ComponentPublicInstance | null, key: string) {
  const input = el instanceof Element ? (el as HTMLInputElement) : null;
  tableCheckboxRefs[key] = input;
  if (input) {
    const parts = key.split(".");
    if (parts.length >= 2) {
      const schema = parts.slice(0, -1).join(".");
      const table = parts[parts.length - 1];
      input.indeterminate = isPartialTable(schema, table);
    }
  }
}
watch(
  () => [checkedColumns, tableColumnsExt, configs] as const,
  () => {
    for (const key of Object.keys(tableCheckboxRefs)) {
      const el = tableCheckboxRefs[key];
      if (!el) continue;
      const parts = key.split(".");
      if (parts.length < 2) continue;
      const schema = parts.slice(0, -1).join(".");
      const table = parts[parts.length - 1];
      el.indeterminate = isPartialTable(schema, table);
    }
  },
  { deep: true, flush: "post" },
);

watch(
  [() => open.value, () => props.sessionId],
  ([isOpen, sessionId]) => {
    if (!isOpen) return;
    const session = getDataGenerateSession(sessionId);
    if (session) {
      activeSessionId.value = session.id;
      applyDataGenerateSession(session);
      return;
    }
    activeSessionId.value = null;
    void loadSchemas();
  },
  { immediate: true },
);

watch(
  () => {
    const session = getDataGenerateSession(activeSessionId.value);
    return session ? `${session.id}:${session.version}` : "";
  },
  () => applyDataGenerateSession(),
);

interface GenerateProfileJson {
  version: 1;
  connectionId?: string;
  database?: string;
  savedAt: string;
  configs: Record<string, TableGenerateConfig>;
  checkedTables: Record<string, boolean>;
  checkedColumns: Record<string, boolean>;
  expandedTables: Record<string, boolean>;
  expandedSchemas: Record<string, boolean>;
  tableOrder: string[];
}

const fileInputRef = ref<HTMLInputElement | null>(null);

function buildProfilePayload(): GenerateProfileJson {
  return {
    version: 1,
    connectionId: props.prefillConnectionId,
    database: props.prefillDatabase,
    savedAt: new Date().toISOString(),
    configs: JSON.parse(JSON.stringify(configs)),
    checkedTables: { ...checkedTables },
    checkedColumns: { ...checkedColumns },
    expandedTables: { ...expandedTables },
    expandedSchemas: { ...expandedSchemas },
    tableOrder: [...tableOrder.value],
  };
}

function defaultProfileFilename(): string {
  const payload = buildProfilePayload();
  const tableNames = Object.keys(payload.configs);
  const firstTableName = tableNames[0]?.split(".").pop() || "profile";
  const timestamp = dayjs().format("YYYY-MM-DDTHH-mm-ss");
  return tableNames.length === 1 ? `${firstTableName}-${timestamp}.json` : `data-generate-${timestamp}.json`;
}

function downloadJsonFallback(data: GenerateProfileJson, filename: string) {
  const json = JSON.stringify(data, null, 2);
  const blob = new Blob([json], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

async function saveProfile() {
  const payload = buildProfilePayload();
  const json = JSON.stringify(payload, null, 2);
  const defaultPath = defaultProfileFilename();

  if (isTauriRuntime()) {
    try {
      const { save } = await import("@tauri-apps/plugin-dialog");
      const { writeTextFile } = await import("@tauri-apps/plugin-fs");
      const path = await save({
        defaultPath,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (path) {
        await writeTextFile(path, json);
      }
    } catch (e: any) {
      console.warn("profile save error (tauri):", e?.message ?? e);
    }
  } else {
    downloadJsonFallback(payload, defaultPath);
  }
}

async function applyProfileData(data: Partial<GenerateProfileJson> & { configs?: Record<string, TableGenerateConfig> }) {
  if (!data.configs || typeof data.configs !== "object") {
    throw new Error("Invalid profile file: missing configs");
  }
  // 旧配置可能保存了标识列，按当前目标表的元数据重新检查后再替换配置
  if (dbType.value === "sqlserver") {
    for (const cfg of Object.values(data.configs)) {
      if (!cfg?.tableName) continue;
      const columns = await readTableColumns(cfg.schema, cfg.tableName);
      const writable = new Set(columns.filter(canGenerateColumn).map((col) => col.name));
      cfg.columns = cfg.columns.filter((col) => writable.has(col.columnName));
      for (const column of columns) {
        if (!writable.has(column.name) && data.checkedColumns) delete data.checkedColumns[colKey(cfg.schema, cfg.tableName, column.name)];
      }
    }
  }
  generationError.value = "";
  Object.keys(configs).forEach((k) => delete configs[k]);
  Object.keys(checkedTables).forEach((k) => delete checkedTables[k]);
  Object.keys(checkedColumns).forEach((k) => delete checkedColumns[k]);
  Object.keys(expandedTables).forEach((k) => delete expandedTables[k]);

  for (const [key, cfg] of Object.entries(data.configs)) {
    if (cfg && cfg.tableName) configs[key] = cfg;
  }
  if (data.checkedTables && typeof data.checkedTables === "object") {
    for (const [k, v] of Object.entries(data.checkedTables)) {
      checkedTables[k] = !!v;
    }
  }
  if (data.checkedColumns && typeof data.checkedColumns === "object") {
    for (const [k, v] of Object.entries(data.checkedColumns)) {
      checkedColumns[k] = !!v;
    }
  }
  if (data.expandedTables && typeof data.expandedTables === "object") {
    for (const [k, v] of Object.entries(data.expandedTables)) {
      expandedTables[k] = !!v;
    }
  }
  if (data.expandedSchemas && typeof data.expandedSchemas === "object") {
    for (const [k, v] of Object.entries(data.expandedSchemas)) {
      expandedSchemas[k] = !!v;
    }
  }
  if (Array.isArray(data.tableOrder)) {
    tableOrder.value = [...data.tableOrder];
  }
  panelColumnName.value = null;
  panelTableKey.value = null;
}

async function triggerLoadProfile() {
  if (isTauriRuntime()) {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const { readTextFile } = await import("@tauri-apps/plugin-fs");
      const path = await open({
        multiple: false,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!path) return;
      const text = await readTextFile(path as string);
      const data = JSON.parse(text);
      await applyProfileData(data);
    } catch (error) {
      generationError.value = generationErrorMessage(error);
    }
  } else {
    fileInputRef.value?.click();
  }
}

async function onFileSelected(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    await applyProfileData(data);
  } catch (error) {
    generationError.value = generationErrorMessage(error);
  } finally {
    input.value = "";
  }
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogScrollContent class="flex min-h-0 min-w-0 max-w-[1100px] flex-col overflow-hidden pt-12">
      <DialogHeader>
        <DialogTitle class="flex items-center gap-2 text-base">
          <Database class="h-4 w-4" />
          {{ t("dataGenerate.title") }}
        </DialogTitle>
      </DialogHeader>

      <div class="rounded-md border bg-muted/20 px-3 py-2 text-sm">
        <span class="text-muted-foreground">{{ t("dataGenerate.target") }}:</span>
        <span class="ml-1 font-medium">{{ connectionName || props.prefillDatabase }}</span>
      </div>

      <div v-if="generationError" class="max-h-24 overflow-y-auto rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive" role="alert">{{ generationError }}</div>

      <template v-if="currentStep === 'config'">
        <div class="flex min-h-0 flex-col gap-4 md:flex-row">
          <!-- left: schema tree -->
          <div class="flex min-h-0 flex-col rounded-md border md:w-64 md:shrink-0">
            <div class="border-b px-3 py-2 text-xs font-medium text-muted-foreground">
              {{ t("dataGenerate.databaseObjects") }}
            </div>
            <div class="h-44 overflow-y-auto overscroll-none p-1 md:h-[380px]">
              <div v-if="loading" class="flex items-center justify-center py-8">
                <Loader2 class="h-4 w-4 animate-spin text-muted-foreground" />
              </div>
              <div v-else-if="schemas.length === 0" class="py-8 text-center text-xs text-muted-foreground">(empty)</div>

              <div v-for="sc in schemas" :key="sc">
                <div class="group flex items-center gap-1.5 py-1 px-2 cursor-pointer hover:bg-accent" @click="toggleSchema(sc)">
                  <button type="button" class="-m-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground">
                    <Loader2 v-if="schemaLoading[sc]" class="h-3.5 w-3.5 animate-spin" />
                    <ChevronRight v-else class="h-3.5 w-3.5 transition-transform" :class="{ 'rotate-90': expandedSchemas[sc] }" />
                  </button>
                  <span class="text-sm truncate">{{ sc }}</span>
                  <AlertCircle v-if="schemaError[sc]" class="ml-auto h-3.5 w-3.5 text-destructive shrink-0" />
                </div>

                <div v-if="expandedSchemas[sc] && schemaTables[sc]" class="ml-[18px]">
                  <div v-for="tbl in schemaTables[sc]" :key="tbl.name">
                    <!-- table row -->
                    <div class="group flex items-center gap-1.5 py-1 px-2 cursor-pointer hover:bg-accent" @click="activateTable(sc, tbl.name)">
                      <button type="button" class="-m-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground" @click.stop="toggleTable(sc, tbl.name)">
                        <Loader2 v-if="tableColumnsLoading[tableKey(sc, tbl.name)]" class="h-3.5 w-3.5 animate-spin" />
                        <ChevronRight v-else class="h-3.5 w-3.5 transition-transform" :class="{ 'rotate-90': expandedTables[tableKey(sc, tbl.name)] }" />
                      </button>
                      <input type="checkbox" class="h-3.5 w-3.5 accent-primary shrink-0" :checked="!!checkedTables[tableKey(sc, tbl.name)]" :ref="(el) => setTableRef(el, tableKey(sc, tbl.name))" @click.stop @change="updateTableSelection(sc, tbl.name, ($event.target as HTMLInputElement).checked)" />
                      <Table class="h-3.5 w-3.5 shrink-0 text-green-500" />
                      <span class="text-sm truncate" :class="{ 'text-foreground font-medium': panelTableKey === tableKey(sc, tbl.name), 'text-muted-foreground': panelTableKey !== tableKey(sc, tbl.name) }">
                        {{ tbl.name }}
                      </span>
                    </div>
                    <!-- column children -->
                    <div v-if="expandedTables[tableKey(sc, tbl.name)] && tableColumnsExt[tableKey(sc, tbl.name)]" class="ml-[36px]">
                      <div
                        v-for="col in tableColumnsExt[tableKey(sc, tbl.name)]"
                        :key="col.name"
                        class="group flex items-center gap-1.5 py-0.5 px-2"
                        :class="[canGenerateColumn(col) ? 'cursor-pointer hover:bg-accent' : 'cursor-not-allowed opacity-50', { 'bg-accent': panelColumnName === col.name && panelTableKey === tableKey(sc, tbl.name) }]"
                        @click="canGenerateColumn(col) && showColumn(sc, tbl.name, col.name)"
                      >
                        <input type="checkbox" class="h-3 w-3 accent-primary shrink-0" :disabled="!canGenerateColumn(col)" :checked="!!checkedColumns[colKey(sc, tbl.name, col.name)]" @click.stop @change="toggleColumn(sc, tbl.name, col)" />
                        <Columns class="h-3 w-3 shrink-0 text-muted-foreground" />
                        <span class="text-xs truncate font-mono">{{ col.name }}</span>
                      </div>
                    </div>
                  </div>
                </div>

                <div v-else-if="expandedSchemas[sc] && schemaLoading[sc]" class="ml-[18px] px-2 py-1 text-xs text-muted-foreground">Loading...</div>
                <div v-else-if="expandedSchemas[sc] && schemaError[sc]" class="ml-[18px] px-2 py-1 text-xs text-destructive">
                  {{ schemaError[sc] }}
                </div>
              </div>
            </div>
          </div>

          <!-- right: column editor or selected tables in generation order -->
          <div class="flex min-h-0 min-w-0 flex-col rounded-md border md:flex-1">
            <div class="h-44 overflow-y-auto overscroll-none p-1 md:h-[380px]">
              <template v-if="activeCol">
                <div class="p-3 space-y-3">
                  <div class="flex items-center gap-2 text-sm font-medium">
                    <Columns class="h-4 w-4 text-muted-foreground" />
                    <span>{{ activeCol.columnName }}</span>
                    <span class="text-xs text-muted-foreground font-mono">{{ activeCol.dataType }}</span>
                  </div>
                  <GeneratorParamsPanel :config="activeCol" :connection-id="props.prefillConnectionId" :database="props.prefillDatabase" />
                  <div class="rounded border border-dashed border-amber-300 bg-amber-50 dark:bg-amber-950/20 px-2 py-1 text-[10px] font-mono text-amber-700 dark:text-amber-400 leading-relaxed break-all">
                    <div>generatorKey: {{ activeCol.generatorKey ?? "(none)" }}</div>
                    <div>generatorParams: {{ JSON.stringify(activeCol.generatorParams) }}</div>
                  </div>
                </div>
              </template>
              <template v-else-if="selectedTables.length">
                <div v-for="cfg in selectedTables" :key="tableKey(cfg.schema, cfg.tableName)" class="border-b px-3 py-2 last:border-0">
                  <label class="flex items-center gap-2">
                    <Table class="h-4 w-4 shrink-0 text-green-500" />
                    <span class="min-w-0 flex-1 truncate text-sm font-medium" :title="tableKey(cfg.schema, cfg.tableName)">
                      <span v-if="cfg.schema" class="text-muted-foreground">{{ cfg.schema }}.</span>{{ cfg.tableName }}
                    </span>
                    <span class="shrink-0 text-xs text-muted-foreground max-sm:sr-only">{{ t("dataGenerate.rowCount") }}</span>
                    <Input v-model.number="cfg.rowCount" type="number" min="0" :max="MAX_ROW_COUNT" class="h-7 w-20 shrink-0 text-xs sm:w-28" @blur="cfg.rowCount = normalizeRowCount(cfg.rowCount)" />
                  </label>
                  <p v-if="cfg.rowCount > LARGE_ROW_COUNT_HINT" class="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                    {{ t("dataGenerate.largeRowCountHint", { count: cfg.rowCount.toLocaleString() }) }}
                  </p>
                </div>
              </template>
              <div v-else class="flex h-full items-center justify-center text-xs text-muted-foreground">
                {{ t("dataGenerate.selectTable") }}
              </div>
            </div>
          </div>
        </div>
      </template>

      <template v-else-if="currentStep === 'preview'">
        <!-- status bar -->
        <div class="flex items-center justify-between -mx-4 -mt-4 mb-0 px-4 py-2 border-b bg-muted/10">
          <div class="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Database class="h-3.5 w-3.5" />
            <span class="font-medium text-foreground">{{ connectionName || props.prefillDatabase }}</span>
            <span class="text-muted-foreground">/</span>
            <span>{{ currentPreview.schema || props.prefillSchema || "main" }}</span>
          </div>
          <span class="text-sm font-medium absolute left-1/2 -translate-x-1/2">{{ t("dataGenerate.title") }}</span>
          <div />
        </div>

        <div class="flex min-h-0 w-full flex-col overflow-hidden rounded-md border">
          <div v-if="generatedResults.length === 0" class="flex h-[420px] items-center justify-center text-xs text-muted-foreground">{{ t("dataGenerate.noData") }}</div>
          <template v-else>
            <div class="flex items-center justify-between px-3 py-2 border-b bg-muted/10">
              <div class="flex items-center gap-2">
                <span class="text-xs text-muted-foreground">{{ t("dataGenerate.target") }}:</span>
                <Select v-if="generatedResults.length > 1" v-model="previewTableIndex">
                  <SelectTrigger size="sm" class="text-xs" :aria-label="t('dataGenerate.target')"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem v-for="(r, i) in generatedResults" :key="i" :value="i">{{ r.tableName }}</SelectItem>
                  </SelectContent>
                </Select>
                <span v-else class="text-sm font-medium">{{ generatedResults[0].tableName }}</span>
                <label v-if="currentPreviewConfig" class="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <span>{{ t("dataGenerate.rowCount") }}</span>
                  <Input
                    :model-value="currentPreviewConfig.rowCount"
                    type="number"
                    min="0"
                    :max="MAX_ROW_COUNT"
                    class="h-7 w-24 text-xs text-foreground"
                    :disabled="executing || regenerating"
                    data-generate-preview-row-count
                    @change="changePreviewRowCount"
                    @keydown.enter.prevent="($event.target as HTMLInputElement).blur()"
                  />
                </label>
                <span v-else class="text-xs text-muted-foreground">{{ t("dataGenerate.previewRowCount", { count: currentPreview.targetRowCount }) }}</span>
              </div>
              <Button variant="outline" size="sm" class="h-7 text-xs" :disabled="executing || regenerating || !currentPreviewConfig" @click="regenerate">{{ t("dataGenerate.regenerate") }}</Button>
            </div>
            <div v-if="executing && insertProgress" class="space-y-1.5 border-b bg-muted/10 px-3 py-2">
              <div class="flex items-center justify-between gap-2 text-xs">
                <span class="truncate text-muted-foreground">
                  {{ t("dataGenerate.insertingTable", { table: insertProgress.tableName, index: insertProgress.tableIndex, count: insertProgress.tableCount }) }}
                </span>
                <span class="shrink-0 font-medium tabular-nums">{{ insertProgress.insertedRows.toLocaleString() }} / {{ insertProgress.totalRows.toLocaleString() }}</span>
              </div>
              <div class="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div class="h-full bg-primary transition-[width] duration-150" :style="{ width: insertPercent + '%' }" />
              </div>
              <div class="flex items-center justify-between text-[11px] text-muted-foreground">
                <span>{{ insertPercent }}%</span>
                <span>{{ t("dataGenerate.elapsed", { seconds: Math.round(insertProgress.elapsedMs / 1000) }) }}</span>
              </div>
            </div>
            <div class="flex h-[380px] min-h-0 flex-col">
              <div class="flex-1 overflow-auto overscroll-none bg-background">
                <table class="table-fixed border-collapse text-xs" :style="{ width: previewTableWidth + 'px' }">
                  <colgroup>
                    <col class="w-10" />
                    <col v-for="(width, index) in previewWidths" :key="index" :style="{ width: width + 'px' }" />
                  </colgroup>
                  <thead>
                    <tr class="sticky top-0 z-10 bg-[rgb(239_239_239)] dark:bg-muted/60 border-y border-border">
                      <th class="px-2 py-1.5 border-r border-border text-center text-muted-foreground select-none w-10 shrink-0">#</th>
                      <th v-for="(col, ci) in currentPreview.columns" :key="col" class="relative border-r border-border px-2 py-1.5 text-left font-medium select-none">
                        <span class="block truncate">{{ col }}</span>
                        <div
                          data-generate-preview-resize
                          class="absolute inset-y-0 right-0 w-1.5 touch-none cursor-col-resize hover:bg-primary/30"
                          :class="{ 'bg-primary/60': activePreviewResize?.column === ci }"
                          @pointerdown.stop="onPreviewColResizeStart(ci, $event)"
                          @pointermove="onPreviewColResizeMove"
                          @lostpointercapture="activePreviewResize = null"
                          @dblclick.stop="autoFitPreviewColumn(ci, $event)"
                        />
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="(row, ri) in currentPreview.rows.slice(0, 50)" :key="ri" class="border-b border-border" :class="{ 'bg-muted/30': ri % 2 === 1 }">
                      <td class="data-grid-row-number px-2 py-1 border-r border-border text-center text-muted-foreground select-none text-xs">{{ ri + 1 }}</td>
                      <td v-for="(cell, ci) in row" :key="ci" class="px-3 py-1 border-r border-border whitespace-nowrap overflow-hidden text-ellipsis select-none font-mono" :class="{ 'text-muted-foreground italic': cell === null || cell === undefined }">
                        <input
                          v-if="canEditPreviewCell(cell, ci)"
                          :value="cell"
                          :aria-label="currentPreview.columns[ci] + ' ' + (ri + 1)"
                          :disabled="executing || regenerating"
                          class="w-full min-w-0 truncate bg-transparent focus:outline-primary"
                          @change="updatePreviewCell(ri, ci, $event.target as HTMLInputElement)"
                          @keydown.enter.prevent="($event.target as HTMLInputElement).blur()"
                          @keydown.esc.stop="($event.target as HTMLInputElement).value = String(cell)"
                        />
                        <span v-else class="block truncate">{{ displayPreviewCell(cell) }}</span>
                      </td>
                    </tr>
                  </tbody>
                </table>
                <div v-if="currentPreview.isSample" class="sticky left-0 text-xs text-muted-foreground px-3 py-1.5 border-t border-border bg-background">
                  {{ t("dataGenerate.samplePreviewNotice", { shown: currentPreview.rows.length, count: currentPreview.targetRowCount }) }}
                </div>
              </div>
            </div>
          </template>
        </div>
      </template>

      <template v-else-if="currentStep === 'result'">
        <div class="flex min-h-0 flex-col rounded-md border">
          <div class="border-b bg-muted/10 px-4 py-2 text-sm font-medium">{{ t("dataGenerate.resultTitle") }}</div>
          <div class="divide-y max-h-[400px] overflow-y-auto">
            <div v-for="r in executeResults" :key="r.table" class="px-4 py-3 text-xs">
              <div class="flex items-center justify-between">
                <span class="font-medium truncate">{{ r.table }}</span>
                <span class="flex items-center gap-3 shrink-0">
                  <span class="text-green-600 dark:text-green-400">{{ t("dataGenerate.successLabel", { count: r.ok }) }}</span>
                  <span v-if="r.err > 0" class="text-destructive">{{ t("dataGenerate.failLabel", { count: r.err }) }}</span>
                  <span class="text-muted-foreground">{{ t("dataGenerate.totalLabel", { count: r.total }) }}</span>
                </span>
              </div>
              <div v-if="r.error" class="mt-1 text-destructive/80 break-all leading-relaxed">{{ r.error }}</div>
              <div v-else-if="r.cancelled" class="mt-1 text-muted-foreground">{{ t("dataGenerate.cancelledLabel") }}</div>
            </div>
          </div>
          <div v-if="executeResults.length === 0" class="flex h-24 items-center justify-center text-xs text-muted-foreground">{{ t("dataGenerate.noResult") }}</div>
        </div>
      </template>

      <DialogFooter class="flex shrink-0 items-center justify-between border-t pt-3 sm:justify-between">
        <div class="flex flex-wrap items-center gap-2">
          <template v-if="currentStep === 'config'">
            <Button variant="outline" size="sm" class="h-7 text-xs" @click="saveProfile">
              <Save class="mr-1 h-3 w-3" />
              {{ t("dataGenerate.saveProfile") }}
            </Button>
            <Button variant="outline" size="sm" class="h-7 text-xs" @click="triggerLoadProfile">
              <Upload class="mr-1 h-3 w-3" />
              {{ t("dataGenerate.loadProfile") }}
            </Button>
            <Button variant="outline" size="sm" class="h-7 text-xs" @click="optionsDialogOpen = true">
              <Settings class="mr-1 h-3 w-3" />
              {{ t("dataGenerate.options") }}
            </Button>
            <Button variant="outline" size="sm" class="h-7 text-xs" @click="openOrderDialog">
              <Settings class="mr-1 h-3 w-3" />
              {{ t("dataGenerate.generateOrder") }}
            </Button>
          </template>
          <template v-else-if="currentStep === 'preview' && generatedResults.length > 0">
            <Button variant="outline" size="sm" class="h-7 text-xs" @click="copySampleSql">{{ t("dataGenerate.copySampleSql") }}</Button>
          </template>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" class="h-7 text-xs" @click="open = false">
            <Minimize2 v-if="executing" class="mr-1 h-3 w-3" />
            <X v-else class="mr-1 h-3 w-3" />
            {{ executing ? t("exportProgress.minimize") : t("dangerDialog.cancel") }}
          </Button>
          <template v-if="currentStep === 'config'">
            <Button variant="default" size="sm" class="h-7 text-xs" :disabled="!hasSelectedTables" @click="doGenerate">
              {{ t("dataGenerate.nextStep") }}
            </Button>
          </template>
          <template v-else-if="currentStep === 'preview'">
            <Button variant="outline" size="sm" class="h-7 text-xs" :disabled="!executing" @click="cancelInsert">{{ t("dataGenerate.cancelInsert") }}</Button>
            <Button variant="outline" size="sm" class="h-7 text-xs" :disabled="executing || regenerating" @click="currentStep = 'config'">{{ t("dataGenerate.prevStep") }}</Button>
            <Button variant="default" size="sm" class="h-7 text-xs" :disabled="executing || regenerating || !!generationError" @click="startInsert">
              <Loader2 v-if="executing" class="mr-1 h-3 w-3 animate-spin" />
              {{ t("dataGenerate.startInsert") }}
            </Button>
          </template>
          <template v-else-if="currentStep === 'result'">
            <Button variant="outline" size="sm" class="h-7 text-xs" @click="currentStep = 'preview'">{{ t("dataGenerate.back") }}</Button>
            <Button variant="default" size="sm" class="h-7 text-xs" @click="open = false">{{ t("dataGenerate.confirm") }}</Button>
          </template>
        </div>
      </DialogFooter>
      <input ref="fileInputRef" type="file" accept="application/json,.json" class="hidden" @change="onFileSelected" />
    </DialogScrollContent>

    <Dialog v-model:open="optionsDialogOpen">
      <DialogContent class="max-w-sm">
        <DialogHeader>
          <DialogTitle class="text-sm">{{ t("dataGenerate.generateOptions") }}</DialogTitle>
        </DialogHeader>
        <div class="space-y-3 py-2">
          <label class="flex items-center gap-3 cursor-pointer">
            <input type="checkbox" v-model="generateOptions.continueOnError" class="h-4 w-4 accent-primary" />
            <span class="text-xs">{{ t("dataGenerate.errorContinue") }}</span>
          </label>
          <label class="flex items-center gap-3 cursor-pointer">
            <input type="checkbox" v-model="generateOptions.truncate" class="h-4 w-4 accent-primary" />
            <span class="text-xs">{{ t("dataGenerate.truncateBefore") }}</span>
          </label>
          <label class="flex items-center gap-3 cursor-pointer">
            <input type="checkbox" v-model="generateOptions.useTransaction" class="h-4 w-4 accent-primary" />
            <span class="text-xs">{{ t("dataGenerate.useTransaction") }}</span>
          </label>
          <label class="flex items-center gap-3 cursor-pointer" :class="{ 'cursor-not-allowed opacity-50': !supportsExtendedInsert }">
            <input type="checkbox" v-model="generateOptions.extendedInsert" class="h-4 w-4 accent-primary" :disabled="!supportsExtendedInsert" />
            <span class="text-xs">{{ t("dataGenerate.extendedInsert") }}</span>
          </label>
          <div class="flex items-center gap-3">
            <Label class="text-xs shrink-0">{{ t("dataGenerate.timeoutSecs") }}:</Label>
            <Input v-model.number="generateOptions.timeoutSecs" type="number" min="0" max="86400" class="h-7 w-24 text-xs" @blur="generateOptions.timeoutSecs = normalizeTimeoutSecs(generateOptions.timeoutSecs)" />
          </div>
          <p class="text-[11px] leading-relaxed text-muted-foreground">{{ t("dataGenerate.timeoutHint") }}</p>
          <div class="flex items-center gap-3">
            <Label class="text-xs shrink-0">{{ t("dataGenerate.batchRows") }}:</Label>
            <Input v-model.number="generateOptions.batchRows" type="number" min="1" max="100000" class="h-7 w-24 text-xs" />
          </div>
          <p class="text-[11px] leading-relaxed text-muted-foreground">{{ t("dataGenerate.batchRowsHint") }}</p>
        </div>
        <DialogFooter>
          <Button size="sm" class="h-7 text-xs" @click="optionsDialogOpen = false">{{ t("dataGenerate.ok") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <Dialog v-model:open="orderDialogOpen">
      <DialogContent class="max-w-md">
        <DialogHeader>
          <DialogTitle class="text-sm">{{ t("dataGenerate.generateOrder") }}</DialogTitle>
        </DialogHeader>
        <div class="space-y-1 max-h-80 overflow-y-auto">
          <div v-for="(key, i) in tableOrder" :key="key" class="flex items-center gap-2 rounded border bg-background px-3 py-2 text-xs">
            <span class="flex h-5 w-5 items-center justify-center rounded bg-muted text-muted-foreground text-[10px] font-medium">{{ i + 1 }}</span>
            <span class="flex-1 truncate font-medium">{{ configs[key]?.tableName ?? key }}</span>
            <span class="text-muted-foreground truncate max-w-[120px]">{{ configs[key]?.schema }}</span>
            <button type="button" class="flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-20" :disabled="i === 0" @click="moveOrderItem(i, -1)">
              <ArrowUp class="h-3.5 w-3.5" />
            </button>
            <button type="button" class="flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-20" :disabled="i === tableOrder.length - 1" @click="moveOrderItem(i, 1)">
              <ArrowDown class="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
        <div v-if="tableOrder.length === 0" class="py-8 text-center text-xs text-muted-foreground">{{ t("dataGenerate.noTablesSelected") }}</div>
        <DialogFooter>
          <Button size="sm" class="h-7 text-xs" @click="orderDialogOpen = false">{{ t("dataGenerate.ok") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </Dialog>
</template>
