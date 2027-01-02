<script setup lang="ts">
import { computed, ref, shallowRef, toRaw, nextTick, watch, defineAsyncComponent, onBeforeUnmount } from "vue";
import { Play, RefreshCcw, RotateCcw, Save, Search, Trash2 } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import ErrorBanner from "@/components/ui/ErrorBanner.vue";
import QueryLoadingState from "@/components/common/QueryLoadingState.vue";
import * as api from "@/lib/backend/api";
import { uuid } from "@/lib/common/utils";
import type { DatabaseType, MilvusCollectionSchema, MilvusFieldInfo, QueryResult } from "@/types/database";
import { useTabUiState } from "@/lib/tabs/tabUiState";

const DataGrid = defineAsyncComponent(() => import("@/components/grid/DataGrid.vue"));
const { t } = useI18n();

type VectorOperationMode = "browse" | "upsert" | "delete" | "search";

const props = defineProps<{
  connectionId: string;
  database: string;
  collection: string;
  collectionLabel?: string;
  databaseType?: DatabaseType;
  dimension?: number;
  tenant?: string;
  result?: QueryResult;
}>();

const emit = defineEmits<{
  "update:result": [result: QueryResult | undefined];
}>();

interface VectorTabUiState {
  operationMode?: VectorOperationMode;
  requestText?: string;
  requestIsDefault?: boolean;
  searchVector?: string;
  searchTopK?: number;
}
const { initialState: restoredUiState, track: trackUiState } = useTabUiState<VectorTabUiState>({}, "VectorBrowser");

const dataGridRef = ref<InstanceType<typeof DataGrid>>();
const weaviateBrowseResult = shallowRef<QueryResult>();
const validWeaviateClass = computed(() => /^[A-Z][A-Za-z0-9_]*$/.test(props.collection));
const weaviateTenantKind = ref<"multiTenant" | "property" | "absent">();
let weaviateSchemaExecutionId = "";
watch(
  () => props.result,
  (result) => {
    if (toRaw(result) !== weaviateBrowseResult.value) weaviateBrowseResult.value = undefined;
  },
);
const loading = ref(false);
const cancelling = ref(false);
const executionId = ref("");
const elapsedSeconds = ref("0.0");
const error = ref("");
const statusMessage = ref("");
const emptyResultValue = emptyResult();
const result = computed(() => props.result ?? emptyResultValue);
const operationMode = ref<VectorOperationMode>(restoredUiState.operationMode ?? "browse");
const requestText = ref(restoredUiState.requestText ?? "");
const requestSource = ref<"default" | "custom" | "nearObject">(restoredUiState.requestIsDefault === false ? "custom" : "default");
const requestIsDefault = computed(() => requestSource.value === "default");
const searchVector = ref(restoredUiState.searchVector ?? "");
const searchTopK = ref(restoredUiState.searchTopK ?? 10);
let initialRequestStateHandled = false;
let loadingTimer: ReturnType<typeof setInterval> | undefined;
const milvusSchema = ref<MilvusCollectionSchema>();
const milvusDetailError = ref("");
let milvusDetailGeneration = 0;
let milvusDetailLoad: Promise<void> | undefined;

const milvusFields = computed(() => milvusSchema.value?.fields ?? []);
const milvusSearchField = computed(() => milvusFields.value.find((field) => isMilvusVectorField(field) && !field.isFunctionOutput) ?? milvusFields.value.find(isMilvusVectorField));
const collectionDimension = computed(() => milvusSearchField.value?.dimension ?? props.dimension);
const dim = computed(() => collectionDimension.value ?? 4);
function sampleVector(dimension = dim.value): number[] {
  return Array.from({ length: Math.max(1, dimension) }, (_, i) => parseFloat(((i + 1) / 10).toFixed(1)));
}
const productLabel = computed(() => {
  switch (props.databaseType) {
    case "milvus":
      return "Milvus";
    case "weaviate":
      return "Weaviate";
    case "chromadb":
      return "ChromaDB";
    default:
      return "Qdrant";
  }
});
const collectionLabel = computed(() => props.collectionLabel || props.collection || t("vector.collectionFallback"));
const executeLabel = computed(() => {
  switch (operationMode.value) {
    case "browse":
      return t("vector.run");
    case "search":
      return t("vector.search");
    default:
      return t("vector.apply");
  }
});
const operationIcon = computed(() => {
  switch (operationMode.value) {
    case "delete":
      return Trash2;
    case "upsert":
      return Save;
    case "search":
      return Search;
    default:
      return Play;
  }
});
const needsExplicitSearchVector = computed(() => operationMode.value === "search" && props.databaseType === "weaviate" && props.dimension == null && parseVector(searchVector.value) == null);
const executeDisabled = computed(() => loading.value || !requestText.value.trim() || needsExplicitSearchVector.value);

// 只信任当前集合的默认对象列表，自定义 GraphQL 投影中的同名字段不代表对象身份。
const selectedObject = computed(() => {
  if (props.databaseType !== "weaviate" || operationMode.value !== "browse" || loading.value || weaviateBrowseResult.value !== toRaw(result.value)) return undefined;
  const grid = dataGridRef.value;
  const target = grid?.inspectSelectedRow();
  if (!grid || !target || !validWeaviateClass.value) return undefined;
  const { columns, rows } = result.value;
  const idIndex = columns.indexOf("id");
  const classIndex = columns.indexOf("class");
  if (weaviateTenantKind.value === "multiTenant" || (columns.includes("tenant") && weaviateTenantKind.value !== "property")) return undefined;
  if (idIndex < 0 || classIndex < 0 || !grid.isColumnVisible(idIndex) || !grid.isColumnVisible(classIndex)) return undefined;
  const row = rows[target.sourceIndex];
  const id = row?.[idIndex];
  if (row?.[classIndex] !== props.collection || typeof id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return undefined;
  return { id, openDetails: target.openDetails };
});
const canSearchObject = computed(() => Number.isInteger(searchTopK.value) && searchTopK.value >= 1 && searchTopK.value <= 1000);

watch(
  () => [props.connectionId, props.databaseType, props.database, props.collection] as const,
  () => {
    if (!initialRequestStateHandled) {
      initialRequestStateHandled = true;
      if (restoredUiState.requestText !== undefined) {
        if (props.databaseType === "milvus") void loadMilvusCollectionDetail();
        return;
      }
      resetRequest();
      if (props.databaseType === "milvus") void loadMilvusCollectionDetail();
      return;
    }
    invalidateRequest();
    resetRequest();
    emit("update:result", undefined);
    error.value = "";
    statusMessage.value = "";
    resetMilvusCollectionDetail();
    if (props.databaseType === "milvus") void loadMilvusCollectionDetail();
  },
  { immediate: true },
);

trackUiState(() => ({ operationMode: operationMode.value, requestText: requestText.value, requestIsDefault: requestIsDefault.value, searchVector: searchVector.value, searchTopK: searchTopK.value }));

watch(
  () => [operationMode.value, searchVector.value, searchTopK.value, collectionDimension.value] as const,
  () => {
    if (operationMode.value === "search" && requestIsDefault.value) {
      resetRequest();
    }
  },
);

function emptyResult(): QueryResult {
  return {
    columns: [],
    column_types: [],
    column_sortables: [],
    rows: [],
    affected_rows: 0,
    execution_time_ms: 0,
  };
}

function pathSegment(value: string): string {
  return encodeURIComponent(value || "collection");
}

function milvusDataType(field: Pick<MilvusFieldInfo, "dataType">): string {
  return field.dataType.toLowerCase();
}

function isMilvusVectorField(field: MilvusFieldInfo): boolean {
  return milvusDataType(field).endsWith("vector");
}

function defaultMilvusValue(field: MilvusFieldInfo): unknown {
  const type = milvusDataType(field);
  if (isMilvusVectorField(field)) {
    const dimension = field.dimension ?? dim.value;
    if (type === "sparsefloatvector") return { "0": 0.1 };
    if (type === "binaryvector") return Array.from({ length: Math.max(8, dimension) }, (_, index) => Number(index === 0));
    if (type === "int8vector") return Array.from({ length: Math.max(1, dimension) }, () => 1);
    return sampleVector(dimension);
  }
  switch (type) {
    case "bool":
      return false;
    case "int8":
    case "int16":
    case "int32":
    case "int64":
      return 1;
    case "float":
    case "double":
      return 0.1;
    case "json":
      return {};
    case "array":
      return [];
    case "geometry":
      return "POINT (0 0)";
    default:
      return "x";
  }
}

function defaultMilvusUpsertEntity(): Record<string, unknown> {
  return Object.fromEntries(milvusFields.value.filter((field) => !field.isFunctionOutput && (!field.autoId || field.primaryKey) && (isMilvusVectorField(field) || (!field.nullable && !field.hasDefaultValue))).map((field) => [field.name, defaultMilvusValue(field)]));
}

function defaultMilvusPrimaryKeyFilter(): string {
  const primaryKey = milvusFields.value.find((field) => field.primaryKey);
  if (!primaryKey) return "id in [1]";
  return `${primaryKey.name} in [${JSON.stringify(defaultMilvusValue(primaryKey))}]`;
}

function parseJsonValue(input: string): unknown | undefined {
  try {
    return JSON.parse(input);
  } catch {
    return undefined;
  }
}

function tryParseMilvusSearchVector(input: string): unknown {
  const field = milvusSearchField.value;
  const parsed = parseJsonValue(input);
  if (field?.isFunctionOutput) return typeof parsed === "string" ? parsed : input.trim() || "x";
  if (Array.isArray(parsed) || (parsed && typeof parsed === "object")) return parsed;
  return field ? defaultMilvusValue(field) : [];
}

function milvusRequestText(database: string, collection: string, mode: VectorOperationMode, strongConsistency = false): string {
  const base = { dbName: database || "default", collectionName: collection };
  let endpoint: string;
  let body: Record<string, unknown>;
  switch (mode) {
    case "delete":
      endpoint = "delete";
      body = { ...base, filter: defaultMilvusPrimaryKeyFilter() };
      break;
    case "upsert":
      endpoint = "upsert";
      body = { ...base, data: [defaultMilvusUpsertEntity()] };
      break;
    case "search":
      endpoint = "search";
      body = {
        ...base,
        data: [tryParseMilvusSearchVector(searchVector.value)],
        limit: searchTopK.value,
        outputFields: ["*"],
        ...(milvusSearchField.value ? { annsField: milvusSearchField.value.name } : {}),
      };
      break;
    default:
      endpoint = "query";
      body = { ...base, filter: "", limit: 100, outputFields: ["*"], ...(strongConsistency && { consistencyLevel: "Strong" }) };
  }
  return `POST /v2/vectordb/entities/${endpoint}\n${JSON.stringify(body, null, 2)}`;
}

function defaultRequestText(databaseType: DatabaseType | undefined, database: string, collection: string, mode: VectorOperationMode, strongConsistency = false): string {
  if (databaseType === "milvus") return milvusRequestText(database, collection, mode, strongConsistency);
  if (databaseType === "weaviate") {
    const collectionName = collection || "Collection";
    if (mode === "delete") {
      return "DELETE /v1/objects/{id}";
    }
    if (mode === "upsert") {
      return `POST /v1/objects\n${JSON.stringify(
        {
          class: collectionName,
          properties: {
            title: "updated vector",
            kind: "demo",
          },
        },
        null,
        2,
      )}`;
    }
    if (mode === "search") {
      const vec = tryParseVector(searchVector.value);
      const gql = `{ Get { ${collectionName}(limit: ${searchTopK.value}, nearVector: {vector: [${vec.join(",")}]}) { _additional { distance id } } } }`;
      return `POST /v1/graphql\n${JSON.stringify({ query: gql }, null, 2)}`;
    }
    return `GET /v1/objects?class=${encodeURIComponent(collectionName)}&limit=100`;
  }
  if (databaseType === "chromadb") {
    const collectionId = collection || "collection-id";
    const tenant = encodeURIComponent(props.tenant?.trim() || "default_tenant");
    const chromaDatabase = encodeURIComponent(database.trim() || "default_database");
    const collectionPath = `/api/v2/tenants/${tenant}/databases/${chromaDatabase}/collections/${encodeURIComponent(collectionId)}`;
    if (mode === "delete") {
      return `POST ${collectionPath}/delete\n${JSON.stringify({ ids: ["id1"] }, null, 2)}`;
    }
    if (mode === "upsert") {
      return `POST ${collectionPath}/upsert\n${JSON.stringify({ ids: ["id1"], embeddings: [sampleVector()], documents: ["sample document"], metadatas: [{}] }, null, 2)}`;
    }
    if (mode === "search") {
      return `POST ${collectionPath}/query\n${JSON.stringify({ query_embeddings: [tryParseVector(searchVector.value)], n_results: searchTopK.value, include: ["documents", "metadatas", "distances"] }, null, 2)}`;
    }
    return `POST ${collectionPath}/get\n${JSON.stringify({ limit: 100, include: ["documents", "metadatas"] }, null, 2)}`;
  }
  const collectionPath = pathSegment(collection);
  if (mode === "delete") {
    return `POST /collections/${collectionPath}/points/delete?wait=true\n${JSON.stringify({ points: [1] }, null, 2)}`;
  }
  if (mode === "upsert") {
    return `PUT /collections/${collectionPath}/points?wait=true\n${JSON.stringify(
      {
        points: [
          {
            id: 1,
            vector: sampleVector(),
            payload: {
              title: "updated vector",
              kind: "demo",
            },
          },
        ],
      },
      null,
      2,
    )}`;
  }
  if (mode === "search") {
    return `POST /collections/${collectionPath}/points/search\n${JSON.stringify({ vector: tryParseVector(searchVector.value), limit: searchTopK.value, with_payload: true, with_vector: false }, null, 2)}`;
  }
  return `POST /collections/${collectionPath}/points/scroll\n${JSON.stringify({ limit: 100, with_payload: true, with_vector: false }, null, 2)}`;
}

function resetMilvusCollectionDetail() {
  milvusDetailGeneration += 1;
  milvusDetailLoad = undefined;
  milvusSchema.value = undefined;
  milvusDetailError.value = "";
}

function loadMilvusCollectionDetail(): Promise<void> {
  if (props.databaseType !== "milvus" || !props.connectionId || !props.collection) return Promise.resolve();
  if (milvusDetailLoad) return milvusDetailLoad;

  const generation = ++milvusDetailGeneration;
  const promise = api
    .vectorGetCollectionDetail(props.connectionId, props.database || "default", props.collection)
    .then((info) => {
      if (generation !== milvusDetailGeneration) return;
      milvusSchema.value = info.milvusSchema;
      if (!milvusSearchField.value) milvusDetailError.value = "Milvus collection schema did not return a supported vector field.";
      if (requestIsDefault.value) resetRequest();
    })
    .catch((reason: unknown) => {
      if (generation !== milvusDetailGeneration) return;
      milvusDetailError.value = reason instanceof Error ? reason.message : String(reason);
      milvusDetailLoad = undefined;
    });
  return (milvusDetailLoad = promise);
}

async function ensureMilvusDefaultSchema() {
  if (props.databaseType !== "milvus" || operationMode.value === "browse" || !requestIsDefault.value) return;
  if (!milvusSchema.value) await loadMilvusCollectionDetail();
  if (!milvusSchema.value) {
    throw new Error(milvusDetailError.value || "Unable to load the Milvus collection schema for the default request.");
  }
  if (operationMode.value === "search" && !milvusSearchField.value) {
    throw new Error(milvusDetailError.value || "Unable to determine the Milvus vector field for the default request.");
  }
}

function parseVector(input: string): number[] | undefined {
  const parsed = parseJsonValue(input);
  return Array.isArray(parsed) && parsed.length > 0 ? (parsed as number[]) : undefined;
}

function tryParseVector(input: string): number[] {
  const parsed = parseVector(input);
  if (parsed) return parsed;
  if (props.databaseType === "weaviate" && props.dimension == null) return [];
  return sampleVector();
}

function startTimer() {
  stopTimer();
  const startedAt = Date.now();
  elapsedSeconds.value = "0.0";
  loadingTimer = setInterval(() => {
    elapsedSeconds.value = ((Date.now() - startedAt) / 1000).toFixed(1);
  }, 100);
}

function stopTimer() {
  if (loadingTimer) clearInterval(loadingTimer);
  loadingTimer = undefined;
}

function firstResult(results: QueryResult[]): QueryResult {
  return results.find((item) => item.columns.length > 0) ?? results[0] ?? emptyResult();
}

async function executeRequestText(text: string, id: string): Promise<QueryResult> {
  const results = await api.executeMulti(props.connectionId, props.database || "default", text, undefined, id);
  return firstResult(results);
}

async function withLoading(run: (id: string) => Promise<void>) {
  if (loading.value) return;
  const id = uuid();
  executionId.value = id;
  loading.value = true;
  cancelling.value = false;
  error.value = "";
  statusMessage.value = "";
  startTimer();
  try {
    await run(id);
  } catch (e: unknown) {
    if (executionId.value === id) error.value = e instanceof Error ? e.message : String(e);
  } finally {
    if (executionId.value === id) {
      loading.value = false;
      executionId.value = "";
      stopTimer();
    }
  }
}

async function checkWeaviateTenantProperty() {
  if (!validWeaviateClass.value || weaviateSchemaExecutionId || weaviateTenantKind.value !== undefined) return;
  // 后台核验独立登记取消句柄，失败时保留浏览结果，等待下次刷新重试。
  const id = uuid();
  weaviateSchemaExecutionId = id;
  const schemaResult = await executeRequestText(`GET /v1/schema/${props.collection}`, id).catch(() => undefined);
  if (weaviateSchemaExecutionId !== id) return;
  weaviateSchemaExecutionId = "";
  if (!schemaResult || schemaResult.execution_error || schemaResult.truncated) return;
  const { columns, rows } = schemaResult;
  if (columns.length !== 2 || columns[0] !== "status" || columns[1] !== "response") return;
  if (!Array.isArray(rows) || rows.length !== 1 || !Array.isArray(rows[0]) || rows[0].length !== 2) return;
  const [status, response] = rows[0];
  if (status !== 200 || typeof response !== "string") return;
  const schema = parseJsonValue(response) as { class?: unknown; multiTenancyConfig?: { enabled?: unknown }; properties?: unknown } | undefined;
  if (!schema || schema.class !== props.collection) return;
  const enabled = schema.multiTenancyConfig?.enabled;
  if (enabled === true) {
    weaviateTenantKind.value = "multiTenant";
  } else if (enabled === false && Array.isArray(schema.properties)) {
    weaviateTenantKind.value = schema.properties.some((property) => property?.name === "tenant") ? "property" : "absent";
  }
}

function publishResult(next: QueryResult, browse = false) {
  weaviateBrowseResult.value = browse && props.databaseType === "weaviate" && !next.execution_error ? toRaw(next) : undefined;
  emit("update:result", next);
  // 普通属性会被展开到对象列，只有 tenant 同名时才需要核对当前集合的定义。
  if (weaviateBrowseResult.value?.columns.includes("tenant")) void checkWeaviateTenantProperty();
}

async function actOnObject(action: "search" | "details") {
  const target = selectedObject.value;
  await nextTick();
  if (!target || target !== selectedObject.value) return;
  if (action === "details") return target.openDetails();
  if (!canSearchObject.value) return;
  const query = `{ Get { ${props.collection}(limit: ${searchTopK.value}, nearObject: {id: "${target.id}"}) { _additional { distance id } } } }`;
  return withLoading(async (id) => {
    const request = `POST /v1/graphql\n${JSON.stringify({ query })}`;
    const matches = await executeRequestText(request, id);
    if (executionId.value !== id) return;
    if (requestSource.value !== "custom") {
      requestSource.value = "nearObject";
      requestText.value = request;
    }
    publishResult(matches);
    statusMessage.value = `${t("vector.nearObject")} · ${target.id}`;
  });
}

function refreshResult() {
  return withLoading(async (id) => {
    const browseText = defaultRequestText(props.databaseType, props.database, props.collection, "browse");
    const nextResult = await executeRequestText(browseText, id);
    if (executionId.value === id) publishResult(nextResult, true);
  });
}

function runRequest() {
  return withLoading(async (id) => {
    await ensureMilvusDefaultSchema();
    if (executionId.value !== id) return;
    const request = requestText.value;
    const defaultBrowse = props.databaseType === "weaviate" && operationMode.value === "browse" && requestIsDefault.value && request === defaultRequestText(props.databaseType, props.database, props.collection, "browse");
    const nextResult = await executeRequestText(request, id);
    if (executionId.value !== id) return;
    if (operationMode.value === "browse" || operationMode.value === "search") {
      publishResult(nextResult, defaultBrowse);
    } else {
      const browseText = defaultRequestText(props.databaseType, props.database, props.collection, "browse", true);
      const browseResult = await executeRequestText(browseText, id);
      if (executionId.value !== id) return;
      publishResult(browseResult, true);
      statusMessage.value = t("vector.operationSuccess");
    }
  });
}

async function cancelRequest() {
  const id = executionId.value;
  if (!id || cancelling.value) return;
  cancelling.value = true;
  executionId.value = "";
  try {
    await api.cancelQuery(id).catch(() => false);
  } finally {
    loading.value = false;
    cancelling.value = false;
    stopTimer();
  }
}

function invalidateRequest() {
  const ids = [executionId.value, weaviateSchemaExecutionId];
  executionId.value = "";
  weaviateSchemaExecutionId = "";
  weaviateTenantKind.value = undefined;
  weaviateBrowseResult.value = undefined;
  loading.value = false;
  cancelling.value = false;
  stopTimer();
  for (const id of ids) {
    if (id) void api.cancelQuery(id).catch(() => false);
  }
}

function resetRequest() {
  requestText.value = defaultRequestText(props.databaseType, props.database, props.collection, operationMode.value);
  requestSource.value = "default";
}

function markRequestAsCustom() {
  requestSource.value = "custom";
}

function setOperationMode(mode: VectorOperationMode) {
  if (operationMode.value === mode) return;
  operationMode.value = mode;
  resetRequest();
  error.value = "";
  statusMessage.value = "";
}

onBeforeUnmount(() => {
  invalidateRequest();
  resetMilvusCollectionDetail();
});
</script>

<template>
  <div class="flex h-full min-h-0 flex-col bg-background">
    <div class="flex shrink-0 items-center justify-between gap-3 border-b px-3 py-2">
      <div class="min-w-0">
        <div class="truncate text-sm font-semibold">{{ collectionLabel }}</div>
        <div class="truncate text-xs text-muted-foreground">
          {{ t("vector.productCollection", { product: productLabel }) }}
          <span v-if="collectionDimension != null" class="ml-1.5 inline-flex items-center rounded border bg-muted/50 px-1.5 py-px text-[11px] font-medium text-foreground/80">{{ collectionDimension }}d</span>
        </div>
      </div>
      <div class="flex shrink-0 items-center gap-1.5">
        <div class="mr-1 flex h-7 overflow-hidden rounded-md border bg-muted/30 p-0.5">
          <button type="button" class="h-6 px-2 text-xs transition-colors" :class="operationMode === 'browse' ? 'rounded bg-background font-medium shadow-sm' : 'text-muted-foreground hover:text-foreground'" :disabled="loading" @click="setOperationMode('browse')">{{ t("vector.browse") }}</button>
          <button type="button" class="h-6 px-2 text-xs transition-colors" :class="operationMode === 'search' ? 'rounded bg-background font-medium shadow-sm' : 'text-muted-foreground hover:text-foreground'" :disabled="loading" @click="setOperationMode('search')">{{ t("vector.search") }}</button>
          <button type="button" class="h-6 px-2 text-xs transition-colors" :class="operationMode === 'upsert' ? 'rounded bg-background font-medium shadow-sm' : 'text-muted-foreground hover:text-foreground'" :disabled="loading" @click="setOperationMode('upsert')">{{ t("vector.upsert") }}</button>
          <button type="button" class="h-6 px-2 text-xs transition-colors" :class="operationMode === 'delete' ? 'rounded bg-background font-medium shadow-sm' : 'text-muted-foreground hover:text-foreground'" :disabled="loading" @click="setOperationMode('delete')">{{ t("vector.delete") }}</button>
        </div>
        <Button variant="outline" size="sm" class="h-7 gap-1.5 px-2" :disabled="loading" @click="resetRequest">
          <RotateCcw class="h-3.5 w-3.5" />
          {{ t("vector.reset") }}
        </Button>
        <Button variant="outline" size="sm" class="h-7 gap-1.5 px-2" :disabled="loading" @click="refreshResult">
          <RefreshCcw class="h-3.5 w-3.5" />
          {{ t("vector.refresh") }}
        </Button>
        <Button size="sm" class="h-7 gap-1.5 px-2" :disabled="executeDisabled" @click="runRequest">
          <component :is="operationIcon" class="h-3.5 w-3.5" />
          {{ executeLabel }}
        </Button>
      </div>
    </div>

    <div v-if="selectedObject" class="flex shrink-0 flex-wrap items-center gap-3 border-b px-3 py-2 text-xs">
      <span class="break-all font-mono">{{ selectedObject.id }}</span>
      <Button size="sm" variant="outline" class="h-7" data-object-details @click="actOnObject('details')">{{ t("grid.rowDetails") }}</Button>
      <label class="flex items-center gap-2">
        topK
        <input v-model.number="searchTopK" type="number" min="1" max="1000" class="h-7 w-16 rounded border bg-muted/30 px-2" />
      </label>
      <Button size="sm" class="h-7" :disabled="!canSearchObject" data-near-object @click="actOnObject('search')">
        <Search class="h-3.5 w-3.5" />
        {{ t("vector.nearObject") }}
      </Button>
    </div>
    <div v-if="operationMode === 'search'" class="flex shrink-0 flex-wrap items-center gap-3 border-b px-3 py-2">
      <div class="flex items-center gap-1.5 text-xs text-muted-foreground">
        <span>{{ t("vector.vectorLabel") }}</span>
        <input v-model="searchVector" :disabled="loading" class="h-7 w-80 rounded border bg-muted/30 px-2 font-mono text-xs outline-none focus:border-primary" placeholder="[0.1, 0.2, ...]" spellcheck="false" />
      </div>
      <div class="flex items-center gap-1.5 text-xs text-muted-foreground">
        <span>topK</span>
        <input v-model.number="searchTopK" :disabled="loading" type="number" min="1" max="1000" class="h-7 w-16 rounded border bg-muted/30 px-2 text-xs outline-none focus:border-primary" />
      </div>
      <span v-if="needsExplicitSearchVector" class="text-xs text-amber-600 dark:text-amber-400">{{ t("vector.vectorDimensionRequired") }}</span>
    </div>
    <div class="grid min-h-0 flex-1 grid-rows-[minmax(9rem,15rem)_1fr]">
      <div class="min-h-0 border-b">
        <textarea
          v-model="requestText"
          :readonly="loading"
          class="dbx-editor-font-family h-full w-full resize-none bg-background px-3 py-2 text-xs leading-5 outline-none"
          :aria-label="t('vector.requestEditor')"
          spellcheck="false"
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          @input="markRequestAsCustom"
        />
      </div>
      <div class="min-h-0">
        <ErrorBanner v-if="error" :message="error" copy-mode="label" dismissible @dismiss="error = ''" />
        <div v-else-if="statusMessage" class="border-b bg-emerald-50 px-3 py-1.5 text-xs text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-300">{{ statusMessage }}</div>
        <QueryLoadingState v-if="loading && result.columns.length === 0" class="h-full" label-key="editor.fetching" :elapsed-seconds="elapsedSeconds" show-cancel :cancel-disabled="!executionId || cancelling" :cancelling="cancelling" @cancel="cancelRequest" />
        <DataGrid v-else ref="dataGridRef" class="h-full" :result="result" context="results" :sql="requestText" :connection-id="props.connectionId" :database="props.database" :database-type="props.databaseType" :loading="loading" @reload="refreshResult" />
      </div>
    </div>
  </div>
</template>
