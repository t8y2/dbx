<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useEventListener } from "@vueuse/core";
import { isModRShortcut } from "@/lib/editor/keyboardShortcuts";
import { formatShortcutDisplay, formatShortcutTooltip, isMacShortcutPlatform } from "@/lib/editor/shortcutDisplay";
import type { KafkaKeyPartitionResult, KafkaScanMode, KafkaScanRequest, KafkaScanResult, KafkaScanSortOrder, PeekedMessage, TopicRef } from "@/types/mq";
import { mqCancelKafkaScan, mqKafkaKeyPartition, mqScanKafkaMessages } from "@/lib/backend/api";
import { formatError } from "@/lib/backend/errorUtils";
import { copyToClipboard } from "@/lib/common/clipboard";
import { buildKafkaMessageSearchText, kafkaMessageSearchTextMatches, normalizeKafkaMessageSearchQuery } from "@/lib/mq/kafkaMessageSearch";
import { DEFAULT_KAFKA_MAX_RESULTS, HARD_MAX_KAFKA_RESULTS, KAFKA_LAST_PRESETS, explainKafkaScanWarnings, scannedMessageToPeeked } from "@/lib/mq/kafkaScanUtils";
import { parseNonNegativeSafeInteger } from "@/lib/mq/mqPeekFilters";
import { formatMqMessagePayload } from "@/lib/mq/thriftBinary";
import type { KafkaPartitionStatsRow } from "@/lib/mq/kafkaTopicStats";
import { useToast } from "@/composables/useToast";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import KafkaMessageResults from "./KafkaMessageResults.vue";
import MqSearchInput from "@/components/mq/shared/MqSearchInput.vue";

interface Props {
  connectionId: string;
  topic?: TopicRef | null;
  partitionRows?: KafkaPartitionStatsRow[];
  active?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  partitionRows: () => [],
  active: true,
});
const emit = defineEmits<{ fallbackToLegacy: [] }>();

const { t } = useI18n();
const { toast } = useToast();

const scannerRef = ref<HTMLElement>();
const loading = ref(false);
const cancelling = ref(false);
const error = ref<string>();
const driverUpgradeRequired = ref(false);
const result = ref<KafkaScanResult | null>(null);
const activeClientScanId = ref<string | null>(null);

const loadShortcut = "Mod+R";
const loadShortcutDisplay = formatShortcutDisplay(loadShortcut);
const loadAriaShortcut = isMacShortcutPlatform(globalThis.navigator?.platform ?? "") ? "Meta+R" : "Control+R";

// Positioning controls
const mode = ref<KafkaScanMode>("last");
const lastPerPartition = ref<number>(100);
const timeWindowLast = ref<string>("");
const sinceLocal = ref("");
const untilLocal = ref("");
const offsetFrom = ref("");
const offsetTo = ref("");
const selectedPartitions = ref<number[]>([]);
const sortOrder = ref<KafkaScanSortOrder>("newest");

// Three-layer filter controls
const keyQuery = ref("");
const keyMatchMode = ref<"exact" | "regex">("exact");
const keywordQuery = ref("");
const ignoreCase = ref(true);
const exprQuery = ref("");
const showExprHelp = ref(false);

// Explicit Murmur2 key-partition switch (default OFF)
const keyLocate = ref(false);
const keyLocInfo = ref<KafkaKeyPartitionResult | null>(null);
const keyLocLoading = ref(false);
const keyLocError = ref("");
let keyLocTimer: number | undefined;

// Advanced & display controls
const showAdvanced = ref(false);
const maxResultMessages = ref<number>(DEFAULT_KAFKA_MAX_RESULTS);
const timeoutSecs = ref<number>(30);
const noCache = ref(false);
const decodePayload = ref(false);

// Local result-set filter controls (no re-scan)
const resultPartition = ref<number | "all">("all");
const localSearchQuery = ref("");

let requestSeq = 0;

const availablePartitions = computed(() => props.partitionRows.map((r) => r.partition).sort((a, b) => a - b));
const keyLocEligible = computed(() => Boolean(props.topic?.topic && keyMatchMode.value === "exact" && keyQuery.value.length > 0));
const keyLocActive = computed(() => keyLocate.value && keyLocEligible.value && keyLocInfo.value !== null);

function togglePartition(p: number) {
  if (keyLocActive.value) return;
  if (selectedPartitions.value.includes(p)) {
    selectedPartitions.value = selectedPartitions.value.filter((item) => item !== p);
  } else {
    selectedPartitions.value = [...selectedPartitions.value, p].sort((a, b) => a - b);
  }
}

function clearPartitionSelection() {
  if (keyLocActive.value) return;
  selectedPartitions.value = [];
}

watch([keyLocate, keyLocEligible, () => props.connectionId, () => props.topic?.topic, keyQuery], ([enabled, eligible, connId, topicName, key]) => {
  if (keyLocTimer !== undefined) {
    window.clearTimeout(keyLocTimer);
    keyLocTimer = undefined;
  }
  if (!enabled || !eligible || !topicName) {
    keyLocInfo.value = null;
    keyLocError.value = "";
    keyLocLoading.value = false;
    return;
  }
  keyLocLoading.value = true;
  const targetConn = connId;
  const targetTopic = topicName;
  const targetKey = key;
  keyLocTimer = window.setTimeout(async () => {
    try {
      const info = await mqKafkaKeyPartition(targetConn, targetTopic, targetKey);
      if (keyLocate.value && props.connectionId === targetConn && props.topic?.topic === targetTopic && keyQuery.value === targetKey) {
        keyLocInfo.value = info;
        keyLocError.value = "";
      }
    } catch (cause: unknown) {
      if (keyLocate.value && props.topic?.topic === targetTopic && keyQuery.value === targetKey) {
        keyLocInfo.value = null;
        keyLocError.value = formatError(cause);
      }
    } finally {
      keyLocLoading.value = false;
    }
  }, 250);
});

watch(keyMatchMode, (next) => {
  if (next === "regex" && keyLocate.value) {
    keyLocate.value = false;
  }
});

watch(
  () => [props.connectionId, props.topic?.topic ?? ""] as const,
  ([nextConn, nextTopic], [prevConn, prevTopic]) => {
    if (nextConn === prevConn && nextTopic === prevTopic) return;
    requestSeq++;
    if (loading.value && activeClientScanId.value) {
      void mqCancelKafkaScan(prevConn, activeClientScanId.value).catch(() => {});
    }
    loading.value = false;
    cancelling.value = false;
    activeClientScanId.value = null;
    selectedPartitions.value = [];
    resultPartition.value = "all";
    localSearchQuery.value = "";
    result.value = null;
    error.value = undefined;
    driverUpgradeRequired.value = false;
    keyLocate.value = false;
    keyLocInfo.value = null;
  },
);

onBeforeUnmount(() => {
  if (keyLocTimer !== undefined) window.clearTimeout(keyLocTimer);
  if (loading.value && activeClientScanId.value) {
    void mqCancelKafkaScan(props.connectionId, activeClientScanId.value).catch(() => {});
  }
});

function generateClientScanId(): string {
  return `ui_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

async function runScan() {
  const topic = props.topic;
  if (!topic || loading.value) return;

  const seq = ++requestSeq;
  loading.value = true;
  cancelling.value = false;
  error.value = undefined;
  driverUpgradeRequired.value = false;
  resultPartition.value = "all";

  const clientScanId = generateClientScanId();
  activeClientScanId.value = clientScanId;

  try {
    const cappedMaxResults = Math.max(1, Math.min(HARD_MAX_KAFKA_RESULTS, Math.trunc(Number(maxResultMessages.value) || DEFAULT_KAFKA_MAX_RESULTS)));
    maxResultMessages.value = cappedMaxResults;
    const cappedTimeoutSecs = Math.max(1, Math.min(300, Math.trunc(Number(timeoutSecs.value) || 30)));
    timeoutSecs.value = cappedTimeoutSecs;

    const req: KafkaScanRequest = {
      topic: topic.topic,
      mode: mode.value,
      sortOrder: sortOrder.value,
      maxResultMessages: cappedMaxResults,
      timeoutMs: cappedTimeoutSecs * 1000,
      noCache: noCache.value,
      clientScanId,
      keyPartition: keyLocActive.value,
      filter: {
        key: keyMatchMode.value === "exact" && keyQuery.value ? keyQuery.value : undefined,
        keyRegex: keyMatchMode.value === "regex" && keyQuery.value ? keyQuery.value : undefined,
        keyword: keywordQuery.value.trim() || undefined,
        ignoreCase: ignoreCase.value,
        expr: exprQuery.value.trim() || undefined,
      },
    };

    if (!keyLocActive.value && selectedPartitions.value.length > 0) {
      req.partitions = [...selectedPartitions.value];
    }

    if (mode.value === "last" || mode.value === "earliest") {
      req.lastPerPartition = Math.max(1, Math.min(10_000, Math.trunc(Number(lastPerPartition.value) || 100)));
    } else if (mode.value === "timeWindow") {
      const sinceText = sinceLocal.value.trim();
      const untilText = untilLocal.value.trim();
      if (!sinceText && !untilText) {
        throw new Error(t("mqMessages.timestampRequired"));
      }
      if (sinceText) {
        const parsed = Date.parse(sinceText);
        if (!Number.isFinite(parsed)) throw new Error(t("mqMessages.timestampRequired"));
        req.sinceMs = parsed;
      }
      if (untilText) {
        const parsed = Date.parse(untilText);
        if (!Number.isFinite(parsed)) throw new Error(t("mqMessages.endTimestampInvalid"));
        if (req.sinceMs !== undefined && parsed < req.sinceMs) {
          throw new Error(t("mqMessages.endTimestampBeforeStart"));
        }
        req.untilMs = parsed;
      }
      const twLastText = String(timeWindowLast.value ?? "").trim();
      if (twLastText !== "") {
        const parsedLast = parseNonNegativeSafeInteger(twLastText);
        if (parsedLast == null || parsedLast < 1 || parsedLast > 10_000) {
          throw new Error(t("mqMessages.kafkaLastRangeError"));
        }
        req.lastPerPartition = parsedLast;
      }
    } else if (mode.value === "offsetRange") {
      const fromText = String(offsetFrom.value ?? "").trim();
      const toText = String(offsetTo.value ?? "").trim();
      if (!fromText && !toText) {
        throw new Error(t("mqMessages.offsetRequiredForOffset"));
      }
      if (fromText) {
        const parsedFrom = parseNonNegativeSafeInteger(fromText);
        if (parsedFrom == null) throw new Error(t("mqMessages.offsetMustBeNonNegativeIntRequired"));
        req.offsetFrom = parsedFrom;
      }
      if (toText) {
        const parsedTo = parseNonNegativeSafeInteger(toText);
        if (parsedTo == null) throw new Error(t("mqMessages.offsetMustBeNonNegativeInt"));
        if (req.offsetFrom !== undefined && parsedTo < req.offsetFrom) {
          throw new Error(t("mqMessages.kafkaOffsetToBeforeFrom"));
        }
        req.offsetTo = parsedTo;
      }
    }

    const res = await mqScanKafkaMessages(props.connectionId, req);
    if (seq === requestSeq) {
      result.value = res;
    }
  } catch (cause: unknown) {
    if (seq === requestSeq) {
      const msg = formatError(cause);
      error.value = msg;
      if (msg.includes("Update the Apache Kafka driver") || msg.includes("Unknown method: mq_kafka_scan_open")) {
        driverUpgradeRequired.value = true;
      }
    }
  } finally {
    if (seq === requestSeq) {
      loading.value = false;
      cancelling.value = false;
      activeClientScanId.value = null;
    }
  }
}

async function stopScan() {
  if (!loading.value || cancelling.value || !activeClientScanId.value) return;
  cancelling.value = true;
  try {
    await mqCancelKafkaScan(props.connectionId, activeClientScanId.value);
  } catch {
    // Best effort cancel; scan response will settle cleanly.
  }
}

useEventListener(
  () => (props.topic && props.active ? document : undefined),
  "keydown",
  (event: KeyboardEvent) => {
    if (!props.active || event.defaultPrevented || !isModRShortcut(event)) return;
    const el = scannerRef.value;
    const target = event.target;
    if (!el || !(target instanceof Element) || target.closest('[role="dialog"], [role="alertdialog"], [role="listbox"]')) return;
    const inside = el.contains(target);
    const adminConsole = el.closest(".mq-admin-console");
    if (!inside && (!adminConsole?.contains(target) || target.closest("input, textarea, select, [contenteditable]"))) return;
    event.preventDefault();
    if (!event.repeat) void runScan();
  },
);

const warningTexts = computed(() => (result.value ? explainKafkaScanWarnings(result.value, t) : []));

const partitionCounts = computed(() => {
  const counts = new Map<number, number>();
  for (const m of result.value?.messages ?? []) {
    counts.set(m.partition, (counts.get(m.partition) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => a[0] - b[0]);
});

const partitionFilteredPeeked = computed<PeekedMessage[]>(() => {
  const list = result.value?.messages ?? [];
  const filtered = resultPartition.value === "all" ? list : list.filter((m) => m.partition === resultPartition.value);
  return filtered.map((m, i) => scannedMessageToPeeked(m, i));
});

const normalizedLocalQuery = computed(() => normalizeKafkaMessageSearchQuery(localSearchQuery.value));

const displayedMessages = computed(() => {
  const query = normalizedLocalQuery.value;
  if (!query) return partitionFilteredPeeked.value;
  return partitionFilteredPeeked.value.filter((msg) => kafkaMessageSearchTextMatches(buildKafkaMessageSearchText(msg, formatMessageTimestamp(msg.publishTime)), query));
});

function formatPayload(message: PeekedMessage): string {
  const enabled = decodePayload.value;
  return formatMqMessagePayload(message, { decode: enabled, allowRawStructSniff: enabled });
}

function formatMessageTimestamp(value?: string): string {
  if (!value) return "-";
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return value;
  return new Date(numeric).toLocaleString();
}

async function copyMessageText(text: string) {
  try {
    await copyToClipboard(text);
    toast(t("grid.copied"));
  } catch (cause: unknown) {
    toast(t("grid.copyFailed", { message: formatError(cause) }), 5000);
  }
}
</script>

<template>
  <section v-if="topic" ref="scannerRef" class="kafka-scanner" data-testid="kafka-message-scanner">
    <div class="scanner-form">
      <!-- Row 1: Positioning mode & range -->
      <div class="scanner-grid">
        <label class="scanner-field">
          <span>{{ t("mqMessages.kafkaScanMode") }}</span>
          <Select v-model="mode" :disabled="loading">
            <SelectTrigger data-testid="kafka-scan-mode" class="scanner-select">
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper">
              <SelectItem value="last">{{ t("mqMessages.kafkaModeLast") }}</SelectItem>
              <SelectItem value="timeWindow">{{ t("mqMessages.kafkaModeTimeWindow") }}</SelectItem>
              <SelectItem value="offsetRange">{{ t("mqMessages.kafkaModeOffsetRange") }}</SelectItem>
              <SelectItem value="earliest">{{ t("mqMessages.kafkaModeEarliest") }}</SelectItem>
            </SelectContent>
          </Select>
        </label>

        <div v-if="mode === 'last' || mode === 'earliest'" class="scanner-field scanner-field--wide">
          <span>{{ t("mqMessages.kafkaLastPerPartition") }}</span>
          <div class="preset-group" role="radiogroup" :aria-label="t('mqMessages.kafkaLastPerPartition')">
            <button v-for="n in KAFKA_LAST_PRESETS" :key="n" type="button" class="preset-chip" :class="{ 'is-active': lastPerPartition === n }" :disabled="loading" :data-testid="`kafka-last-preset-${n}`" @click="lastPerPartition = n">
              {{ n.toLocaleString() }}
            </button>
          </div>
        </div>

        <template v-if="mode === 'timeWindow'">
          <label class="scanner-field">
            <span>{{ t("mqMessages.startTimestamp") }}</span>
            <input v-model="sinceLocal" type="datetime-local" step="1" :disabled="loading" data-testid="kafka-scan-since" />
          </label>
          <label class="scanner-field">
            <span>{{ t("mqMessages.endTimestamp") }}</span>
            <input v-model="untilLocal" type="datetime-local" step="1" :disabled="loading" data-testid="kafka-scan-until" />
          </label>
          <label class="scanner-field">
            <span>{{ t("mqMessages.kafkaWindowTailOptional") }}</span>
            <input v-model="timeWindowLast" type="number" min="1" max="10000" :placeholder="t('mqMessages.kafkaWindowTailPlaceholder')" :disabled="loading" data-testid="kafka-scan-window-tail" />
          </label>
        </template>

        <template v-if="mode === 'offsetRange'">
          <label class="scanner-field">
            <span>{{ t("mqMessages.kafkaOffsetFrom") }}</span>
            <input v-model="offsetFrom" type="number" min="0" placeholder="0" :disabled="loading" data-testid="kafka-scan-offset-from" />
          </label>
          <label class="scanner-field">
            <span>{{ t("mqMessages.kafkaOffsetTo") }}</span>
            <input v-model="offsetTo" type="number" min="0" :placeholder="t('mqMessages.kafkaOffsetToPlaceholder')" :disabled="loading" data-testid="kafka-scan-offset-to" />
          </label>
        </template>

        <label class="scanner-field">
          <span>{{ t("mqMessages.timeOrder") }}</span>
          <Select v-model="sortOrder" :disabled="loading">
            <SelectTrigger data-testid="kafka-scan-sort" class="scanner-select">
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper">
              <SelectItem value="newest">{{ t("mqMessages.newestFirst") }}</SelectItem>
              <SelectItem value="oldest">{{ t("mqMessages.oldestFirst") }}</SelectItem>
            </SelectContent>
          </Select>
        </label>
      </div>

      <!-- Row 2: Multi-partition picker -->
      <div v-if="availablePartitions.length" class="partition-picker-row">
        <span class="picker-label">
          {{ keyLocActive && keyLocInfo ? t("mqMessages.kafkaPartitionLockedLabel", { partition: keyLocInfo.partition }) : t("mqMessages.kafkaPartitionsMulti") }}
        </span>
        <div class="partition-chips" :class="{ 'is-locked': keyLocActive }">
          <button type="button" class="chip-btn" :class="{ 'is-active': !keyLocActive && selectedPartitions.length === 0 }" :disabled="loading || keyLocActive" @click="clearPartitionSelection">{{ t("common.all") }} ({{ availablePartitions.length }})</button>
          <button v-for="p in availablePartitions" :key="p" type="button" class="chip-btn" :class="{ 'is-active': keyLocActive ? keyLocInfo?.partition === p : selectedPartitions.includes(p) }" :disabled="loading || keyLocActive" :data-testid="`kafka-part-chip-${p}`" @click="togglePartition(p)">
            P{{ p }}
          </button>
        </div>
      </div>

      <!-- Row 3: Three-layer filter inputs -->
      <div class="scanner-grid scanner-grid--filters">
        <div class="scanner-field">
          <div class="field-label-row">
            <span>{{ t("mqMessages.kafkaFilterKey") }}</span>
            <div class="mini-toggle">
              <button type="button" :class="{ 'is-active': keyMatchMode === 'exact' }" :disabled="loading" @click="keyMatchMode = 'exact'">
                {{ t("mqMessages.kafkaKeyExact") }}
              </button>
              <button type="button" :class="{ 'is-active': keyMatchMode === 'regex' }" :disabled="loading" @click="keyMatchMode = 'regex'">
                {{ t("mqMessages.kafkaKeyRegex") }}
              </button>
            </div>
          </div>
          <input v-model="keyQuery" type="text" class="mono-input" :placeholder="keyMatchMode === 'exact' ? t('mqMessages.kafkaKeyExactPlaceholder') : '^order-\\d+$'" :disabled="loading" data-testid="kafka-filter-key" />
        </div>

        <div class="scanner-field">
          <div class="field-label-row">
            <span>{{ t("mqMessages.kafkaFilterKeyword") }}</span>
            <label class="inline-check">
              <input v-model="ignoreCase" type="checkbox" :disabled="loading" data-testid="kafka-filter-ignore-case" />
              <span>{{ t("mqMessages.kafkaIgnoreCase") }}</span>
            </label>
          </div>
          <input v-model="keywordQuery" type="text" class="mono-input" placeholder='FAILED AND (timeout OR retry) AND NOT "health"' :disabled="loading" data-testid="kafka-filter-keyword" />
        </div>

        <div class="scanner-field">
          <div class="field-label-row">
            <span>{{ t("mqMessages.kafkaFilterExpr") }}</span>
            <button type="button" class="link-btn" @click="showExprHelp = !showExprHelp">
              {{ showExprHelp ? t("mqMessages.kafkaHideSyntax") : t("mqMessages.kafkaSyntaxHelp") }}
            </button>
          </div>
          <input v-model="exprQuery" type="text" class="mono-input" placeholder='.amount > 100 and .status == "FAILED"' :disabled="loading" data-testid="kafka-filter-expr" />
        </div>
      </div>

      <div v-if="showExprHelp" class="expr-help-box">
        <code>.amount &gt; 100 and .status == "FAILED"</code> · <code>.headers["x-trace-id"] != null</code> · <code>.items[0].sku in ["A1","B2"]</code> · <code>.key matches "^ord-"</code> ·
        <code>.tags contains "vip"</code>
      </div>

      <!-- Explicit key-partition narrowing switch (default OFF) -->
      <div class="keyloc-box">
        <div class="keyloc-row">
          <label class="inline-check">
            <input v-model="keyLocate" type="checkbox" :disabled="loading || !keyLocEligible" data-testid="kafka-key-partition-switch" />
            <span class="font-medium">{{ t("mqMessages.kafkaKeyLocateLabel") }}</span>
          </label>
          <span class="muted-hint">
            {{ keyLocEligible ? t("mqMessages.kafkaKeyLocateReady", { key: keyQuery }) : t("mqMessages.kafkaKeyLocateNeedKey") }}
          </span>
        </div>
        <div v-if="keyLocate && keyLocEligible" class="keyloc-detail">
          <span v-if="keyLocLoading" class="muted-hint">{{ t("common.loading") }}</span>
          <span v-else-if="keyLocError" class="text-destructive text-xs">{{ keyLocError }}</span>
          <template v-else-if="keyLocInfo">
            <div class="keyloc-badge-line">
              <span class="keyloc-badge">key → P{{ keyLocInfo.partition }}</span>
              <span>{{ t("mqMessages.kafkaKeyLocateSummary", { partition: keyLocInfo.partition, count: keyLocInfo.partitionCount, skipped: Math.max(0, keyLocInfo.partitionCount - 1) }) }}</span>
              <code class="algo-tag">{{ keyLocInfo.algorithm }}</code>
            </div>
            <p class="keyloc-risk">{{ t("mqMessages.kafkaKeyLocateRisk") }}</p>
          </template>
        </div>
      </div>

      <!-- Action bar & advanced options -->
      <div class="scanner-actions-bar">
        <div class="scanner-actions-left">
          <Button v-if="!loading" type="button" size="sm" class="h-8 px-3 text-xs" data-testid="kafka-scan-run" :title="formatShortcutTooltip(t('mqMessages.kafkaScanButton'), loadShortcut)" :aria-keyshortcuts="loadAriaShortcut" @click="runScan">
            {{ t("mqMessages.kafkaScanButton") }}
          </Button>
          <Button v-else type="button" variant="destructive" size="sm" class="h-8 px-3 text-xs" data-testid="kafka-scan-cancel" :disabled="cancelling" @click="stopScan">
            {{ cancelling ? t("mqMessages.kafkaCancelling") : t("mqMessages.kafkaCancelScan") }}
          </Button>

          <button type="button" class="link-btn" @click="showAdvanced = !showAdvanced">
            {{ showAdvanced ? t("mqMessages.kafkaHideAdvanced") : t("mqMessages.kafkaShowAdvanced") }}
          </button>

          <span v-if="(mode === 'last' || mode === 'earliest') && lastPerPartition > 1000" class="inline-warn">
            {{ t("mqMessages.kafkaLargeBackscanHint", { count: lastPerPartition.toLocaleString() }) }}
          </span>
        </div>

        <label class="inline-check">
          <input v-model="decodePayload" type="checkbox" />
          <span>{{ t("mqMessages.decodePayload") }}</span>
        </label>
      </div>

      <div v-if="showAdvanced" class="advanced-row" data-testid="kafka-scan-advanced">
        <label class="scanner-field">
          <span>{{ t("mqMessages.kafkaMaxResultsLabel") }}</span>
          <input v-model.number="maxResultMessages" type="number" min="1" :max="HARD_MAX_KAFKA_RESULTS" :disabled="loading" data-testid="kafka-scan-max-results" />
        </label>
        <label class="scanner-field">
          <span>{{ t("mqMessages.kafkaTimeoutSecsLabel") }}</span>
          <input v-model.number="timeoutSecs" type="number" min="1" max="300" :disabled="loading" data-testid="kafka-scan-timeout" />
        </label>
        <label class="inline-check self-end h-8">
          <input v-model="noCache" type="checkbox" :disabled="loading" data-testid="kafka-scan-no-cache" />
          <span>{{ t("mqMessages.kafkaNoCacheLabel") }}</span>
        </label>
      </div>
    </div>

    <!-- Error & driver fallback -->
    <div v-if="error" class="panel-error" role="alert">
      <div>{{ error }}</div>
      <Button v-if="driverUpgradeRequired" type="button" variant="outline" size="sm" class="mt-2 h-7 text-xs" @click="emit('fallbackToLegacy')">
        {{ t("mqMessages.kafkaFallbackLegacyButton") }}
      </Button>
    </div>

    <!-- Stats strip & warnings -->
    <div v-if="result" class="stats-bar" data-testid="kafka-scan-stats">
      <div class="stats-metrics">
        <span>
          {{ t("mqMessages.kafkaStatScanned") }}: <b>{{ result.totalScanned.toLocaleString() }}</b>
        </span>
        <span>
          {{ t("mqMessages.kafkaStatMatched") }}:
          <b>{{ result.matched.toLocaleString() }}</b>
          <template v-if="result.matchedRaw && result.matchedRaw > result.matched"> ({{ t("mqMessages.kafkaStatMatchedRaw", { raw: result.matchedRaw.toLocaleString() }) }}) </template>
        </span>
        <span>
          {{ t("mqMessages.kafkaStatElapsed") }}: <b>{{ result.elapsedMs.toLocaleString() }} ms</b>
        </span>
        <span v-if="result.cacheSummary" class="cache-pill" :class="{ 'is-hit': result.servedFromCache }">
          <template v-if="result.servedFromCache">
            {{ t("mqMessages.kafkaCacheHitPill", { hit: result.cacheSummary.hitMessages.toLocaleString(), fetched: result.cacheSummary.fetchedMessages.toLocaleString() }) }}
          </template>
          <template v-else-if="result.cacheSummary.eligible">
            {{ t("mqMessages.kafkaCacheWarmedPill", { fetched: result.cacheSummary.fetchedMessages.toLocaleString() }) }}
          </template>
          <template v-else>
            {{ t("mqMessages.kafkaCacheBypassedPill", { reason: result.cacheSummary.reason || "direct" }) }}
          </template>
        </span>
      </div>
      <div v-if="warningTexts.length" class="warning-banner" role="status" data-testid="kafka-scan-warnings">
        {{ warningTexts.join("；") }}
      </div>
    </div>

    <!-- Result-set partition chips + local instant search -->
    <div v-if="result && result.messages.length" class="result-toolbar">
      <div v-if="partitionCounts.length" class="result-pfilter" data-testid="kafka-result-partition-chips">
        <span class="picker-label">{{ t("mqMessages.kafkaResultPartitions") }}</span>
        <button type="button" class="chip-btn" :class="{ 'is-active': resultPartition === 'all' }" @click="resultPartition = 'all'">{{ t("common.all") }} ({{ result.messages.length.toLocaleString() }})</button>
        <button v-for="[p, n] in partitionCounts" :key="p" type="button" class="chip-btn" :class="{ 'is-active': resultPartition === p }" :data-testid="`kafka-result-part-${p}`" @click="resultPartition = p">P{{ p }} ({{ n.toLocaleString() }})</button>
      </div>
      <div class="local-search-row">
        <MqSearchInput v-model="localSearchQuery" :placeholder="t('mqMessages.filterLoadedPlaceholder')" :aria-label="t('mqMessages.filterLoadedPlaceholder')" data-testid="kafka-local-filter-input" />
        <span class="muted-hint">
          {{ t("mqMessages.filterLoadedCount", { matched: displayedMessages.length, loaded: partitionFilteredPeeked.length }) }}
        </span>
      </div>
    </div>

    <!-- Results table or empty states -->
    <div v-if="loading && !result" class="empty-state" role="status">{{ t("mqMessages.messagesLoading") }}</div>
    <button v-else-if="!result" type="button" class="empty-state empty-action" data-testid="kafka-scan-empty-trigger" @click="runScan">
      <span class="font-semibold">{{ t("mqMessages.kafkaScanButton") }}</span>
      <kbd aria-hidden="true">{{ loadShortcutDisplay }}</kbd>
    </button>
    <div v-else-if="!result.messages.length" class="empty-state" data-testid="kafka-scan-no-matches">
      {{ t("mqMessages.noMatchingMessages") }}
    </div>
    <div v-else-if="!displayedMessages.length" class="empty-state">
      {{ t("mqMessages.noMatchingMessages") }}
    </div>
    <KafkaMessageResults v-else :messages="displayedMessages" :format-payload="formatPayload" :format-timestamp="formatMessageTimestamp" :page-size="50" @copy="copyMessageText" />
  </section>
</template>

<style scoped>
.kafka-scanner {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  min-height: 0;
}

.scanner-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--color-border);
  border-radius: var(--dbx-radius-fixed-6);
  background: var(--color-background-secondary);
  flex-shrink: 0;
}

.scanner-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 8px;
  align-items: end;
}

.scanner-grid--filters {
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
}

.scanner-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--color-text-secondary);
}

.scanner-field--wide {
  grid-column: span 2;
}

.scanner-field input:not([type="checkbox"]),
.scanner-field :deep(.scanner-select) {
  height: 30px;
  width: 100%;
  padding: 4px 8px;
  box-sizing: border-box;
  border: 1px solid var(--color-border);
  border-radius: var(--dbx-radius-fixed-6);
  background: var(--color-background);
  color: var(--color-text);
  font-size: 12px;
}

.mono-input {
  font-family: var(--font-mono, monospace);
}

.field-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.mini-toggle {
  display: inline-flex;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  overflow: hidden;
}

.mini-toggle button {
  padding: 1px 6px;
  font-size: 11px;
  color: var(--color-text-secondary);
  background: var(--color-background);
  cursor: pointer;
}

.mini-toggle button.is-active {
  background: color-mix(in srgb, var(--color-primary) 14%, var(--color-background));
  color: var(--color-primary);
  font-weight: 600;
}

.preset-group,
.partition-chips,
.result-pfilter {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}

.preset-chip,
.chip-btn {
  padding: 3px 8px;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  background: var(--color-background);
  color: var(--color-text-secondary);
  font-size: 11px;
  font-family: var(--font-mono, monospace);
  cursor: pointer;
}

.preset-chip.is-active,
.chip-btn.is-active {
  border-color: var(--color-primary);
  background: color-mix(in srgb, var(--color-primary) 14%, var(--color-background));
  color: var(--color-primary);
  font-weight: 600;
}

.partition-picker-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.partition-chips.is-locked {
  opacity: 0.7;
}

.picker-label {
  font-size: 11px;
  color: var(--color-text-secondary);
  font-weight: 500;
}

.expr-help-box {
  padding: 6px 8px;
  border-radius: 4px;
  background: var(--color-background);
  border: 1px dashed var(--color-border);
  font-size: 11px;
  color: var(--color-text-secondary);
  line-height: 1.6;
}

.keyloc-box {
  padding: 6px 8px;
  border-radius: 4px;
  border: 1px solid var(--color-border);
  background: var(--color-background);
  font-size: 12px;
}

.keyloc-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.keyloc-detail {
  margin-top: 6px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.keyloc-badge-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}

.keyloc-badge {
  padding: 1px 6px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--color-primary) 15%, transparent);
  color: var(--color-primary);
  font-family: var(--font-mono, monospace);
  font-weight: 600;
}

.algo-tag {
  font-size: 11px;
  color: var(--color-text-tertiary);
}

.keyloc-risk {
  margin: 0;
  font-size: 11px;
  color: var(--color-warning-text, #7a4a00);
}

.scanner-actions-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}

.scanner-actions-left {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}

.advanced-row {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--color-border);
}

.inline-check {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--color-text-secondary);
  cursor: pointer;
}

.link-btn {
  border: none;
  background: none;
  padding: 0;
  color: var(--color-primary);
  font-size: 11px;
  cursor: pointer;
}

.muted-hint {
  font-size: 11px;
  color: var(--color-text-tertiary);
}

.inline-warn {
  font-size: 11px;
  color: var(--color-warning-text, #7a4a00);
}

.panel-error {
  padding: 8px 12px;
  border-radius: var(--dbx-radius-fixed-6);
  background: var(--color-error-bg);
  color: var(--color-error);
  font-size: 12px;
}

.stats-bar {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border: 1px solid var(--color-border);
  border-radius: var(--dbx-radius-fixed-6);
  background: var(--color-background-secondary);
  font-size: 12px;
  flex-shrink: 0;
}

.stats-metrics {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
}

.cache-pill {
  padding: 1px 7px;
  border-radius: 10px;
  border: 1px solid var(--color-border);
  background: var(--color-background);
  color: var(--color-text-secondary);
  font-size: 11px;
}

.cache-pill.is-hit {
  border-color: var(--color-primary);
  color: var(--color-primary);
}

.warning-banner {
  padding: 6px 8px;
  border-radius: 4px;
  border: 1px solid var(--color-warning-border, #d99a22);
  background: var(--color-warning-background, #fff6df);
  color: var(--color-warning-text, #7a4a00);
  font-size: 11px;
}

.result-toolbar {
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex-shrink: 0;
}

.local-search-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.local-search-row :deep(.mq-search-input) {
  width: min(420px, 100%);
  flex: 1;
}

.empty-state {
  display: grid;
  flex: 1;
  min-height: 140px;
  place-content: center;
  justify-items: center;
  gap: 6px;
  border: 1px dashed var(--color-border);
  border-radius: var(--dbx-radius-fixed-6);
  color: var(--color-text-secondary);
  font-size: 13px;
}

.empty-action {
  color: var(--color-text);
  cursor: pointer;
}

.empty-action:hover {
  background: var(--color-hover);
}

.empty-action kbd {
  padding: 2px 6px;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  font-size: 11px;
  color: var(--color-text-secondary);
}
</style>
