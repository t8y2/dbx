<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ChevronLeft, ChevronRight, RefreshCw } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { redisExecuteCommand, redisKeyMetadataBatch, type RedisKeyInfo, type RedisKeyMetadata } from "@/lib/backend/api";
import { quoteRedisKeyRaw } from "@/lib/redis/redisCommandPreview";
import { redisBlobDisplayPreview } from "@/lib/redis/redisValuePresentation";

const props = defineProps<{ connectionId: string; db: number; keys: readonly RedisKeyInfo[]; cluster?: boolean; readOnly?: boolean }>();
const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const pageSize = 20;
const page = ref(0);
const pageCount = computed(() => Math.max(1, Math.ceil(props.keys.length / pageSize)));
const pageKeys = computed(() => props.keys.slice(page.value * pageSize, (page.value + 1) * pageSize));
const metadata = shallowRef(new Map<string, RedisKeyMetadata>());
const loading = ref(false);
const error = ref("");
const refresh = ref(0);

const canMeasure = computed(() => !props.cluster && !props.readOnly);
const measuring = ref(false);
const memory = shallowRef<Map<string, number> | null>(null);
const memoryTotal = computed(() => Array.from(memory.value?.values() ?? []).reduce((total, bytes) => total + bytes, 0));
let measurement = 0;

function cancelMeasurement() {
  measurement++;
  measuring.value = false;
  memory.value = null;
}

async function measurePage() {
  if (!canMeasure.value || loading.value || measuring.value) return;
  const run = ++measurement;
  const usage = new Map<string, number>();
  measuring.value = true;
  memory.value = null;
  error.value = "";
  try {
    // 仅按用户请求串行分析当前页；切页、关闭或取消后不再读取下一项。
    for (const key of pageKeys.value) {
      const { value } = await redisExecuteCommand(props.connectionId, props.db, `MEMORY USAGE ${quoteRedisKeyRaw(key.key_raw)}`, false);
      if (measurement !== run) return;
      if (value === null) continue;
      if (!Number.isSafeInteger(value) || value < 0) throw new Error(t("redis.keyMemoryInvalid"));
      usage.set(key.key_raw, value);
    }
    memory.value = usage;
  } catch (e) {
    if (measurement === run) error.value = e instanceof Error ? e.message : String(e);
  } finally {
    if (measurement === run) measuring.value = false;
  }
}

watch(() => props.readOnly, cancelMeasurement);

watch(pageCount, (count) => {
  if (page.value >= count) page.value = count - 1;
});

watch(
  [pageKeys, refresh, () => props.connectionId, () => props.db, () => props.cluster],
  async ([keys], _, onCleanup) => {
    let active = true;
    onCleanup(() => {
      active = false;
      cancelMeasurement();
    });
    metadata.value = new Map();
    error.value = "";
    loading.value = keys.length > 0;
    if (!keys.length) return;
    try {
      const result = await redisKeyMetadataBatch(
        props.connectionId,
        props.db,
        keys.map((key) => key.key_raw),
        true,
      );
      if (active) metadata.value = new Map(result.map((item) => [item.key_raw, item]));
    } catch (e) {
      if (active) error.value = e instanceof Error ? e.message : String(e);
    } finally {
      if (active) loading.value = false;
    }
  },
  { immediate: true },
);

const rows = computed(() => {
  const items = pageKeys.value.map((key) => {
    const item = metadata.value.get(key.key_raw);
    const preview = item?.string_preview;
    return {
      key,
      type: item?.key_type ?? key.key_type,
      value: preview ? redisBlobDisplayPreview(preview).replace(/\r\n?|\n/g, " ↵ ") : undefined,
      ttl: item?.ttl,
      bytes: memory.value?.get(key.key_raw),
    };
  });
  return memory.value ? items.sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1)) : items;
});
</script>

<template>
  <Dialog open @update:open="(value) => !value && emit('close')">
    <DialogContent class="flex max-h-[85vh] flex-col gap-3 sm:max-w-4xl">
      <DialogHeader>
        <DialogTitle>{{ t("redis.keyGrid") }}</DialogTitle>
        <DialogDescription>{{ t("redis.keyGridHint") }}</DialogDescription>
      </DialogHeader>
      <div v-if="canMeasure" class="flex flex-wrap items-center gap-2 text-xs">
        <Button variant="outline" size="sm" :disabled="loading || !pageKeys.length" @click="measuring ? cancelMeasurement() : measurePage()">{{ measuring ? t("common.cancel") : t("redis.measurePageMemory") }}</Button>
        <span v-if="memory" role="status" class="text-muted-foreground">{{ t("redis.keyMemoryTotal", { count: memory.size, bytes: memoryTotal.toLocaleString() }) }}</span>
      </div>
      <p v-if="error" role="alert" class="break-words text-xs text-destructive">{{ error }}</p>
      <div :key="page" class="min-h-0 overflow-auto rounded-md border" :aria-busy="loading">
        <table class="w-full table-fixed text-left text-xs" :class="memory ? 'min-w-[680px]' : 'min-w-[540px]'">
          <thead class="sticky top-0 bg-muted text-muted-foreground">
            <tr>
              <th class="w-[30%] px-3 py-2">{{ t("redis.searchByKey") }}</th>
              <th class="w-24 px-2 py-2">{{ t("grid.columnType") }}</th>
              <th class="px-2 py-2">{{ t("redis.searchByValue") }}</th>
              <th v-if="memory" class="w-32 px-2 py-2 text-right" aria-sort="descending">{{ t("redis.keyMemoryBytes") }} ↓</th>
              <th class="w-28 px-3 py-2 text-right">{{ t("redis.expiryTtl") }}</th>
            </tr>
          </thead>
          <tbody class="divide-y">
            <tr v-for="row in rows" :key="row.key.key_raw" class="hover:bg-muted/50">
              <td class="truncate px-3 py-2 font-mono" :title="row.key.key_display">{{ row.key.key_display }}</td>
              <td class="truncate px-2 py-2 text-muted-foreground">{{ row.type }}</td>
              <td class="truncate whitespace-pre px-2 py-2 font-mono" :title="row.value">
                <span v-if="row.value === undefined" class="text-muted-foreground">{{ loading ? "…" : "—" }}</span>
                <span v-else-if="row.value === ''" class="italic text-muted-foreground">{{ t("grid.emptyStringValue") }}</span>
                <template v-else>{{ row.value }}</template>
              </td>
              <td v-if="memory" class="px-2 py-2 text-right tabular-nums">{{ row.bytes?.toLocaleString() ?? "—" }}</td>
              <td class="truncate px-3 py-2 text-right tabular-nums">{{ row.type === "none" ? t("redis.expired") : row.ttl === -1 ? t("redis.noExpiry") : row.ttl === undefined || row.ttl < 0 ? "—" : row.ttl }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="flex items-center gap-2 text-xs">
        <Button variant="ghost" size="sm" :disabled="loading" @click="refresh++"> <RefreshCw class="size-3.5" :class="{ 'animate-spin': loading }" /> {{ t("common.refresh") }} </Button>
        <span class="ml-auto text-muted-foreground">{{ t("redis.fetchAllProgressUnknown", { loaded: keys.length }) }}</span>
        <Button variant="outline" size="icon" class="size-7" :aria-label="t('settings.shortcutGoToPreviousPage')" :disabled="page === 0" @click="page--"><ChevronLeft class="size-4" /></Button>
        <span class="tabular-nums">{{ page + 1 }} / {{ pageCount }}</span>
        <Button variant="outline" size="icon" class="size-7" :aria-label="t('settings.shortcutGoToNextPage')" :disabled="page + 1 >= pageCount" @click="page++"><ChevronRight class="size-4" /></Button>
      </div>
    </DialogContent>
  </Dialog>
</template>
