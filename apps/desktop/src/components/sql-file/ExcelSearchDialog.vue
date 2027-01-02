<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { open } from "@tauri-apps/plugin-dialog";
import { ChevronLeft, ChevronRight } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { previewTableImportFile, type TableImportPreview } from "@/lib/backend/api";
import { formatError } from "@/lib/backend/errorUtils";

const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const filePath = ref("");
const sheets = ref<string[]>([]);
const sheet = ref("");
const header = ref(true);
const first = computed(() => (header.value ? 2 : 1));
const start = ref(2);
const requestedStart = ref<number | string>(2);
const windows = [5, 10, 100, 500, 1000];
const size = ref(1000);
const emptyRange = ref(false);
const search = ref("");
const page = ref(0);
const preview = shallowRef<TableImportPreview>();
const busy = ref(false);
const error = ref("");
const matches = computed(() => {
  const rows = preview.value?.rows ?? [];
  const term = search.value.trim().toLowerCase();
  return term ? rows.filter((row) => row.some((value) => value != null && String(value).toLowerCase().includes(term))) : rows;
});
const pageSize = computed(() => Math.max(1, Math.min(50, Math.floor(3000 / (preview.value?.columns.length || 1)))));
const pageRows = computed(() => matches.value.slice(page.value * pageSize.value, (page.value + 1) * pageSize.value));
watch(search, () => {
  page.value = 0;
});
let request = 0;
onBeforeUnmount(() => {
  request++;
});

function jump() {
  const from = Number(requestedStart.value);
  if (from !== start.value && Number.isInteger(from) && from >= first.value && from <= 1048576) void read(from);
  else requestedStart.value = start.value;
}

async function read(from: number, fit = false) {
  if (!filePath.value || !Number.isInteger(from) || from < first.value || from > 1048576) return;
  const id = ++request;
  start.value = from;
  requestedStart.value = from;
  page.value = 0;
  busy.value = true;
  error.value = "";
  emptyRange.value = false;
  preview.value = undefined;
  try {
    // 两端都指定物理行号，避免空行被解析器跳过后，下一段重复读取上段末尾。
    const result = await previewTableImportFile({
      filePath: filePath.value,
      sourceFormat: "excel",
      previewLimit: size.value,
      parseOptions: { sheetName: sheet.value || null, hasHeader: header.value, titleRow: header.value ? 1 : 0, dataStartRow: from, lastDataRow: Math.min(from + size.value - 1, 1048576), trimValues: false, decodeFormulaGuard: false },
    });
    if (id !== request) return;
    sheets.value = result.sheets ?? [];
    if (!sheet.value) sheet.value = sheets.value[0] ?? "";
    preview.value = result;
  } catch (e) {
    if (id !== request) return;
    const message = formatError(e);
    // 旧版工作簿把表尾无数据和无列的空段作为错误返回。其他解析错误仍需展示。
    if (/\.xls$/i.test(filePath.value) && /^Import file has no (?:data rows|columns) in the selected row range$/.test(message)) {
      emptyRange.value = true;
      return;
    }
    // 首次打开按后端给出的单元格预算缩小一次，保留物理起始行。手选范围不自动改动。
    const budget = fit && /Excel preview grid is too large: (\d+) columns across \d+ preview rows exceed the (\d+) cell limit/.exec(message);
    if (budget) {
      const columns = Number(budget[1]);
      const limit = Number(budget[2]);
      const smaller = windows
        .slice()
        .reverse()
        .find((count) => count < size.value && (count + Number(header.value)) * columns <= limit);
      if (smaller) {
        size.value = smaller;
        await read(from);
        return;
      }
    }
    error.value = message;
  } finally {
    if (id === request) busy.value = false;
  }
}

async function chooseFile() {
  const id = request;
  try {
    const path = await open({ multiple: false, directory: false, filters: [{ name: "Excel", extensions: ["xlsx", "xlsm", "xls"] }] });
    if (id !== request || !path) return;
    filePath.value = path;
    sheets.value = [];
    sheet.value = "";
    await read(first.value, true);
  } catch (e) {
    if (id === request) error.value = formatError(e);
  }
}
</script>

<template>
  <Dialog open @update:open="!$event && emit('close')">
    <DialogContent class="flex h-[84vh] flex-col gap-3 sm:max-w-[90vw]">
      <DialogHeader>
        <DialogTitle>{{ t("toolbar.excelSearch") }}</DialogTitle>
        <DialogDescription>{{ t("toolbar.excelRangeHint") }}</DialogDescription>
      </DialogHeader>
      <div class="flex flex-wrap items-center gap-3 text-xs">
        <Button data-open-excel size="sm" variant="outline" @click="chooseFile">{{ t("tableImport.selectFile") }}</Button>
        <span class="max-w-60 truncate font-mono">{{ filePath.split(/[\\/]/).pop() }}</span>
        <label v-if="sheets.length" class="flex items-center gap-1"
          >{{ t("tableImport.sheet") }}
          <select v-model="sheet" data-sheet class="h-7 max-w-64 rounded-md border bg-background px-2" @change="read(first, true)">
            <option v-for="name in sheets" :key="name" :value="name">{{ name }}</option>
          </select>
        </label>
        <label class="flex items-center gap-1"><input v-model="header" type="checkbox" @change="read(first, true)" />{{ t("tableImport.hasHeader") }}</label>
      </div>
      <div v-if="filePath" class="flex flex-wrap items-center gap-2 text-xs">
        <label class="flex items-center gap-1"
          >{{ t("tableImport.rows") }}
          <select v-model.number="size" data-window-size class="h-7 rounded-md border bg-background px-2" @change="read(start)">
            <option v-for="n in windows" :key="n" :value="n">{{ n }}</option>
          </select>
        </label>
        <Button variant="outline" size="icon-sm" :aria-label="t('toolbar.excelPrevious')" :disabled="start <= first || busy" @click="read(Math.max(first, start - size))"><ChevronLeft /></Button>
        <Input v-model="requestedStart" type="number" :min="first" max="1048576" :aria-label="t('tableImport.dataStartRow')" class="h-7 w-28 font-mono" @change="jump()" @keydown.enter.prevent="jump()" />
        <span class="font-mono">– {{ Math.min(start + size - 1, 1048576) }}</span>
        <Button data-next-range variant="outline" size="icon-sm" :aria-label="t('toolbar.excelNext')" :disabled="start + size > 1048576 || busy" @click="read(start + size)"><ChevronRight /></Button>
        <Button variant="outline" size="sm" :disabled="busy" @click="read(start)">{{ t("common.refresh") }}</Button>
        <Input v-model="search" type="search" class="h-7 min-w-32 flex-1" :placeholder="t('grid.filter')" />
        <span v-if="preview">{{ matches.length }} / {{ preview.rows.length }}</span>
      </div>
      <p v-if="error" role="alert" class="text-xs text-destructive">{{ error }}</p>
      <p v-else-if="busy" class="text-sm">{{ t("common.loading") }}</p>
      <p v-else-if="emptyRange || (preview && !matches.length)" class="text-sm">{{ t("common.noResults") }}</p>
      <div v-else-if="preview" :key="page" class="min-h-0 flex-1 overflow-auto rounded-md border select-text">
        <table class="w-full text-left text-xs">
          <thead class="sticky top-0 bg-muted">
            <tr>
              <th v-for="(name, i) in preview.columns" :key="i" class="px-3 py-2 whitespace-nowrap">{{ name }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, i) in pageRows" :key="i" class="border-t hover:bg-muted/40">
              <td v-for="(value, j) in row" :key="j" class="max-w-96 min-w-24 px-3 py-1.5 whitespace-pre-wrap break-words">{{ value }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="matches.length > pageSize" class="flex items-center justify-end gap-2 text-xs">
        <Button variant="outline" size="icon-sm" :disabled="!page" :aria-label="t('toolbar.excelPrevious')" @click="page--"><ChevronLeft /></Button>
        {{ page + 1 }} / {{ Math.ceil(matches.length / pageSize) }}
        <Button variant="outline" size="icon-sm" :disabled="(page + 1) * pageSize >= matches.length" :aria-label="t('toolbar.excelNext')" @click="page++"><ChevronRight /></Button>
      </div>
    </DialogContent>
  </Dialog>
</template>
