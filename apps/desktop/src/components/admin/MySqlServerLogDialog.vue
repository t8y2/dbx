<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useConnectionStore } from "@/stores/connectionStore";
import { useToast } from "@/composables/useToast";
import { executeQuery } from "@/lib/backend/api";
import { isConnectionTimeoutErrorMessage, isQueryTimeoutErrorMessage } from "@/lib/sql/queryError";
import { formatError } from "@/lib/backend/errorUtils";
import { copyToClipboard } from "@/lib/common/clipboard";
import { buildHighlightSegments } from "@/lib/sidebar/sidebarSearchHighlight";

const props = defineProps<{ connectionId: string; connectionName: string; clientSessionId: string }>();
const emit = defineEmits<{ close: [] }>();
const { t, locale } = useI18n();
const { toast } = useToast();
const store = useConnectionStore();
const rows = ref<{ priority: string; line: string }[]>([]);
const search = ref("");
const priority = ref("");
const duration = (value: number, unit: string) => new Intl.NumberFormat(locale.value, { style: "unit", unit, unitDisplay: "long" }).format(value);
const windows = computed(() => [
  { value: "", label: t("objects.all") },
  { value: "5 MINUTE", label: duration(5, "minute") },
  { value: "1 HOUR", label: duration(1, "hour") },
  { value: "1 DAY", label: duration(1, "day") },
]);
const period = ref("");
const auto = ref(false);
const busy = ref(false);
const error = ref("");
let request = 0;

const visible = computed(() => {
  const term = search.value.trim();
  const pattern = term ? new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu") : null;
  return rows.value.flatMap(({ priority: level, line }) => {
    if (priority.value && level !== priority.value) return [];
    const ranges = pattern ? Array.from(line.matchAll(pattern), (match): [number, number] => [match.index, match.index + match[0].length]) : [];
    if (pattern && !ranges.length) return [];
    return [{ line, parts: pattern ? buildHighlightSegments(line, ranges) : null }];
  });
});

async function refresh(passive = false) {
  const id = ++request;
  const connectionId = props.connectionId;
  const range = windows.value.find((item) => item.value === period.value)?.value;
  // 仅拼接固定的时间窗口。搜索词和级别只在本地过滤已读取的日志。
  const where = range ? ` WHERE LOGGED >= CURRENT_TIMESTAMP - INTERVAL ${range}` : "";
  const sql = `SELECT CAST(LOGGED AS CHAR), PRIO, ERROR_CODE, SUBSYSTEM, DATA FROM performance_schema.error_log${where} ORDER BY LOGGED DESC LIMIT 200`;
  busy.value = true;
  error.value = "";
  try {
    await store.ensureConnected(connectionId, { skipIfClosedByUser: true, passive });
    if (request !== id) return;
    const result = await executeQuery(connectionId, "", sql, undefined, undefined, { maxRows: 200, clientSessionId: props.clientSessionId });
    if (request !== id) return;
    rows.value = result.rows.map((row) => ({ priority: String(row[1]), line: row.join("\t") }));
  } catch (e) {
    if (request !== id) return;
    const message = formatError(e);
    const transient = isConnectionTimeoutErrorMessage(message) || isQueryTimeoutErrorMessage(message) || /ECONNRESET|network error|network request failed|connection reset|failed to fetch|网络错误|连接超时|查询超时/i.test(message);
    // 仅瞬时轮询失败保留当前快照。权限、版本或其他未知错误停止轮询。
    if (!passive || !transient) {
      rows.value = [];
      auto.value = false;
    }
    error.value = message;
  } finally {
    if (request === id) busy.value = false;
  }
}

watch(
  [() => props.connectionId, period],
  (_, __, onCleanup) => {
    rows.value = [];
    onCleanup(() => {
      request++;
    });
    void refresh();
  },
  { immediate: true },
);

watch(auto, (enabled, _, onCleanup) => {
  if (!enabled) return;
  const timer = setInterval(() => {
    if (!document.hidden && !busy.value) void refresh(true);
  }, 5000);
  onCleanup(() => clearInterval(timer));
});

async function copy() {
  try {
    await copyToClipboard(visible.value.map(({ line }) => line).join("\n"));
    toast(t("grid.copied"));
  } catch (e) {
    toast(t("grid.copyFailed", { message: formatError(e) }));
  }
}
</script>

<template>
  <Dialog open @update:open="!$event && emit('close')">
    <DialogContent class="flex h-[80vh] flex-col gap-3 sm:max-w-[90vw]">
      <DialogHeader>
        <DialogTitle>{{ t("serverDashboard.errorLog") }} · {{ connectionName }}</DialogTitle>
        <DialogDescription>{{ t("serverDashboard.errorLogHint") }}</DialogDescription>
      </DialogHeader>
      <div class="flex flex-wrap items-center gap-2 text-xs">
        <label class="flex items-center gap-1"
          >{{ t("serverDashboard.logWindow") }}
          <select v-model="period" class="h-7 rounded-md border bg-background px-2">
            <option v-for="item in windows" :key="item.value" :value="item.value">{{ item.label }}</option>
          </select>
        </label>
        <label class="flex items-center gap-1"
          >{{ t("serverDashboard.logLevel") }}
          <select v-model="priority" class="h-7 rounded-md border bg-background px-2">
            <option value="">{{ t("objects.all") }}</option>
            <option v-for="level in ['Error', 'Warning', 'Note', 'System']" :key="level" :value="level">{{ t(`serverDashboard.log${level}`) }}</option>
          </select>
        </label>
        <Input v-model="search" type="search" :placeholder="t('grid.filter')" class="h-7 min-w-32 flex-1" />
        <span>{{ visible.length }} / {{ rows.length }}</span>
        <label class="flex items-center gap-1"><input v-model="auto" type="checkbox" />{{ t("serverDashboard.autoRefresh") }} · {{ duration(5, "second") }}</label>
        <Button variant="outline" size="sm" :disabled="busy" @click="refresh()">{{ t("grid.refresh") }}</Button>
        <Button data-copy-log size="sm" :disabled="!visible.length" @click="copy">{{ t("common.copy") }}</Button>
      </div>
      <p v-if="error" role="alert" class="text-xs text-destructive">{{ error }}</p>
      <p v-if="!error && !visible.length" class="text-sm text-muted-foreground">{{ t(busy ? "common.loading" : "common.noResults") }}</p>
      <div v-if="visible.length" class="min-h-0 flex-1 overflow-auto rounded-md border text-xs select-text">
        <pre
          v-for="(row, index) in visible"
          :key="index"
          class="border-b p-2 font-mono leading-5 whitespace-pre-wrap break-all last:border-0"
        ><template v-if="row.parts"><template v-for="(part, i) in row.parts" :key="i"><mark v-if="part.matched">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template></template><template v-else>{{ row.line }}</template></pre>
      </div>
    </DialogContent>
  </Dialog>
</template>
