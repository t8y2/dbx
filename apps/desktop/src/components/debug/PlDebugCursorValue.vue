<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Eye } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import PlDebugResultValue from "@/components/debug/PlDebugResultValue.vue";
import { formatError } from "@/lib/backend/errorUtils";
import { useSettingsStore } from "@/stores/settingsStore";
import type { PlDebugResultReference } from "@/lib/backend/pl-debug-tauri";
import { formatRoutineScalar, type RoutinePageReader, type RoutineRowsReference } from "@/lib/debug/plDebugResults";

interface Cell {
  state: string;
  value?: string;
  error?: string;
  resultRef?: PlDebugResultReference;
}
interface Page {
  offset: number;
  nextOffset: number;
  eof: boolean;
  rows: Cell[][];
}

const props = defineProps<{
  result: RoutineRowsReference;
  resultOwner: string;
  readPage: RoutinePageReader;
  name?: string;
  autoOpen?: boolean;
}>();
const { t } = useI18n();
const settings = useSettingsStore();
const tableStyle = computed(() => ({ fontSize: `${settings.editorSettings.tableFontSize}px` }));
const pages = ref<Record<number, Page>>({});
const positions = ref([0]);
const position = ref(0);
const opened = ref(false);
const busy = ref(false);
const error = ref<string | null>(null);
let revision = 0;
const identity = computed(() => JSON.stringify([props.resultOwner, props.result, props.autoOpen]));
const current = computed(() => pages.value[positions.value[position.value]!]);
const captureError = computed(() => (props.result.error ? [props.result.error, props.result.errorPath, props.result.sqlState, props.result.vendorCode].filter((value) => value !== undefined && value !== "").join(" · ") : ""));
const confirmedEmpty = computed(() => props.result.complete && !props.result.truncated && props.result.state === "available" && !captureError.value && !props.result.cursorReleaseState && !props.result.locatorReleaseState && !props.result.connectionSafety);
watch(
  identity,
  () => {
    revision++;
    pages.value = {};
    positions.value = [0];
    position.value = 0;
    opened.value = false;
    busy.value = false;
    error.value = null;
    if (props.autoOpen) void show();
  },
  { immediate: true },
);
onBeforeUnmount(() => revision++);

function validCell(value: unknown): value is Cell {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const cell = value as Record<string, unknown>;
  if (typeof cell.state !== "string" || (cell.value !== undefined && typeof cell.value !== "string") || (cell.error !== undefined && typeof cell.error !== "string")) return false;
  if (cell.resultRef === undefined) return true;
  if (!cell.resultRef || typeof cell.resultRef !== "object" || Array.isArray(cell.resultRef)) return false;
  const reference = cell.resultRef as Record<string, unknown>;
  return (
    reference.generation === props.result.generation &&
    typeof reference.resultId === "string" &&
    (reference.encoding === "utf16" || reference.encoding === "base64") &&
    Number.isSafeInteger(reference.length) &&
    Number(reference.length) >= 0 &&
    (reference.lengthUnit === "utf16" || reference.lengthUnit === "bytes") &&
    typeof reference.complete === "boolean" &&
    typeof reference.truncated === "boolean" &&
    (reference.state === "available" || reference.state === "partial")
  );
}

async function show(next = false) {
  if (busy.value || !props.resultOwner) return;
  const offset = next ? current.value?.nextOffset : positions.value[position.value];
  if (offset === undefined) return;
  const version = revision;
  const result = props.result;
  busy.value = true;
  opened.value = true;
  error.value = null;
  try {
    let page = pages.value[offset];
    if (!page) {
      const response = await props.readPage({ generation: result.generation, resultId: result.resultId, offset, limit: 100 });
      if (version !== revision) return;
      if (
        Array.isArray(response) ||
        response.kind !== "rows" ||
        response.generation !== result.generation ||
        response.resultId !== result.resultId ||
        response.length !== result.length ||
        response.lengthUnit !== "rows" ||
        response.complete !== result.complete ||
        response.truncated !== result.truncated ||
        response.state !== result.state ||
        JSON.stringify(response.columns) !== JSON.stringify(result.columns) ||
        response.offset !== offset ||
        !Number.isSafeInteger(response.nextOffset) ||
        Number(response.nextOffset) < offset ||
        Number(response.nextOffset) > result.length ||
        Number(response.nextOffset) - offset > 100 ||
        response.eof !== (response.nextOffset === result.length) ||
        (response.nextOffset === offset && offset < result.length) ||
        !Array.isArray(response.rows) ||
        response.rows.length !== Number(response.nextOffset) - offset ||
        !response.rows.every((row) => Array.isArray(row) && row.length === result.columns.length && row.every(validCell))
      )
        throw new Error(t("plDebug.variables.readError"));
      page = { offset, nextOffset: Number(response.nextOffset), eof: response.eof === true, rows: response.rows as Cell[][] };
      pages.value = { ...pages.value, [offset]: page };
    }
    if (next) {
      positions.value = [...positions.value.slice(0, position.value + 1), offset];
      position.value++;
    }
  } catch (caught) {
    if (version === revision) error.value = formatError(caught);
  } finally {
    if (version === revision) busy.value = false;
  }
}
</script>

<template>
  <div class="min-w-0 space-y-2 text-xs">
    <div class="flex flex-wrap items-center gap-2">
      <span v-if="autoOpen && name" class="dbx-editor-font-family font-medium">{{ name }}</span>
      <span class="text-muted-foreground">{{ t("grid.rowsCount", { count: result.length }) }}</span>
      <span v-if="!result.complete" class="text-amber-600 dark:text-amber-400">{{ t("plDebug.results.partial") }}</span>
      <Button v-if="!opened && !autoOpen" size="icon" variant="ghost" class="ml-auto h-7 w-7" :disabled="busy || !resultOwner" :title="t('plDebug.results.open')" :aria-label="t('plDebug.results.open')" @click="show()"><Eye class="h-3.5 w-3.5" /></Button>
      <span v-if="busy" role="status">{{ t("common.loading") }}</span>
    </div>
    <p v-if="captureError" role="alert" class="text-destructive">{{ captureError }}</p>
    <p v-if="result.truncated" role="status" class="text-amber-600 dark:text-amber-400">{{ t("plDebug.results.partial") }}</p>
    <p v-if="result.cursorReleaseState === 'unknown'" role="status" class="text-amber-600 dark:text-amber-400">{{ t("plDebug.recovery.release.unknown") }}</p>
    <template v-if="opened">
      <div v-if="current" class="max-h-72 overflow-auto">
        <table class="dbx-data-grid-value-font w-full text-left" :style="tableStyle">
          <thead>
            <tr>
              <th v-for="(column, index) in result.columns" :key="index" class="px-2 py-1 font-medium" :title="column.typeName">{{ column.name }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, rowIndex) in current.rows" :key="current.offset + rowIndex" class="border-t">
              <td v-for="(cell, columnIndex) in row" :key="columnIndex" class="px-2 py-1 align-top">
                <PlDebugResultValue v-if="cell.resultRef" :result="cell.resultRef" :result-owner="resultOwner" :read-page="readPage" :name="result.columns[columnIndex]?.name ?? ''" />
                <span v-else-if="cell.state === 'null'" class="text-muted-foreground">{{ formatRoutineScalar(null) }}</span>
                <span v-else-if="cell.state === 'value'">{{ formatRoutineScalar(cell.value) }}</span>
                <span v-else class="text-destructive">{{ cell.error || t("plDebug.variables.unread") }}</span>
              </td>
            </tr>
          </tbody>
        </table>
        <p v-if="current.rows.length === 0 && confirmedEmpty" class="px-2 py-2 text-sm text-muted-foreground">{{ t("common.noResults") }}</p>
      </div>
      <div class="flex items-center gap-2">
        <Button
          v-if="position > 0"
          size="sm"
          variant="outline"
          :disabled="busy"
          @click="
            position--;
            error = null;
          "
          >{{ t("plDebug.results.previous") }}</Button
        >
        <Button v-if="current && !current.eof" size="sm" variant="outline" :disabled="busy" @click="show(true)">{{ t("plDebug.results.next") }}</Button>
        <Button v-if="error && !current" size="sm" variant="outline" :disabled="busy" @click="show()">{{ t("common.retry") }}</Button>
      </div>
    </template>
    <p v-if="error" role="alert" class="text-destructive">{{ error }}</p>
  </div>
</template>
