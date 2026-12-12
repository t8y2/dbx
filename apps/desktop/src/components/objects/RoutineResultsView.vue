<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { Check, Copy } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import PlDebugResultValue from "@/components/debug/PlDebugResultValue.vue";
import PlDebugCursorValue from "@/components/debug/PlDebugCursorValue.vue";
import { copyToClipboard } from "@/lib/common/clipboard";
import { formatError } from "@/lib/backend/errorUtils";
import type { PlDebugCursorPreview } from "@/lib/backend/pl-debug-tauri";
import { formatRoutineScalar, type RoutinePageReader, type RoutineResultReference, type RoutineRowsReference } from "@/lib/debug/plDebugResults";

interface ResultRow {
  key: string;
  name: string;
  mode: string;
  type?: string | null;
  value?: string | null;
  state?: string;
  error?: unknown;
  resultRef?: RoutineResultReference;
  cursorPreview?: PlDebugCursorPreview;
}
const props = defineProps<{ rows: ResultRow[]; resultOwner: string; readPage?: RoutinePageReader; executionStopped: boolean }>();
const { t } = useI18n();
const selectedKey = ref("");
const copied = ref(false);
const copyError = ref("");
let copyTimer: ReturnType<typeof setTimeout> | undefined;
onBeforeUnmount(() => clearTimeout(copyTimer));
const selected = computed(() => props.rows.find((row) => row.key === selectedKey.value && row.resultRef));
watch(
  () => JSON.stringify([props.resultOwner, props.rows.map((row) => [row.key, row.resultRef])]),
  () => {
    if (!selected.value) selectedKey.value = props.rows.find((row) => row.resultRef)?.key ?? "";
    copied.value = false;
    copyError.value = "";
  },
  { immediate: true },
);
function isRows(reference: RoutineResultReference): reference is RoutineRowsReference {
  return "kind" in reference && reference.kind === "rows";
}
function isUnread(row: ResultRow): boolean {
  return row.state === "pending" || row.state === "unavailable" || row.state === "unknown";
}
function isNull(row: ResultRow): boolean {
  return !["error", "not_open", "partial"].includes(row.state ?? "") && !isUnread(row) && (row.state === "null" || row.value === null);
}
function valueText(row: ResultRow, forClipboard = false): string {
  if (row.cursorPreview) return JSON.stringify(row.cursorPreview);
  if (row.state === "error") return t("plDebug.variables.readError");
  if (row.state === "not_open") return t("plDebug.outcome.cursorNotOpen");
  if (row.state === "partial") return t("plDebug.results.partial");
  if (isUnread(row)) return t("plDebug.variables.unread");
  if (isNull(row)) return forClipboard ? "SQL NULL" : "NULL";
  return row.value === "" ? t("plDebug.variables.emptyString") : forClipboard ? (row.value ?? "") : formatRoutineScalar(row.value);
}
function referenceText(reference: RoutineResultReference): string {
  return isRows(reference) ? t("grid.rowsCount", { count: reference.length }) : `${reference.length.toLocaleString()} ${reference.encoding === "base64" ? "B" : "UTF-16"}`;
}
function rowError(row: ResultRow): unknown {
  return row.error ?? (row.resultRef && "error" in row.resultRef ? row.resultRef.error : undefined);
}
async function copyAll() {
  try {
    await copyToClipboard(props.rows.map((row) => `${[row.name, row.mode, row.type].filter(Boolean).join(" ")} = ${valueText(row, true)}`).join("\n"));
    copied.value = true;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => (copied.value = false), 1500);
  } catch (caught) {
    copyError.value = formatError(caught);
  }
}
</script>

<template>
  <div class="flex min-h-0 flex-col gap-2">
    <div v-if="rows.length && !rows.some((row) => row.resultRef)" class="flex justify-end">
      <Button variant="ghost" size="icon" class="h-7 w-7" :title="t('plDebug.outcome.copyAll')" :aria-label="t('plDebug.outcome.copyAll')" @click="copyAll"><Check v-if="copied" class="h-3.5 w-3.5" /><Copy v-else class="h-3.5 w-3.5" /></Button>
    </div>
    <table v-if="rows.length" class="w-full table-fixed text-xs">
      <colgroup>
        <col class="w-36" />
        <col class="w-20" />
        <col class="w-32" />
        <col />
      </colgroup>
      <thead class="text-left text-muted-foreground">
        <tr>
          <th v-for="column in ['name', 'mode', 'type', 'value']" :key="column" class="px-2 py-1 font-normal">{{ t(`plDebug.outcome.${column}`) }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in rows" :key="row.key" class="border-t align-top" :class="{ 'bg-accent/50': selectedKey === row.key }">
          <td class="break-all px-2 py-2 dbx-editor-font-family">
            <button v-if="row.resultRef" type="button" class="rounded-sm text-left underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-ring" :aria-pressed="selectedKey === row.key" @click="selectedKey = row.key">{{ row.name }}</button><span v-else>{{ row.name }}</span>
          </td>
          <td class="whitespace-nowrap px-2 py-2 dbx-editor-font-family">{{ row.mode }}</td>
          <td class="break-words px-2 py-2 dbx-editor-font-family text-muted-foreground">{{ row.type || "—" }}</td>
          <td class="whitespace-pre-wrap break-all px-2 py-2 dbx-editor-font-family">
            <template v-if="row.resultRef"
              ><span>{{ referenceText(row.resultRef) }}</span
              ><span v-if="!row.resultRef.complete" class="dbx-reading-text ml-2 text-amber-600 dark:text-amber-400">{{ t("plDebug.results.partial") }}</span></template
            >
            <div v-else-if="row.cursorPreview" class="space-y-1 break-normal">
              <p v-if="!row.cursorPreview.complete" class="text-amber-600 dark:text-amber-400">{{ t("plDebug.results.partial") }}</p>
              <div v-if="row.cursorPreview.rows.length" class="max-h-48 overflow-auto rounded border">
                <table class="w-full whitespace-nowrap text-left text-xs" :aria-label="row.name">
                  <thead class="sticky top-0 bg-muted">
                    <tr>
                      <th v-for="(column, index) in row.cursorPreview.columns" :key="index" scope="col" class="border-r px-2 py-1 font-medium last:border-r-0">{{ column }}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="(cells, index) in row.cursorPreview.rows" :key="index" class="border-t">
                      <td v-for="(cell, column) in cells" :key="column" :class="cell === null ? 'text-muted-foreground' : ''" class="border-r px-2 py-1 last:border-r-0">{{ cell === null ? "NULL" : formatRoutineScalar(cell) }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <p v-else-if="row.cursorPreview.complete" class="text-muted-foreground">{{ t("plDebug.outcome.cursorEmpty") }}</p>
            </div>
            <span v-else :class="{ 'text-muted-foreground': isNull(row) }">{{ valueText(row) }}</span>
            <p v-if="rowError(row)" role="alert" class="mt-1 text-destructive">{{ formatError(rowError(row)) }}</p>
          </td>
        </tr>
      </tbody>
    </table>
    <p v-else class="px-2 py-3 text-center text-xs text-muted-foreground">{{ t(executionStopped ? "common.noResults" : "plDebug.outcome.empty") }}</p>
    <section v-if="selected?.resultRef" class="min-w-0 border-t pt-2" :aria-label="selected.name">
      <PlDebugCursorValue v-if="isRows(selected.resultRef) && resultOwner && readPage" :key="`${resultOwner}:${selected.key}`" :result="selected.resultRef" :result-owner="resultOwner" :read-page="readPage" :name="selected.name" auto-open />
      <PlDebugResultValue
        v-else-if="!isRows(selected.resultRef) && resultOwner && readPage"
        :key="`${resultOwner}:${selected.key}`"
        :result="selected.resultRef"
        :result-owner="resultOwner"
        :read-page="readPage"
        :name="selected.name"
        :composite="['EXT', 'RECORD', 'PL/SQL RECORD', 'TABLE', 'PL/SQL TABLE', 'VARRAY', 'OBJECT'].includes((selected.type ?? '').toUpperCase())"
        auto-open
      />
      <p v-else class="px-2 py-1 text-sm text-muted-foreground">{{ t("plDebug.variables.unread") }}</p>
    </section>
    <p v-if="copyError" role="alert" class="text-sm text-destructive">{{ copyError }}</p>
  </div>
</template>
