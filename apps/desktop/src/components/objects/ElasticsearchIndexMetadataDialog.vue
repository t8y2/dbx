<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Clipboard, Loader2, RefreshCw } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { connectionIsEffectivelyReadOnly } from "@/lib/database/readOnlyWriteAccess";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import RedisJsonEditor from "@/components/redis/RedisJsonEditor.vue";
import { useToast } from "@/composables/useToast";
import { isElasticsearchIndexRequestName } from "@/lib/sidebar/elasticsearchIndexActions";
import { copyToClipboard } from "@/lib/common/clipboard";
import * as api from "@/lib/backend/api";
import { translateBackendError } from "@/i18n/backend-errors";
import type { ElasticsearchIndexMetadataKind } from "@/lib/backend/tauri";

const props = defineProps<{
  open: boolean;
  connectionId: string;
  index: string;
  kind: ElasticsearchIndexMetadataKind;
}>();

const emit = defineEmits<{
  "update:open": [value: boolean];
}>();

const { t } = useI18n();
const { toast } = useToast();

const content = ref("");
const loading = ref(false);
const error = ref("");

const titleKey: Record<ElasticsearchIndexMetadataKind, string> = {
  mapping: "contextMenu.elasticsearchViewMapping",
  settings: "contextMenu.elasticsearchViewSettings",
  stats: "contextMenu.elasticsearchViewStats",
};

const dialogTitle = computed(() => `${t(titleKey[props.kind])} - ${props.index}`);

const connectionStore = useConnectionStore();
const queryStore = useQueryStore();
const fieldTypes = ["keyword", "text", "integer", "long", "float", "double", "boolean", "date", "ip", "geo_point", "object", "nested"];
const fieldName = ref("");
const fieldType = ref("keyword");
const mappingFields = shallowRef<Set<string> | null>(null);
// Elasticsearch parses index.number_of_replicas as a non-negative Java int.
const MAX_REPLICA_COUNT = 2_147_483_647;
const currentReplicas = ref<number>();
const replicas = ref<number | string>("");
const name = computed(() => fieldName.value.trim());
const duplicate = computed(() => mappingFields.value?.has(name.value));
const canPrepareRequest = computed(() => {
  if (!props.open || loading.value || !connectionStore.connectedIds.has(props.connectionId)) return false;
  const config = connectionStore.getConfig(props.connectionId);
  return config?.db_type === "elasticsearch" && !connectionIsEffectivelyReadOnly(config);
});
const canPrepareField = computed(() => !!mappingFields.value && canPrepareRequest.value);
const canPrepareReplicas = computed(() => currentReplicas.value !== undefined && canPrepareRequest.value);
const validReplicas = computed(() => isReplicaCount(replicas.value) && replicas.value !== currentReplicas.value);

function isReplicaCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_REPLICA_COUNT;
}
const validField = computed(() => /^[\p{L}\p{N}][\p{L}\p{M}\p{N}_-]*$/u.test(name.value) && !duplicate.value);

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isTypelessMappingOption(key: string, value: unknown): boolean {
  switch (key) {
    case "dynamic":
    case "subobjects":
      return typeof value === "boolean" || typeof value === "string";
    case "date_detection":
    case "enabled":
    case "numeric_detection":
      return typeof value === "boolean";
    case "dynamic_date_formats":
    case "dynamic_templates":
      return Array.isArray(value);
    case "_data_stream_timestamp":
    case "_field_names":
    case "_meta":
    case "_routing":
    case "_size":
    case "_source":
      return isObject(value);
    default:
      return false;
  }
}

function mappedFields(metadata: Record<string, unknown>, index: string): Set<string> | null {
  // Only offer a request for a single concrete index with a typeless mapping.
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u.test(index) || Object.keys(metadata).length !== 1) return null;
  const entry = metadata[index];
  if (!isObject(entry) || !isObject(entry.mappings)) return null;
  const { properties, runtime, ...options } = entry.mappings;
  if ((properties !== undefined && !isObject(properties)) || (runtime !== undefined && !isObject(runtime))) return null;
  // An index with no fields can still have root options and metadata.
  // Check their shapes so a legacy type such as "dynamic" is still rejected.
  if (!properties && !runtime && Object.entries(options).some(([key, value]) => !isTypelessMappingOption(key, value))) return null;
  return new Set([...Object.keys(properties ?? {}), ...Object.keys(runtime ?? {})]);
}

function fixedReplicaCount(metadata: Record<string, unknown>, index: string): number | undefined {
  // 别名或聚合模式可能指向多个索引，只为返回名称完全一致的单个索引生成请求。
  if (!isElasticsearchIndexRequestName(index) || Object.keys(metadata).length !== 1) return;
  const entry = metadata[index];
  if (!isObject(entry) || !isObject(entry.settings) || !isObject(entry.settings.index)) return;
  const { auto_expand_replicas: auto, number_of_replicas: count } = entry.settings.index;
  if (auto !== undefined && auto !== false && auto !== "false") return;
  if (typeof count !== "number" && !(typeof count === "string" && /^\d+$/.test(count))) return;
  const value = Number(count);
  return isReplicaCount(value) ? value : undefined;
}

function openRequest(path: string, body: Record<string, unknown>) {
  queryStore.createTab(props.connectionId, "default", path, "query", undefined, `${path}\n${JSON.stringify(body, null, 2)}`, undefined, { forceNew: true });
  onClose();
}

function prepareField() {
  if (!canPrepareField.value || !validField.value) return;
  openRequest(`PUT /${props.index}/_mapping`, { properties: { [name.value]: { type: fieldType.value } } });
}

function prepareReplicas() {
  if (!canPrepareReplicas.value || !validReplicas.value) return;
  openRequest(`PUT /${props.index}/_settings`, { index: { number_of_replicas: replicas.value } });
}

let loadVersion = 0;
async function load() {
  const version = ++loadVersion;
  mappingFields.value = null;
  currentReplicas.value = undefined;
  replicas.value = "";
  error.value = "";
  loading.value = true;
  try {
    const metadata = await api.elasticsearchGetIndexMetadata(props.connectionId, props.index, props.kind);
    if (version !== loadVersion) return;
    content.value = JSON.stringify(metadata, null, 2);
    if (props.kind === "mapping") mappingFields.value = mappedFields(metadata, props.index);
    if (props.kind === "settings") {
      currentReplicas.value = fixedReplicaCount(metadata, props.index);
      replicas.value = currentReplicas.value ?? "";
    }
  } catch (e: any) {
    if (version !== loadVersion) return;
    content.value = "";
    error.value = translateBackendError(t, e);
  } finally {
    if (version === loadVersion) loading.value = false;
  }
}

// Reload on open, and when the menu reopens the dialog for a different endpoint
// of the same index (mapping → settings) without an intervening close.
watch(
  () => [props.open, props.connectionId, props.index, props.kind] as const,
  ([open]) => {
    if (!open) {
      loadVersion++;
      return;
    }
    fieldName.value = "";
    fieldType.value = "keyword";
    content.value = "";
    void load();
  },
  { immediate: true },
);

async function copyContent() {
  if (!content.value) return;
  try {
    await copyToClipboard(content.value);
    toast(t("connection.copied"), 2000);
  } catch (e: any) {
    toast(t("grid.copyFailed", { message: e?.message || String(e) }), 5000);
  }
}

function onClose() {
  emit("update:open", false);
}
</script>

<template>
  <Dialog :open="props.open" @update:open="onClose">
    <DialogContent class="sm:max-w-190">
      <DialogHeader>
        <!-- Index names can be long enough to truncate; the title attribute keeps the full name reachable. -->
        <DialogTitle class="truncate" :title="dialogTitle">{{ dialogTitle }}</DialogTitle>
      </DialogHeader>
      <!--
        The frame keeps a definite height on purpose. The editor chain below it
        is sized in percentages, and a percentage height against a min-height-only
        parent collapses to auto — CodeMirror would then grow past the frame and
        a long mapping would be clipped with no scrollbar.
      -->
      <div class="flex h-[60vh] min-h-80 flex-col overflow-hidden rounded border">
        <div v-if="loading" class="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
          <Loader2 class="h-4 w-4 animate-spin" />
          <span>{{ t("common.loading") }}</span>
        </div>
        <div v-else-if="error" class="flex flex-1 flex-col items-center justify-center gap-3 p-4 text-sm">
          <p class="text-center break-all text-destructive">{{ error }}</p>
          <Button variant="outline" size="sm" @click="load">
            <RefreshCw />
            {{ t("common.retry") }}
          </Button>
        </div>
        <RedisJsonEditor v-else :model-value="content" read-only word-wrap :line-numbers="false" presentation="viewer" class="min-h-0 flex-1" />
        <form v-if="canPrepareField" class="shrink-0 space-y-1.5 border-t p-3" @submit.prevent="prepareField">
          <div class="flex flex-wrap items-center gap-2">
            <label class="text-sm font-medium" for="es-new-field">{{ t("structureEditor.addColumn") }}</label>
            <Input id="es-new-field" v-model="fieldName" class="h-8 min-w-28 flex-1" :placeholder="t('structureEditor.columnName')" :aria-invalid="Boolean(name && !validField)" />
            <Select v-model="fieldType">
              <SelectTrigger class="h-8 w-32" :aria-label="t('grid.columnType')"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem v-for="type in fieldTypes" :key="type" :value="type">{{ type }}</SelectItem>
              </SelectContent>
            </Select>
            <Button size="sm" type="submit" :disabled="!validField">{{ t("contextMenu.openInSqlEditor") }}</Button>
          </div>
          <p class="text-xs" :class="name && !validField ? 'text-destructive' : 'text-muted-foreground'" aria-live="polite">
            {{ t(duplicate ? "contextMenu.elasticsearchFieldExists" : "contextMenu.elasticsearchNewFieldHint") }}
          </p>
        </form>
        <form v-else-if="canPrepareReplicas" class="shrink-0 space-y-1.5 border-t p-3" @submit.prevent="prepareReplicas">
          <div class="flex flex-wrap items-center gap-2">
            <label class="text-sm font-medium" for="es-replicas">{{ t("contextMenu.elasticsearchReplicas") }}</label>
            <Input id="es-replicas" v-model.number="replicas" class="h-8 min-w-20 flex-1" type="number" required min="0" :max="MAX_REPLICA_COUNT" step="1" />
            <Button size="sm" type="submit" :disabled="!validReplicas">{{ t("contextMenu.openInSqlEditor") }}</Button>
          </div>
          <p class="text-xs text-muted-foreground">{{ t("contextMenu.elasticsearchReplicaDraftHint") }}</p>
        </form>
      </div>
      <DialogFooter>
        <Button variant="outline" @click="onClose">{{ t("common.close") }}</Button>
        <Button variant="outline" :disabled="loading" @click="load">
          <RefreshCw class="h-4 w-4" />
          {{ t("grid.refresh") }}
        </Button>
        <Button variant="outline" :disabled="!content" @click="copyContent">
          <Clipboard class="h-4 w-4" />
          {{ t("common.copy") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
