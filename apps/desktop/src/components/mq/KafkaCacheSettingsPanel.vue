<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { RefreshCw, Trash2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { mqKafkaCacheClear, mqKafkaCacheStats, mqKafkaCacheUpdateConfig } from "@/lib/backend/api";
import { formatError } from "@/lib/backend/errorUtils";
import { formatKafkaBytes } from "@/lib/mq/kafkaScanUtils";
import type { KafkaCacheStats } from "@/types/mq";

const DEFAULT_MAX_ENTRIES = 200_000;
const DEFAULT_MAX_BYTES_MIB = 50;

const props = withDefaults(
  defineProps<{
    active?: boolean;
  }>(),
  {
    active: true,
  },
);

const { t } = useI18n();

const stats = ref<KafkaCacheStats>();
const loading = ref(false);
const saving = ref(false);
const clearing = ref(false);
const error = ref("");
const notice = ref("");

const enabled = ref(false);
const maxEntries = ref(DEFAULT_MAX_ENTRIES);
const maxBytesMiB = ref(DEFAULT_MAX_BYTES_MIB);

const hitRate = computed(() => {
  const s = stats.value;
  if (!s) return "—";
  const total = s.totalHits + s.totalFetches;
  if (total <= 0) return "—";
  return `${((s.totalHits / total) * 100).toFixed(1)}%`;
});

async function loadStats() {
  loading.value = true;
  error.value = "";
  try {
    const res = await mqKafkaCacheStats();
    stats.value = res;
    enabled.value = res.enabled;
    maxEntries.value = res.maxEntries;
    maxBytesMiB.value = Math.max(1, Math.round(res.maxBytes / (1024 * 1024)));
  } catch (cause: unknown) {
    error.value = formatError(cause);
  } finally {
    loading.value = false;
  }
}

async function saveConfig() {
  saving.value = true;
  error.value = "";
  notice.value = "";
  try {
    const entries = Math.max(1, Math.trunc(Number(maxEntries.value) || DEFAULT_MAX_ENTRIES));
    const mib = Math.max(1, Math.trunc(Number(maxBytesMiB.value) || DEFAULT_MAX_BYTES_MIB));
    const res = await mqKafkaCacheUpdateConfig({
      enabled: enabled.value,
      maxEntries: entries,
      maxBytes: mib * 1024 * 1024,
    });
    stats.value = res;
    maxEntries.value = res.maxEntries;
    maxBytesMiB.value = Math.max(1, Math.round(res.maxBytes / (1024 * 1024)));
    notice.value = t("mqMessages.kafkaCacheSaved");
  } catch (cause: unknown) {
    error.value = formatError(cause);
  } finally {
    saving.value = false;
  }
}

async function clearCache() {
  clearing.value = true;
  error.value = "";
  notice.value = "";
  try {
    const res = await mqKafkaCacheClear();
    notice.value = t("mqMessages.kafkaCacheCleared", { freed: formatKafkaBytes(res.freedBytes) });
    await loadStats();
  } catch (cause: unknown) {
    error.value = formatError(cause);
  } finally {
    clearing.value = false;
  }
}

watch(
  () => props.active,
  (isActive) => {
    if (isActive) {
      void loadStats();
    }
  },
  { immediate: true },
);
</script>

<template>
  <section class="kafka-cache-settings" data-testid="kafka-cache-settings">
    <div class="cache-card">
      <div class="cache-header">
        <div>
          <h4>{{ t("mqMessages.kafkaCacheTitle") }}</h4>
          <p>{{ t("mqMessages.kafkaCacheDesc") }}</p>
        </div>
        <Button type="button" variant="outline" size="sm" :disabled="loading" @click="loadStats">
          <RefreshCw class="mr-1.5 h-3.5 w-3.5" />
          {{ t("common.refresh") }}
        </Button>
      </div>

      <p v-if="error" role="alert" class="break-words text-sm text-destructive">{{ error }}</p>
      <p v-if="notice" role="status" class="break-words text-xs text-primary">{{ notice }}</p>

      <div v-if="stats" class="grid grid-cols-2 gap-2 rounded-md border p-3 text-xs sm:grid-cols-3">
        <div>
          <div class="text-muted-foreground">{{ t("mqMessages.kafkaCacheEntries") }}</div>
          <div class="font-mono font-semibold">{{ stats.totalEntries.toLocaleString() }} / {{ stats.maxEntries.toLocaleString() }}</div>
        </div>
        <div>
          <div class="text-muted-foreground">{{ t("mqMessages.kafkaCacheLogicalBytes") }}</div>
          <div class="font-mono font-semibold">{{ formatKafkaBytes(stats.totalBytes) }} / {{ formatKafkaBytes(stats.maxBytes) }}</div>
        </div>
        <div>
          <div class="text-muted-foreground">{{ t("mqMessages.kafkaCachePhysicalBytes") }}</div>
          <div class="font-mono font-semibold">{{ formatKafkaBytes(stats.physicalBytes) }}</div>
        </div>
        <div>
          <div class="text-muted-foreground">{{ t("mqMessages.kafkaCacheHitRate") }}</div>
          <div class="font-mono font-semibold">{{ hitRate }} ({{ stats.totalHits.toLocaleString() }})</div>
        </div>
        <div>
          <div class="text-muted-foreground">{{ t("mqMessages.kafkaCacheEvicted") }}</div>
          <div class="font-mono font-semibold">{{ stats.totalEvicted.toLocaleString() }}</div>
        </div>
        <div>
          <div class="text-muted-foreground">{{ t("mqMessages.kafkaCacheTopics") }}</div>
          <div class="font-mono font-semibold">{{ stats.topicCount.toLocaleString() }}</div>
        </div>
      </div>
      <p v-else-if="loading" class="text-xs text-muted-foreground">{{ t("common.loading") }}</p>

      <p class="text-[11px] text-muted-foreground">{{ t("mqMessages.kafkaCachePhysicalHint") }}</p>

      <div class="space-y-3 rounded-md border p-3 text-xs">
        <label class="flex cursor-pointer items-center gap-2">
          <input v-model="enabled" type="checkbox" data-testid="kafka-cache-enabled" />
          <span class="font-medium">{{ t("mqMessages.kafkaCacheEnableLabel") }}</span>
        </label>
        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label class="flex flex-col gap-1">
            <span class="text-muted-foreground">{{ t("mqMessages.kafkaCacheMaxEntriesLabel") }}</span>
            <input v-model.number="maxEntries" type="number" min="1" class="h-8 rounded border bg-background px-2 font-mono text-xs" data-testid="kafka-cache-max-entries" />
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-muted-foreground">{{ t("mqMessages.kafkaCacheMaxBytesLabel") }}</span>
            <input v-model.number="maxBytesMiB" type="number" min="1" class="h-8 rounded border bg-background px-2 font-mono text-xs" data-testid="kafka-cache-max-mib" />
          </label>
        </div>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
        <Button type="button" variant="destructive" size="sm" :disabled="clearing || loading" data-testid="kafka-cache-clear" @click="clearCache">
          <Trash2 class="mr-1.5 h-3.5 w-3.5" />
          {{ clearing ? t("common.loading") : t("mqMessages.kafkaCacheClearButton") }}
        </Button>
        <Button type="button" size="sm" :disabled="saving || loading" data-testid="kafka-cache-save" @click="saveConfig">
          {{ saving ? t("common.loading") : t("common.save") }}
        </Button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.kafka-cache-settings {
  display: flex;
  flex-direction: column;
  max-width: 720px;
}

.cache-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  border: 1px solid var(--color-border);
  border-radius: var(--dbx-radius-fixed-6);
  background: var(--color-background-secondary);
}

.cache-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.cache-header h4 {
  margin: 0 0 4px;
  font-size: 14px;
  font-weight: 600;
}

.cache-header p {
  margin: 0;
  font-size: 12px;
  color: var(--color-text-secondary);
}
</style>
