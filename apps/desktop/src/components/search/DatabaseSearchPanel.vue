<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId, watch } from "vue";
import { uuid } from "@/lib/common/utils";
import { useI18n } from "vue-i18n";
import { AlertCircle, ChevronDown, Loader2, Search, Square, Table2 } from "@lucide/vue";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import TableMultiSelect from "@/components/diff/TableMultiSelect.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import * as api from "@/lib/backend/api";
import { buildDatabaseSearchSql, buildSearchResultWhere, findMatchedSearchColumns } from "@/lib/database/databaseSearch";
import { databaseSearchBatchRange, databaseSearchNextBatchSize } from "@/lib/database/databaseSearchBatch";
import { fetchDatabaseSearchColumns, findSearchColumns, type DatabaseSearchColumnLite, type SearchColumnsByTable } from "@/lib/database/databaseSearchColumns";
import { nextProbeChunkEnd, probeTables } from "@/lib/database/databaseSearchProbe";
import { supportsBulkDatabaseSearch } from "@/lib/database/databaseSearchCapabilities";
import type { ColumnInfo, DatabaseSearchResultItem, DatabaseSearchScope, DatabaseSearchTableTask, DatabaseSearchTabState, DatabaseSourceFilter, DatabaseType, TableInfo } from "@/types/database";
import { buildDatabaseStructureSearchSql, effectiveDatabaseSearchScope, runDatabaseStructureSearch, runObjectMetadataStructureSearch, structureHitPreview, supportsDatabaseStructureSearchFromManifest } from "@/lib/database/databaseStructureSearch";
import { usesDocumentStructureSearch, usesSqlCatalogStructureSearch } from "@/lib/database/databaseStructureSearchCapabilities";
import { buildSqlServerSourceSearchSql, mapSqlServerSourceRows, supportsSqlServerSourceSearch } from "@/lib/database/sqlServerSourceSearch";
import { isQueryExecutionErrorResult, queryResultFailure } from "@/lib/query/queryResultError";
import type { NavigationTarget } from "@/composables/useNavigationTargets";
import { isSchemaAware } from "@/lib/database/databaseCapabilities";
import { isViewTableType } from "@/lib/table/tableEditing";

const props = withDefaults(
  defineProps<{
    connectionId: string;
    database: string;
    schema?: string;
    initialState?: DatabaseSearchTabState;
    inDialog?: boolean;
  }>(),
  {
    schema: undefined,
    initialState: undefined,
    inDialog: false,
  },
);

const emit = defineEmits<{
  "update:state": [state: DatabaseSearchTabState];
  "open-target": [value: NavigationTarget];
  "open-in-tab": [];
}>();

const { t } = useI18n();
const connectionStore = useConnectionStore();

const SYSTEM_SCHEMAS = new Set(["information_schema", "pg_catalog", "sys", "system", "mysql", "performance_schema", "xdb", "outln", "dbsnmp"]);

const keywordInputRef = ref<any>(null);

const keyword = ref(props.initialState?.keyword ?? "");
const searchScope = ref<DatabaseSearchScope>(props.initialState?.searchScope ?? "data");
const sourceFilter = ref<DatabaseSourceFilter>(props.initialState?.sourceFilter ?? "ALL");
const selectedObjects = ref<string[]>(props.initialState?.selectedObjects ?? []);
const scopePickerOpen = ref(false);
const scopePickerId = useId();
const scopeObjects = ref<DatabaseSearchTableTask[]>([]);
const loadingScopeObjects = ref(false);
const scopeLoadError = ref("");
let scopeLoadId = 0;
const perTableLimit = ref(props.initialState?.perTableLimit ?? 20);
const running = ref(false);
const cancelled = ref(false);
const loadingTables = ref(false);
const progressDone = ref(props.initialState?.progressDone ?? 0);
const progressTotal = ref(props.initialState?.progressTotal ?? 0);
const results = ref<DatabaseSearchResultItem[]>(props.initialState?.results ? [...props.initialState.results] : []);
const tableErrors = ref<Array<{ tableName: string; message: string }>>(props.initialState?.tableErrors ? [...props.initialState.tableErrors] : []);
const generalError = ref(props.initialState?.generalError ?? "");
const currentExecutionId = ref("");
const tableTasks = ref<DatabaseSearchTableTask[]>(props.initialState?.tableTasks ? [...props.initialState.tableTasks] : []);
const nextTableIndex = ref(props.initialState?.nextTableIndex ?? 0);
// 批量取列结果(键小写)。不进持久化 tab state:组件存活期间复用,重建后为空走逐表回退。
const columnsByTable = ref<SearchColumnsByTable>(new Map());
const activeKeyword = ref(props.initialState?.activeKeyword ?? "");
const activePerTableLimit = ref(props.initialState?.activePerTableLimit ?? 20);
let runId = 0;

const connection = computed(() => (props.connectionId ? connectionStore.getConfig(props.connectionId) : undefined));
const scopeLabel = computed(() => [connection.value?.name, props.database, props.schema].filter(Boolean).join(" / "));
const sourceSearchAvailable = computed(() => supportsSqlServerSourceSearch(connection.value?.db_type, connection.value?.driver_profile));
const canSearch = computed(() => Boolean(props.connectionId && props.database && keyword.value.trim() && !running.value && (searchScope.value !== "source" || sourceSearchAvailable.value)));
const structureSearchAvailable = computed(() => supportsDatabaseStructureSearchFromManifest(connection.value?.db_type, connection.value?.driver_profile));
const effectiveSearchScope = computed(() => effectiveDatabaseSearchScope(searchScope.value, connection.value?.db_type, connection.value?.driver_profile));
const isSourceMode = computed(() => effectiveSearchScope.value === "source");
const isStructureMode = computed(() => effectiveSearchScope.value === "structure");
const scopeObjectKeys = computed(() => scopeObjects.value.map(searchObjectKey));
const scopeObjectKinds = computed(() => new Map(scopeObjects.value.map((task) => [searchObjectKey(task), isViewTableType(task.table.table_type) ? ("VIEW" as const) : ("TABLE" as const)])));
const scopeObjectLabels = computed(() => Object.fromEntries(scopeObjects.value.map((task) => [searchObjectKey(task), `${task.schema ? `${task.schema}.` : ""}${task.table.name}`])));
const progressLabel = computed(() => t("databaseSearch.progress", { done: progressDone.value, total: progressTotal.value }));
const remainingTableCount = computed(() => Math.max(0, tableTasks.value.length - nextTableIndex.value));
const nextBatchSize = computed(() => databaseSearchNextBatchSize(nextTableIndex.value, tableTasks.value.length));
const canContinueSearch = computed(() => !running.value && !loadingTables.value && remainingTableCount.value > 0);

function getCurrentState(): DatabaseSearchTabState {
  return {
    keyword: keyword.value,
    searchScope: searchScope.value,
    sourceFilter: sourceFilter.value,
    selectedObjects: selectedObjects.value,
    perTableLimit: perTableLimit.value,
    results: results.value,
    tableErrors: tableErrors.value,
    generalError: generalError.value,
    tableTasks: tableTasks.value,
    nextTableIndex: nextTableIndex.value,
    activeKeyword: activeKeyword.value,
    activePerTableLimit: activePerTableLimit.value,
    progressDone: progressDone.value,
    progressTotal: progressTotal.value,
  };
}

function emitState() {
  emit("update:state", getCurrentState());
}

watch([keyword, searchScope, sourceFilter, selectedObjects, perTableLimit], () => {
  emitState();
});

watch(
  () => props.initialState,
  (incoming) => {
    if (!incoming || running.value) return;
    if (incoming.keyword !== undefined && incoming.keyword !== keyword.value) keyword.value = incoming.keyword;
    if (incoming.searchScope !== undefined && incoming.searchScope !== searchScope.value) searchScope.value = incoming.searchScope;
    if (incoming.sourceFilter !== undefined) sourceFilter.value = incoming.sourceFilter;
    if (incoming.selectedObjects && incoming.selectedObjects !== selectedObjects.value) selectedObjects.value = incoming.selectedObjects;
    if (incoming.perTableLimit !== undefined && incoming.perTableLimit !== perTableLimit.value) perTableLimit.value = incoming.perTableLimit;
    if (incoming.results) results.value = [...incoming.results];
    if (incoming.tableErrors) tableErrors.value = [...incoming.tableErrors];
    if (incoming.generalError !== undefined) generalError.value = incoming.generalError;
    if (incoming.tableTasks) tableTasks.value = [...incoming.tableTasks];
    if (incoming.nextTableIndex !== undefined) nextTableIndex.value = incoming.nextTableIndex;
    if (incoming.activeKeyword !== undefined) activeKeyword.value = incoming.activeKeyword;
    if (incoming.activePerTableLimit !== undefined) activePerTableLimit.value = incoming.activePerTableLimit;
    if (incoming.progressDone !== undefined) progressDone.value = incoming.progressDone;
    if (incoming.progressTotal !== undefined) progressTotal.value = incoming.progressTotal;
  },
  { deep: true },
);

function resetSearchState() {
  running.value = false;
  cancelled.value = false;
  loadingTables.value = false;
  progressDone.value = 0;
  progressTotal.value = 0;
  results.value = [];
  tableErrors.value = [];
  generalError.value = "";
  currentExecutionId.value = "";
  tableTasks.value = [];
  nextTableIndex.value = 0;
  columnsByTable.value = new Map();
  activeKeyword.value = "";
  activePerTableLimit.value = 20;
  emitState();
}

function isSearchableTable(table: TableInfo): boolean {
  return table.table_type.toUpperCase().includes("TABLE") && !isViewTableType(table.table_type);
}

function filterSearchSchemas(schemas: string[]): string[] {
  return schemas.filter((schema) => !SYSTEM_SCHEMAS.has(schema.toLowerCase()));
}

function makeExecutionId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return `database-search-${uuid()}`;
  return `database-search-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function valuePreview(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  const text = String(value).replace(/\s+/g, " ").trim();
  return text.length > 90 ? `${text.slice(0, 90)}...` : text;
}

function rowPreview(columns: string[], row: unknown[], matchedColumns: string[]): string {
  const matched = matchedColumns
    .slice(0, 3)
    .map((column) => {
      const index = columns.findIndex((name) => name.toLowerCase() === column.toLowerCase());
      return index >= 0 ? `${column}: ${valuePreview(row[index])}` : "";
    })
    .filter(Boolean);

  if (matched.length) return matched.join(" · ");

  return columns
    .slice(0, 3)
    .map((column, index) => `${column}: ${valuePreview(row[index])}`)
    .join(" · ");
}

function searchObjectKey(task: DatabaseSearchTableTask): string {
  return JSON.stringify([task.schema ?? "", task.table.name]);
}

async function listSearchTables(includeViews = false, shouldAbort?: () => boolean): Promise<DatabaseSearchTableTask[]> {
  if (!connection.value || !props.connectionId || !props.database) return [];
  const databaseType = connection.value.db_type;
  const schemaNames = props.schema ? [props.schema] : isSchemaAware(databaseType) ? filterSearchSchemas(await api.listSchemas(props.connectionId, props.database)) : [props.database];

  const tasks: DatabaseSearchTableTask[] = [];
  for (const schema of schemaNames) {
    if (shouldAbort?.()) break;
    const tables = includeViews ? await api.listTables(props.connectionId, props.database, schema, undefined, undefined, undefined, ["TABLE", "VIEW", "MATERIALIZED_VIEW"]) : await api.listTables(props.connectionId, props.database, schema);
    for (const table of tables) {
      if (!isSearchableTable(table) && !(includeViews && isViewTableType(table.table_type))) continue;
      tasks.push({ schema: includeViews ? table.schema || schema : schema, table });
    }
  }

  return tasks;
}

async function loadScopeObjects() {
  const loadId = ++scopeLoadId;
  loadingScopeObjects.value = true;
  scopeLoadError.value = "";
  try {
    await connectionStore.ensureConnected(props.connectionId);
    if (loadId !== scopeLoadId) return;
    const tasks = await listSearchTables(true, () => loadId !== scopeLoadId);
    if (loadId === scopeLoadId) scopeObjects.value = tasks;
  } catch (error) {
    if (loadId === scopeLoadId) scopeLoadError.value = error instanceof Error ? error.message : String(error);
  } finally {
    if (loadId === scopeLoadId) loadingScopeObjects.value = false;
  }
}

watch(scopePickerOpen, (open) => {
  if (open) void loadScopeObjects();
  else scopeLoadId++;
});

async function startSearch() {
  if (!canSearch.value || !connection.value) return;
  const currentRun = ++runId;
  const objectKeys = new Set(selectedObjects.value);
  // Keep the original scope across awaits. A profile change must neither start
  // a table scan nor publish a stale source result or error.
  const sourceRequest = searchScope.value === "source";
  const shouldAbort = () => currentRun !== runId || cancelled.value || (sourceRequest && !isSourceMode.value);
  scopePickerOpen.value = false;
  resetSearchState();
  running.value = true;
  loadingTables.value = true;
  activeKeyword.value = keyword.value.trim();
  activePerTableLimit.value = Math.min(500, Math.max(1, Math.trunc(Number(perTableLimit.value) || 20)));
  emitState();

  try {
    await connectionStore.ensureConnected(props.connectionId);
    if (shouldAbort()) return;
    if (sourceRequest) {
      loadingTables.value = false;
      const sql = buildSqlServerSourceSearchSql(activeKeyword.value, sourceFilter.value, activePerTableLimit.value, props.schema);
      const executionId = makeExecutionId();
      currentExecutionId.value = executionId;
      const result = await api.executeQuery(props.connectionId, props.database, sql, undefined, executionId);
      if (shouldAbort()) return;
      if (isQueryExecutionErrorResult(result)) throw queryResultFailure(result);
      results.value = mapSqlServerSourceRows(result.columns, result.rows);
      return;
    }
    if (objectKeys.size) {
      const tasks = (await listSearchTables(true, shouldAbort)).filter((task) => objectKeys.has(searchObjectKey(task)));
      if (shouldAbort()) return;
      if (isStructureMode.value) {
        await runStructureSearch(currentRun, tasks);
        return;
      }
      tableTasks.value = tasks;
    } else {
      if (isStructureMode.value) {
        const databaseType = connection.value.db_type;
        let useStructurePath = usesDocumentStructureSearch(databaseType);
        if (!useStructurePath && usesSqlCatalogStructureSearch(databaseType)) {
          const catalogSql = await buildDatabaseStructureSearchSql({
            databaseType,
            driverProfile: connection.value.driver_profile,
            database: props.database,
            schema: props.schema,
            term: activeKeyword.value,
            limit: activePerTableLimit.value,
          });
          useStructurePath = Boolean(catalogSql?.sql);
        }
        if (useStructurePath) {
          await runStructureSearch(currentRun);
          return;
        }
      }
      tableTasks.value = await listSearchTables(false, shouldAbort);
    }
    if (currentRun !== runId || cancelled.value) return;
    progressTotal.value = tableTasks.value.length;
    loadingTables.value = false;
    emitState();
    if (!objectKeys.size) await loadBulkColumns(currentRun);
    if (currentRun !== runId || cancelled.value) return;
    // 首轮默认扫完全部表：仍按 DATABASE_SEARCH_TABLE_BATCH_SIZE 分批推进，
    // 批间让出事件循环，保证进度实时刷新且“停止”按钮可响应。
    while (currentRun === runId && !cancelled.value && nextTableIndex.value < tableTasks.value.length) {
      await scanTableRange(currentRun, false);
      if (nextTableIndex.value < tableTasks.value.length) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
  } catch (error: any) {
    if (!shouldAbort()) {
      generalError.value = error?.message || String(error);
      emitState();
    }
  } finally {
    if (currentRun === runId) {
      running.value = false;
      loadingTables.value = false;
      currentExecutionId.value = "";
      emitState();
    }
  }
}

async function continueSearch(scanAllRemaining: boolean) {
  if (!canContinueSearch.value || !connection.value) return;
  const currentRun = ++runId;
  cancelled.value = false;
  running.value = true;
  generalError.value = "";
  emitState();

  try {
    await connectionStore.ensureConnected(props.connectionId);
    await scanTableRange(currentRun, scanAllRemaining);
  } catch (error: any) {
    if (currentRun === runId && !cancelled.value) {
      generalError.value = error?.message || String(error);
      emitState();
    }
  } finally {
    if (currentRun === runId) {
      running.value = false;
      currentExecutionId.value = "";
      emitState();
    }
  }
}

async function runStructureSearch(currentRun: number, selectedTasks?: DatabaseSearchTableTask[]) {
  const databaseType = connection.value!.db_type;
  progressTotal.value = 1;
  progressDone.value = 0;
  loadingTables.value = false;
  emitState();
  const executionId = makeExecutionId();
  currentExecutionId.value = executionId;
  try {
    const schemaNames = selectedTasks ? [...new Set(selectedTasks.map((task) => task.schema))] : props.schema ? [props.schema] : isSchemaAware(databaseType) ? filterSearchSchemas(await api.listSchemas(props.connectionId, props.database)) : [undefined];
    const limit = Math.min(5000, Math.max(1, activePerTableLimit.value * 10));
    const merged: DatabaseSearchResultItem[] = [];
    const tableTypeByName = new Map<string, string>();
    for (const schema of schemaNames) {
      if (currentRun !== runId || cancelled.value) return;
      const resolvedSchema = schema ?? props.database;
      const catalogTables = selectedTasks ? selectedTasks.filter((task) => task.schema === schema).map((task) => task.table) : await api.listTables(props.connectionId, props.database, resolvedSchema);
      tableTypeByName.clear();
      for (const table of catalogTables) {
        tableTypeByName.set(table.name, table.table_type);
      }
      const searchStructure = selectedTasks ? runObjectMetadataStructureSearch : runDatabaseStructureSearch;
      const hits = await searchStructure({
        connectionId: props.connectionId,
        databaseType,
        driverProfile: connection.value?.driver_profile,
        database: props.database,
        schema,
        term: activeKeyword.value,
        limit,
        executionId,
        shouldAbort: () => currentRun !== runId || cancelled.value,
        listTables: async (taskSchema) => {
          if (selectedTasks) return catalogTables;
          const listSchema = taskSchema || props.database;
          const tables = await api.listTables(props.connectionId, props.database, listSchema);
          return tables.filter(isSearchableTable);
        },
        getColumns: (taskSchema, tableName) => api.getColumns(props.connectionId, props.database, taskSchema, tableName),
        executeQuery: (sql, runExecutionId) => api.executeQuery(props.connectionId, props.database, sql, undefined, runExecutionId),
      });
      for (const [index, hit] of hits.entries()) {
        // 表注释命中没有列名，用固定占位符保证结果行 id 唯一。
        const columnKey = hit.columnName ?? "__table__";
        merged.push({
          id: `${hit.schema ? `${hit.schema}.` : ""}${hit.tableName}:${columnKey}:${index}`,
          schema: hit.schema ?? schema,
          tableName: hit.tableName,
          tableType: hit.tableType ?? tableTypeByName.get(hit.tableName) ?? "UNKNOWN",
          matchedColumns: hit.columnName ? [hit.columnName] : [],
          preview: structureHitPreview(hit),
          whereInput: "",
          searchScope: "structure",
          columnName: hit.columnName,
          columnComment: hit.columnComment,
          structureMatchIn: hit.matchedIn,
        });
      }
    }
    if (currentRun === runId && !cancelled.value) {
      results.value = merged;
      progressDone.value = 1;
      emitState();
    }
  } finally {
    if (currentExecutionId.value === executionId) currentExecutionId.value = "";
  }
}

async function loadSearchColumns(databaseType: DatabaseType, schema?: string, tableName?: string) {
  const executionId = makeExecutionId();
  currentExecutionId.value = executionId;
  try {
    return await fetchDatabaseSearchColumns({
      databaseType,
      database: props.database,
      schema,
      tableName,
      executeQuery: (sql, runExecutionId) => api.executeQuery(props.connectionId, props.database, sql, undefined, runExecutionId),
      executionId,
    });
  } finally {
    if (currentExecutionId.value === executionId) currentExecutionId.value = "";
  }
}

/** 批量取列:按任务表涉及的 schema 各发一条目录查询,失败静默(空 Map → 逐表回退)。 */
async function loadBulkColumns(currentRun: number) {
  const databaseType = connection.value?.db_type;
  if (!databaseType || !supportsBulkDatabaseSearch(databaseType)) return;
  const schemas = [...new Set(tableTasks.value.map((task) => task.schema))];
  const merged: SearchColumnsByTable = new Map();
  for (const schema of schemas) {
    if (currentRun !== runId || cancelled.value) return;
    const partial = await loadSearchColumns(databaseType, schema);
    if (currentRun !== runId || cancelled.value) return;
    partial.forEach((columns, key) => merged.set(key, columns));
  }
  columnsByTable.value = merged;
}

async function scanTableRange(currentRun: number, scanAllRemaining: boolean) {
  const range = databaseSearchBatchRange(nextTableIndex.value, tableTasks.value.length, scanAllRemaining);
  const databaseType = connection.value!.db_type;
  const probeReady = supportsBulkDatabaseSearch(databaseType) && columnsByTable.value.size > 0;
  // 每张任务的预取列(可能为 undefined——该表无目录信息,批内走逐表回退)
  const taskColumns = tableTasks.value.map((task) => findSearchColumns(columnsByTable.value, task.schema, props.database, task.table.name));

  while (nextTableIndex.value < range.end) {
    if (currentRun !== runId || cancelled.value) break;
    const chunkStart = nextTableIndex.value;
    const chunkEnd = probeReady ? nextProbeChunkEnd(chunkStart, range.end, taskColumns, activeKeyword.value) : Math.min(chunkStart + 1, range.end);
    const chunk = tableTasks.value.slice(chunkStart, chunkEnd);
    if (!chunk.length) break;

    let hitChunkIndexes: Set<number> | undefined;
    if (probeReady) {
      hitChunkIndexes = await probeChunk(chunk, taskColumns.slice(chunkStart, chunkEnd), databaseType, currentRun);
    }
    if (currentRun !== runId || cancelled.value) break;

    for (let offset = 0; offset < chunk.length; offset++) {
      if (currentRun !== runId || cancelled.value) break;
      const taskIndex = chunkStart + offset;
      const task = chunk[offset];
      const prefetched = taskColumns[taskIndex];
      // 探测路径下:未命中的表跳过取数;无目录信息的表恒走逐表
      if (hitChunkIndexes && prefetched && !hitChunkIndexes.has(taskIndex)) {
        // skip: 探测未命中
      } else {
        await searchTable(task, databaseType, currentRun, prefetched);
      }
      nextTableIndex.value = taskIndex + 1;
      progressDone.value = nextTableIndex.value;
      emitState();
    }
  }
}

/** 对一个探测批执行多表探测,返回命中表的全局下标集合;语句失败整批回退(全部视为待取数)。 */
async function probeChunk(chunk: DatabaseSearchTableTask[], chunkColumns: Array<DatabaseSearchColumnLite[] | undefined>, databaseType: DatabaseType, currentRun: number): Promise<Set<number>> {
  const chunkStart = nextTableIndex.value;
  const probeable: number[] = [];
  chunkColumns.forEach((columns, offset) => {
    if (columns?.length) probeable.push(offset);
  });

  if (!probeable.length) return new Set();

  const executionId = makeExecutionId();
  currentExecutionId.value = executionId;
  let hitProbeIndexes: Set<number>;
  try {
    hitProbeIndexes = await probeTables({
      databaseType,
      driverProfile: connection.value?.driver_profile,
      term: activeKeyword.value,
      limit: activePerTableLimit.value,
      tables: probeable.map((offset) => ({
        schema: chunk[offset].schema,
        tableName: chunk[offset].table.name,
        columns: chunkColumns[offset]!,
      })),
      executeQuery: (sql, runExecutionId) => api.executeQuery(props.connectionId, props.database, sql, undefined, runExecutionId),
      executionId,
    });
  } catch {
    // 探测批失败(单表权限/中途 DDL 等):整批回退逐表,错误重新隔离到单表
    hitProbeIndexes = new Set(probeable.map((_, index) => index));
  }
  if (currentExecutionId.value === executionId) currentExecutionId.value = "";
  if (currentRun !== runId || cancelled.value) return new Set();

  const hitTaskIndexes = new Set<number>();
  hitProbeIndexes.forEach((probeIndex) => {
    const offset = probeable[probeIndex];
    if (offset !== undefined) hitTaskIndexes.add(chunkStart + offset);
  });
  return hitTaskIndexes;
}

async function searchTable(task: DatabaseSearchTableTask, databaseType: DatabaseType, currentRun: number, prefetchedColumns?: DatabaseSearchColumnLite[]) {
  const tableLabel = task.schema ? `${task.schema}.${task.table.name}` : task.table.name;
  try {
    const schema = task.schema || props.database;
    let searchColumns = prefetchedColumns;
    if (!searchColumns?.length && databaseType === "postgres") {
      const perTable = await loadSearchColumns(databaseType, task.schema, task.table.name);
      if (currentRun !== runId || cancelled.value) return;
      searchColumns = findSearchColumns(perTable, task.schema, props.database, task.table.name);
    }
    const columns: ColumnInfo[] = searchColumns?.length
      ? searchColumns.map((column) => ({
          name: column.name,
          data_type: column.data_type,
          is_primary_key: column.is_primary_key,
          is_nullable: false,
          column_default: null,
          extra: null,
        }))
      : await api.getColumns(props.connectionId, props.database, schema, task.table.name);
    const query = await buildDatabaseSearchSql({
      databaseType,
      driverProfile: connection.value?.driver_profile,
      schema: task.schema,
      tableName: task.table.name,
      columns,
      term: activeKeyword.value,
      limit: activePerTableLimit.value,
    });
    if (!query || currentRun !== runId || cancelled.value) return;

    const executionId = makeExecutionId();
    currentExecutionId.value = executionId;
    const result = await api.executeQuery(props.connectionId, props.database, query.sql, undefined, executionId);
    if (currentExecutionId.value === executionId) currentExecutionId.value = "";
    if (currentRun !== runId || cancelled.value) return;

    const tableResults: DatabaseSearchResultItem[] = [];
    for (const [rowIndex, row] of result.rows.entries()) {
      const matchedColumns = findMatchedSearchColumns(result.columns, row, columns, activeKeyword.value, databaseType);
      const whereInput = await buildSearchResultWhere({
        databaseType,
        columns,
        resultColumns: result.columns,
        row,
        matchedColumns,
      });
      if (currentRun !== runId || cancelled.value) return;
      tableResults.push({
        id: `${tableLabel}:${rowIndex}`,
        schema: task.schema,
        tableName: task.table.name,
        tableType: task.table.table_type,
        matchedColumns,
        preview: rowPreview(result.columns, row, matchedColumns),
        whereInput,
      });
    }
    if (currentRun === runId && !cancelled.value) {
      results.value.push(...tableResults);
      emitState();
    }
  } catch (error: any) {
    if (currentRun === runId && !cancelled.value) {
      tableErrors.value.push({ tableName: tableLabel, message: error?.message || String(error) });
      emitState();
    }
  }
}

async function stopSearch() {
  cancelled.value = true;
  runId++;
  running.value = false;
  loadingTables.value = false;
  const executionId = currentExecutionId.value;
  currentExecutionId.value = "";
  emitState();
  if (executionId) {
    try {
      await api.cancelQuery(executionId);
    } catch {
      // Best effort; some drivers may finish before cancellation arrives.
    }
  }
}

function openResult(item: DatabaseSearchResultItem) {
  emit("open-target", {
    connectionId: props.connectionId,
    database: props.database,
    schema: item.schema,
    tableName: item.tableName,
    tableType: item.tableType,
    whereInput: item.whereInput,
    columnName: item.columnName,
    searchScope: item.searchScope ?? "data",
    sourceKind: item.sourceKind,
  });
}

function focusSearch(): boolean {
  if (keywordInputRef.value) {
    const el = "$el" in keywordInputRef.value ? keywordInputRef.value.$el : keywordInputRef.value;
    el?.focus?.();
    return true;
  }
  return false;
}

onMounted(() => {
  emitState();
});

onBeforeUnmount(() => {
  scopeLoadId++;
  if (running.value) {
    void stopSearch();
  }
  emitState();
});

defineExpose({
  focusSearch,
  stopSearch,
  resetSearchState,
  startSearch,
  continueSearch,
  getCurrentState,
});
</script>

<template>
  <div :class="['flex min-h-0 flex-col', inDialog ? 'space-y-4' : 'h-full bg-background']">
    <!-- Header for standalone Tab mode -->
    <div v-if="!inDialog" class="flex shrink-0 items-center justify-between border-b px-5 py-3 bg-muted/10">
      <div class="flex items-center gap-2">
        <Search class="h-5 w-5 text-muted-foreground" />
        <span class="font-medium text-sm">{{ t("databaseSearch.title") }}</span>
        <div class="flex flex-wrap items-center gap-2 text-xs text-muted-foreground ml-3">
          <span>{{ scopeLabel }}</span>
          <Badge v-if="props.schema" variant="secondary">{{ props.schema }}</Badge>
        </div>
      </div>
      <div class="flex items-center gap-2">
        <Badge v-if="results.length" variant="outline">{{ t("databaseSearch.resultCount", { count: results.length }) }}</Badge>
      </div>
    </div>

    <!-- Main search container -->
    <div :class="['min-h-0 flex-1 flex flex-col overflow-y-auto space-y-4', inDialog ? '' : 'p-5']">
      <div class="grid shrink-0 gap-3" :class="isSourceMode ? 'md:grid-cols-[minmax(0,1fr)_auto_9rem_6rem_auto]' : 'md:grid-cols-[1fr_9rem_auto]'">
        <div class="space-y-1.5">
          <Label class="text-xs">{{ t("databaseSearch.keyword") }}</Label>
          <Input ref="keywordInputRef" v-model="keyword" class="h-9" :placeholder="isSourceMode ? t('databaseSearch.keyword') : t('databaseSearch.keywordPlaceholder')" :disabled="running" @keydown.enter.prevent="startSearch" />
        </div>
        <div v-if="structureSearchAvailable || searchScope === 'source'" class="space-y-1.5">
          <Label class="text-xs">{{ t("databaseSearch.scope") }}</Label>
          <Select v-model="searchScope" :disabled="running">
            <SelectTrigger class="h-9">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="data">{{ t("databaseSearch.scopeData") }}</SelectItem>
              <SelectItem v-if="structureSearchAvailable" value="structure">{{ t("databaseSearch.scopeStructure") }}</SelectItem>
              <SelectItem v-if="sourceSearchAvailable || searchScope === 'source'" value="source" :disabled="!sourceSearchAvailable">{{ t("objects.source") }}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div v-if="isSourceMode" class="space-y-1.5">
          <Label class="text-xs">{{ t("objects.type") }}</Label>
          <Select v-model="sourceFilter" :disabled="running">
            <SelectTrigger class="h-9 w-full" :aria-label="t('objects.type')">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ALL">{{ t("objects.all") }}</SelectItem>
              <SelectItem value="PROCEDURE">{{ t("objects.procedure") }}</SelectItem>
              <SelectItem value="VIEW">{{ t("objects.view") }}</SelectItem>
              <SelectItem value="FUNCTION">{{ t("objects.function") }}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div class="space-y-1.5">
          <Label class="text-xs">{{ isStructureMode || isSourceMode ? t("databaseSearch.limitStructure") : t("databaseSearch.limitPerTable") }}</Label>
          <Input v-model.number="perTableLimit" class="h-9" type="number" min="1" :max="isStructureMode || isSourceMode ? 500 : 100" :disabled="running" />
        </div>
        <div class="flex items-end gap-2">
          <Button class="h-9" :disabled="!canSearch" @click="startSearch">
            <Loader2 v-if="running" class="h-4 w-4 animate-spin" />
            <Search v-else class="h-4 w-4" />
            {{ running ? t("databaseSearch.searching") : t("databaseSearch.search") }}
          </Button>
          <Button v-if="running" variant="destructive" class="h-9" @click="stopSearch">
            <Square class="h-4 w-4 fill-current" />
            {{ t("databaseSearch.stop") }}
          </Button>
        </div>
      </div>

      <div v-if="!isSourceMode" class="shrink-0 space-y-2">
        <div class="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" :aria-expanded="scopePickerOpen" :aria-controls="scopePickerId" :disabled="running || !props.connectionId || !props.database" @click="scopePickerOpen = !scopePickerOpen">
            <Table2 class="h-4 w-4" />
            {{ selectedObjects.length ? t("databaseSearch.selectedObjects", { count: selectedObjects.length }) : t("databaseSearch.chooseObjects") }}
            <ChevronDown class="h-3.5 w-3.5 text-muted-foreground" :class="{ 'rotate-180': scopePickerOpen }" />
          </Button>
          <Button v-if="selectedObjects.length" variant="ghost" size="sm" :disabled="running" @click="selectedObjects = []">{{ t("databaseSearch.resetObjectScope") }}</Button>
        </div>
        <div v-show="scopePickerOpen" :id="scopePickerId" data-database-search-objects>
          <template v-if="scopePickerOpen">
            <p v-if="loadingScopeObjects" role="status" class="p-2 text-xs text-muted-foreground">{{ t("databaseSearch.loadingTables") }}</p>
            <p v-else-if="scopeLoadError" role="alert" class="p-2 text-xs text-destructive">{{ scopeLoadError }}</p>
            <TableMultiSelect v-else v-model="selectedObjects" :tables="scopeObjectKeys" :kind-for-item="(key) => scopeObjectKinds.get(key) ?? 'TABLE'" :labels="scopeObjectLabels" :title="t('databaseSearch.chooseObjects')" expanded :disabled="running" />
          </template>
        </div>
      </div>

      <div v-if="!isSourceMode" class="rounded-md border bg-muted/20 px-3 py-2 text-xs text-muted-foreground shrink-0">
        {{ isStructureMode ? t("databaseSearch.hintStructure") : t("databaseSearch.hint") }}
      </div>

      <div v-if="!isSourceMode && (running || progressTotal)" class="flex flex-wrap items-center gap-3 text-xs text-muted-foreground shrink-0">
        <span class="tabular-nums">{{ loadingTables ? t("databaseSearch.loadingTables") : isStructureMode ? t("databaseSearch.progressStructure") : progressLabel }}</span>
        <span class="tabular-nums">{{ t("databaseSearch.resultCount", { count: results.length }) }}</span>
        <div v-if="canContinueSearch && !isStructureMode" class="ml-auto flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" class="h-7 text-xs" @click="continueSearch(false)">
            {{ t("databaseSearch.continueNextBatch", { count: nextBatchSize }) }}
          </Button>
          <Button variant="secondary" size="sm" class="h-7 text-xs" @click="continueSearch(true)">
            {{ t("databaseSearch.scanAllRemaining", { count: remainingTableCount }) }}
          </Button>
        </div>
      </div>

      <div v-if="generalError" class="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive shrink-0">
        <AlertCircle class="mt-0.5 h-4 w-4" />
        <span>{{ generalError }}</span>
      </div>

      <div :class="['space-y-2 flex flex-col', inDialog ? '' : 'flex-1 min-h-28']">
        <div class="flex items-center justify-between shrink-0">
          <div class="text-sm font-medium">{{ t("databaseSearch.results") }}</div>
          <Badge variant="outline">{{ results.length }}</Badge>
        </div>
        <div v-if="results.length" :class="['space-y-2 overflow-y-auto pr-1', inDialog ? 'max-h-[360px]' : 'flex-1 min-h-0']">
          <button v-for="item in results" :key="item.id" class="flex w-full items-start gap-3 rounded-md border bg-background px-3 py-2 text-left hover:bg-muted/40 transition-colors" @click="openResult(item)">
            <Table2 class="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
            <div class="min-w-0 flex-1">
              <div class="flex min-w-0 flex-wrap items-center gap-2">
                <span class="truncate font-medium">{{ item.schema ? `${item.schema}.${item.tableName}` : item.tableName }}</span>
                <Badge v-if="item.sourceKind" variant="secondary">{{ t(`objects.${item.sourceKind.toLowerCase()}`) }}</Badge>
                <Badge v-for="column in item.matchedColumns" :key="column" variant="secondary">{{ column }}</Badge>
              </div>
              <div class="mt-1 text-xs text-muted-foreground" :class="item.sourceKind ? 'break-all font-mono' : 'truncate'">{{ item.preview }}</div>
            </div>
            <span class="shrink-0 text-xs text-primary font-medium">{{ item.sourceKind ? t("contextMenu.viewSource") : t("databaseSearch.openResult") }}</span>
          </button>
        </div>
        <div v-else class="rounded-md border border-dashed py-10 text-center text-sm text-muted-foreground">
          {{ running ? t("databaseSearch.waiting") : t("databaseSearch.noResults") }}
        </div>
      </div>

      <div v-if="tableErrors.length" class="space-y-2 shrink-0">
        <div class="text-sm font-medium text-muted-foreground">
          {{ t("databaseSearch.errors") }}
        </div>
        <div class="max-h-24 space-y-1 overflow-auto rounded-md border bg-muted/20 p-2 text-xs text-muted-foreground">
          <div v-for="error in tableErrors" :key="`${error.tableName}:${error.message}`">
            <span class="font-medium text-foreground">{{ error.tableName }}</span
            >: {{ error.message }}
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
