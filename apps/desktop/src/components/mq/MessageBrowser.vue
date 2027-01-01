<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Copy } from "@lucide/vue";
import { useEventListener } from "@vueuse/core";
import { isModRShortcut } from "@/lib/editor/keyboardShortcuts";
import { formatShortcutDisplay, formatShortcutTooltip, isMacShortcutPlatform } from "@/lib/editor/shortcutDisplay";
import type { MqSystemKind, PeekedMessage, PeekMessagesOptions, TopicRef } from "@/types/mq";
import { mqPeekMessages } from "@/lib/backend/api";
import { formatError } from "@/lib/backend/errorUtils";
import { copyToClipboard } from "@/lib/common/clipboard";
import { buildKafkaMessageSearchText, kafkaMessageSearchTextMatches, normalizeKafkaMessageSearchQuery } from "@/lib/mq/kafkaMessageSearch";
import { sortKafkaMessagesByPublishTime, type KafkaMessageDisplayOrder } from "@/lib/mq/kafkaMessageSort";
import { normalizePeekKeyword, parseNonNegativeSafeInteger } from "@/lib/mq/mqPeekFilters";
import { formatMqMessagePayload } from "@/lib/mq/thriftBinary";
import { useToast } from "@/composables/useToast";
import type { KafkaProtobufSchema } from "@/composables/useKafkaProtobufPreview";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import KafkaMessageResults from "./KafkaMessageResults.vue";
import MqSearchInput from "@/components/mq/shared/MqSearchInput.vue";

type MessageBrowserAppearance = "form" | "monitoring";

interface Props {
  connectionId: string;
  topic?: TopicRef | null;
  mqSystemKind?: MqSystemKind;
  /** Flatten chrome when embedded in MonitoringPanel so it is not a second nested card. */
  appearance?: MessageBrowserAppearance;
  kafkaTable?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  appearance: "form",
});
const { t } = useI18n();
const { toast } = useToast();

const browserRef = ref<HTMLElement>();
const loading = ref(false);
const loaded = ref(false);
const loadShortcut = "Mod+R";
const loadShortcutDisplay = formatShortcutDisplay(loadShortcut);
const loadAriaShortcut = isMacShortcutPlatform(globalThis.navigator?.platform ?? "") ? "Meta+R" : "Control+R";
const error = ref<string>();
const messages = ref<PeekedMessage[]>([]);
const incomplete = ref(false);
const scannedCount = ref<number>();
const partition = ref<string | number>("");
const offset = ref<string | number>("");
const count = ref(20);
const decodePayload = ref(false);
const kafkaProtobuf = shallowRef<KafkaProtobufSchema>();
const advancedExpanded = ref(false);
const kafkaKeyword = ref("");
const appliedKeyword = ref("");
const messageSearchQuery = ref("");
type KafkaPeekStartPosition = NonNullable<PeekMessagesOptions["startPosition"]>;
const kafkaStartPosition = ref<KafkaPeekStartPosition>("latest");
const kafkaStartTimestamp = ref("");
const kafkaEndTimestamp = ref("");
const kafkaMessageDisplayOrder = ref<KafkaMessageDisplayOrder>("newest");
const appliedTimeWindow = shallowRef<PeekMessagesOptions & { limit: number }>();
let messageRequestVersion = 0;

const isKafka = computed(() => props.mqSystemKind === "kafka");
const isKafkaOffsetMode = computed(() => kafkaStartPosition.value === "offset");
const isKafkaTimestampMode = computed(() => kafkaStartPosition.value === "timestamp");
const isMonitoring = computed(() => props.appearance === "monitoring");
const normalizedMessageSearchQuery = computed(() => normalizeKafkaMessageSearchQuery(messageSearchQuery.value));
const searchableMessages = computed(() =>
  messages.value.map((message) => ({
    message,
    searchText: buildKafkaMessageSearchText(message, formatMessageTimestamp(message.publishTime)),
  })),
);
const filteredMessages = computed(() => {
  const query = normalizedMessageSearchQuery.value;
  if (!query) return messages.value;
  return searchableMessages.value.filter(({ searchText }) => kafkaMessageSearchTextMatches(searchText, query)).map(({ message }) => message);
});
const displayedMessages = computed(() => (isKafka.value ? sortKafkaMessagesByPublishTime(filteredMessages.value, kafkaMessageDisplayOrder.value) : filteredMessages.value));

// 方向既会重排已加载的消息，也决定下次从时间窗口的哪一端读取。
const timeWindowChanged = computed(() => {
  const applied = appliedTimeWindow.value;
  if (!applied) return false;
  return (
    applied.limit !== count.value ||
    applied.timestamp !== Date.parse(kafkaStartTimestamp.value) ||
    applied.endTimestamp !== (kafkaEndTimestamp.value ? Date.parse(kafkaEndTimestamp.value) : undefined) ||
    applied.sortOrder !== kafkaMessageDisplayOrder.value ||
    String(applied.partition ?? "") !== String(partition.value).trim() ||
    applied.keyword !== normalizePeekKeyword(kafkaKeyword.value)
  );
});

function peekGroupName(): string {
  if (props.mqSystemKind === "rocketmq") return "__dbx_rocketmq_viewer__";
  return "__dbx_kafka_viewer__";
}

async function loadMessages() {
  const topic = props.topic;
  if (!topic || loading.value) return;
  const requestVersion = ++messageRequestVersion;
  loading.value = true;
  error.value = undefined;
  incomplete.value = false;
  try {
    const resultLimit = Math.max(1, Math.min(100, Math.trunc(Number(count.value) || 20)));
    count.value = resultLimit;
    const options: PeekMessagesOptions = {};
    const partitionText = String(partition.value).trim();
    const offsetText = String(offset.value).trim();

    if (isKafka.value) {
      options.startPosition = kafkaStartPosition.value;
      const normalizedKeyword = normalizePeekKeyword(kafkaKeyword.value);
      if (normalizedKeyword !== undefined) {
        options.keyword = normalizedKeyword;
      }
      if (partitionText !== "") {
        const parsedPartition = parseNonNegativeSafeInteger(partitionText);
        if (parsedPartition == null) throw new Error(t("mqMessages.partitionMustBeNonNegativeInt"));
        options.partition = parsedPartition;
        partition.value = String(parsedPartition);
      }
      if (isKafkaOffsetMode.value) {
        if (offsetText === "") throw new Error(t("mqMessages.offsetRequiredForOffset"));
        const parsedOffset = parseNonNegativeSafeInteger(offsetText);
        if (parsedOffset == null) throw new Error(t("mqMessages.offsetMustBeNonNegativeIntRequired"));
        options.offset = parsedOffset;
        offset.value = String(parsedOffset);
      }
      if (isKafkaTimestampMode.value) {
        const parsedTime = Date.parse(String(kafkaStartTimestamp.value));
        if (!Number.isFinite(parsedTime)) throw new Error(t("mqMessages.timestampRequired"));
        options.timestamp = parsedTime;
        const endTimestampText = String(kafkaEndTimestamp.value).trim();
        if (endTimestampText !== "") {
          const parsedEndTime = Date.parse(endTimestampText);
          if (!Number.isFinite(parsedEndTime)) throw new Error(t("mqMessages.endTimestampInvalid"));
          if (parsedEndTime < parsedTime) throw new Error(t("mqMessages.endTimestampBeforeStart"));
          options.endTimestamp = parsedEndTime;
        }
        // 时间窗口下「时间顺序」即读取方向：最新优先让 agent 从截止时间一侧倒序回扫。
        options.sortOrder = kafkaMessageDisplayOrder.value;
      }
    } else {
      if (partitionText !== "") {
        const parsedPartition = parseNonNegativeSafeInteger(partitionText);
        if (parsedPartition == null) throw new Error(t("mqMessages.partitionMustBeNonNegativeInt"));
        options.partition = parsedPartition;
        partition.value = String(parsedPartition);
      }
      if (offsetText !== "") {
        const parsedOffset = parseNonNegativeSafeInteger(offsetText);
        if (parsedOffset == null) throw new Error(t("mqMessages.offsetMustBeNonNegativeInt"));
        options.offset = parsedOffset;
        offset.value = String(parsedOffset);
      }
    }
    const result = await mqPeekMessages(props.connectionId, topic, peekGroupName(), resultLimit, options);
    if (requestVersion === messageRequestVersion) {
      const browseResult = Array.isArray(result) ? { messages: result, incomplete: false, scannedCount: undefined } : result;
      loaded.value = true;
      messages.value = browseResult.messages;
      incomplete.value = browseResult.incomplete;
      scannedCount.value = browseResult.scannedCount;
      appliedKeyword.value = isKafka.value ? (options.keyword ?? "") : "";
      appliedTimeWindow.value = options.startPosition === "timestamp" ? { ...options, limit: resultLimit } : undefined;
    }
  } catch (cause: unknown) {
    if (requestVersion === messageRequestVersion) {
      error.value = formatError(cause);
    }
  } finally {
    if (requestVersion === messageRequestVersion) {
      loading.value = false;
    }
  }
}

function invalidateMessageRequest() {
  messageRequestVersion += 1;
  loading.value = false;
  error.value = undefined;
  loaded.value = false;
  messages.value = [];
  incomplete.value = false;
  scannedCount.value = undefined;
  appliedKeyword.value = "";
  appliedTimeWindow.value = undefined;
}

useEventListener(
  () => (props.kafkaTable && props.topic ? document : undefined),
  "keydown",
  (event: KeyboardEvent) => {
    if (event.defaultPrevented || !isModRShortcut(event)) return;
    const browser = browserRef.value;
    const target = event.target;
    if (!browser || !(target instanceof Element) || target.closest('[role="dialog"], [role="alertdialog"], [role="listbox"]')) return;
    const insideBrowser = browser.contains(target);
    if (isMonitoring.value && !insideBrowser) return;
    const adminConsole = browser.closest(".mq-admin-console");
    const bodyFocused = (target === document.body || target === document.documentElement) && browser.getClientRects().length > 0;
    if (!insideBrowser && !bodyFocused) {
      if (!adminConsole?.contains(target) || target.closest("input, textarea, select, [contenteditable]")) return;
    }
    // Handle the active message pane before the window-level browser reload shortcut.
    event.preventDefault();
    if (!event.repeat) void loadMessages();
  },
);

function messagePayload(message: PeekedMessage): string {
  const enabled = decodePayload.value;
  return formatMqMessagePayload(message, { decode: enabled, allowRawStructSniff: enabled });
}

async function copyMessagePayload(message: PeekedMessage) {
  await copyMessageText(messagePayload(message));
}

async function copyMessageHeaders(message: PeekedMessage) {
  await copyMessageText(JSON.stringify(message.headers, null, 2));
}

async function copyMessageProperties(message: PeekedMessage) {
  await copyMessageText(JSON.stringify(message.properties, null, 2));
}

async function copyMessageText(text: string) {
  try {
    await copyToClipboard(text);
    toast(t("grid.copied"));
  } catch (cause: unknown) {
    toast(t("grid.copyFailed", { message: formatError(cause) }), 5000);
  }
}

function formatMessageTimestamp(value?: string): string {
  if (!value) return "-";
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return value;
  return new Date(numeric).toLocaleString();
}

watch([() => props.connectionId, () => props.mqSystemKind], () => {
  kafkaKeyword.value = "";
  messageSearchQuery.value = "";
  kafkaProtobuf.value = undefined;
  invalidateMessageRequest();
});

watch(
  () => {
    const topic = props.topic;
    // Listing Kafka topics may fill in partitioned metadata after the user has already queried that topic.
    return JSON.stringify(props.kafkaTable && topic ? [topic.tenant, topic.namespace, topic.topic] : (topic ?? null));
  },
  () => {
    partition.value = "";
    offset.value = "";
    kafkaKeyword.value = "";
    messageSearchQuery.value = "";
    kafkaProtobuf.value = undefined;
    invalidateMessageRequest();
  },
);

watch(kafkaStartPosition, () => {
  // Keep offset values for switching back, but never retain results from another start mode.
  invalidateMessageRequest();
});
</script>

<template>
  <section v-if="topic" ref="browserRef" class="message-browser" :class="{ 'is-monitoring': isMonitoring, 'is-kafka-table': kafkaTable }" data-testid="message-browser">
    <div v-if="!kafkaTable" class="message-browser-header">
      <h4>{{ t("mqMessages.messageList") }}</h4>
      <button type="button" class="btn-sm" :disabled="loading" @click="loadMessages">
        {{ loading ? t("mqMessages.loading") : t("mqMessages.loadMessages") }}
      </button>
    </div>

    <p v-if="isKafka" class="peek-default-hint">
      <template v-if="kafkaStartPosition === 'latest'">
        {{ t("mqMessages.kafkaLatestHint") }}
      </template>
      <template v-else-if="kafkaStartPosition === 'earliest'">
        {{ t("mqMessages.kafkaEarliestHint") }}
      </template>
      <template v-else-if="kafkaStartPosition === 'timestamp'">
        {{ t("mqMessages.kafkaTimestampHint") }}
      </template>
      <template v-else>
        {{ t("mqMessages.kafkaOffsetHint") }}
      </template>
    </p>
    <p v-else class="peek-default-hint">{{ t("mqMessages.peekDefaultHint") }}</p>
    <p v-if="incomplete" class="peek-incomplete" role="status" data-testid="peek-incomplete">
      {{ t("mqMessages.peekIncomplete") }}
    </p>

    <div class="peek-control-row">
      <div class="peek-controls">
        <label>
          <span>{{ t("mqMessages.count") }}</span>
          <input v-model.number="count" data-testid="peek-count" type="number" min="1" max="100" :disabled="loading" />
        </label>
        <label class="peek-checkbox-control">
          <input v-model="decodePayload" data-testid="rabbitmq-decode-payload" type="checkbox" />
          <span>{{ t("mqMessages.decodePayload") }}</span>
        </label>
        <label v-if="isKafka && !isMonitoring">
          <span>{{ t("mqMessages.startPosition") }}</span>
          <Select v-model="kafkaStartPosition" :disabled="loading">
            <SelectTrigger data-testid="kafka-peek-start-position" class="message-browser-start-position">
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper" class="message-browser-start-position-content">
              <SelectItem value="latest">{{ t("mqMessages.kafkaLatest") }}</SelectItem>
              <SelectItem value="earliest">{{ t("mqMessages.kafkaEarliest") }}</SelectItem>
              <SelectItem value="offset">{{ t("mqMessages.kafkaOffset") }}</SelectItem>
              <SelectItem value="timestamp">{{ t("mqMessages.kafkaTimestamp") }}</SelectItem>
            </SelectContent>
          </Select>
        </label>
        <label v-if="isKafka && isKafkaTimestampMode && !isMonitoring">
          <span>{{ t("mqMessages.startTimestamp") }}</span>
          <input v-model="kafkaStartTimestamp" data-testid="kafka-peek-start-timestamp" type="datetime-local" step="1" :disabled="loading" />
        </label>
        <label v-if="isKafka && isKafkaTimestampMode && !isMonitoring">
          <span>{{ t("mqMessages.endTimestamp") }}</span>
          <input v-model="kafkaEndTimestamp" data-testid="kafka-peek-end-timestamp" type="datetime-local" step="1" :disabled="loading" />
        </label>
        <label v-if="isKafka">
          <span>{{ t("mqMessages.timeOrder") }}</span>
          <Select v-model="kafkaMessageDisplayOrder">
            <SelectTrigger data-testid="kafka-message-display-order" class="message-browser-start-position">
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper" class="message-browser-start-position-content">
              <SelectItem value="newest">{{ t("mqMessages.newestFirst") }}</SelectItem>
              <SelectItem value="oldest">{{ t("mqMessages.oldestFirst") }}</SelectItem>
            </SelectContent>
          </Select>
        </label>
        <label v-if="isKafka">
          <span>{{ t("mqMessages.partition") }}</span>
          <input v-model="partition" data-testid="kafka-peek-partition" type="number" min="0" :placeholder="t('mqMessages.partitionPlaceholderAll')" :disabled="loading" />
        </label>
        <label v-if="isKafkaOffsetMode && !isMonitoring">
          <span>{{ t("mqMessages.offset") }}</span>
          <input v-model="offset" data-testid="kafka-peek-offset" type="number" min="0" :placeholder="t('mqMessages.offsetPlaceholderRequired')" :disabled="loading" />
        </label>
        <label v-if="isKafka" class="peek-keyword-control">
          <span>{{ t("mqMessages.keyword") }}</span>
          <input v-model="kafkaKeyword" data-testid="kafka-peek-keyword" type="search" :placeholder="t('mqMessages.keywordPlaceholder')" :disabled="loading" @keydown.enter.prevent="loadMessages" />
        </label>
      </div>
      <Button
        v-if="kafkaTable"
        type="button"
        size="sm"
        class="kafka-load-button h-8 px-3 text-xs"
        data-testid="kafka-load-messages"
        :disabled="loading"
        :title="isMonitoring ? t('mqMessages.loadMessages') : formatShortcutTooltip(t('mqMessages.loadMessages'), loadShortcut)"
        :aria-keyshortcuts="isMonitoring ? undefined : loadAriaShortcut"
        @click="loadMessages"
      >
        {{ loading ? t("mqMessages.loading") : t("mqMessages.loadMessages") }}
      </Button>
    </div>

    <template v-if="!isKafka">
      <button type="button" class="collapse-toggle peek-advanced-toggle" @click="advancedExpanded = !advancedExpanded">
        <span class="collapse-arrow" :class="{ expanded: advancedExpanded }">&#9654;</span>
        <span>{{ t("mqMessages.advancedFilter") }}</span>
        <span v-if="(partition || offset) && !advancedExpanded" class="collapse-badge">&middot;</span>
      </button>
      <div v-if="advancedExpanded" class="peek-controls non-kafka-controls">
        <label>
          <span>{{ t("mqMessages.partition") }}</span>
          <input v-model="partition" type="number" min="0" :placeholder="t('mqMessages.partitionPlaceholderAll')" :disabled="loading" />
        </label>
        <label>
          <span>{{ t("mqMessages.offset") }}</span>
          <input v-model="offset" type="number" min="0" :placeholder="t('mqMessages.offsetPlaceholderEarliest')" :disabled="loading" />
        </label>
      </div>
    </template>

    <p v-if="appliedTimeWindow && !loading && !error" class="peek-keyword-summary" role="status" data-testid="kafka-window-summary">
      {{ t("mqMessages.kafkaWindowSummary", { order: t(appliedTimeWindow.sortOrder === "newest" ? "mqMessages.newestFirst" : "mqMessages.oldestFirst"), returned: messages.length, limit: appliedTimeWindow.limit }) }}
      <span v-if="messages.length >= appliedTimeWindow.limit" data-testid="kafka-window-limit">{{ t("mqMessages.kafkaWindowLimit") }}</span>
      <strong v-if="timeWindowChanged" data-testid="kafka-window-changed">{{ t("mqMessages.kafkaWindowChanged") }}</strong>
    </p>

    <p v-if="isKafka && loaded && appliedKeyword" class="peek-keyword-summary" role="status" data-testid="kafka-keyword-summary">
      {{ scannedCount != null ? t("mqMessages.keywordFilterSummary", { keyword: appliedKeyword, scanned: scannedCount, matched: messages.length }) : t("mqMessages.keywordFilterSummaryWithoutScanned", { keyword: appliedKeyword, matched: messages.length }) }}
    </p>

    <div v-if="isKafka && messages.length" class="message-filter-row" data-testid="kafka-message-filter">
      <MqSearchInput v-model="messageSearchQuery" :placeholder="t('mqMessages.filterLoadedPlaceholder')" :aria-label="t('mqMessages.filterLoadedPlaceholder')" :disabled="loading" data-testid="kafka-message-filter-input" />
      <span class="mq-result-count" data-testid="kafka-message-filter-count" aria-live="polite">
        {{ t("mqMessages.filterLoadedCount", { matched: filteredMessages.length, loaded: messages.length }) }}
      </span>
    </div>

    <div v-if="error" class="panel-error">{{ error }}</div>
    <div v-else-if="loading" class="message-empty" role="status">{{ t("mqMessages.messagesLoading") }}</div>
    <button v-else-if="kafkaTable && !messages.length" type="button" class="message-empty kafka-load-empty" :aria-keyshortcuts="isMonitoring ? undefined : loadAriaShortcut" data-testid="kafka-load-empty" @click="loadMessages">
      <span v-if="loaded" class="kafka-load-empty-status">{{ appliedKeyword ? t("mqMessages.noKeywordMatchingMessages", { keyword: appliedKeyword }) : t("mqMessages.noMessages") }}</span>
      <span class="kafka-load-empty-label">{{ t("mqMessages.loadMessages") }}</span>
      <kbd v-if="!isMonitoring" aria-hidden="true">{{ loadShortcutDisplay }}</kbd>
    </button>
    <div v-else-if="!messages.length" class="message-empty">{{ appliedKeyword ? t("mqMessages.noKeywordMatchingMessages", { keyword: appliedKeyword }) : t("mqMessages.noMessages") }}</div>
    <div v-else-if="!filteredMessages.length" class="message-empty" data-testid="kafka-message-filter-empty">{{ t("mqMessages.noMatchingMessages") }}</div>
    <KafkaMessageResults v-else-if="kafkaTable" v-model:protobuf="kafkaProtobuf" :messages="displayedMessages" :format-payload="messagePayload" :format-timestamp="formatMessageTimestamp" @copy="copyMessageText" />
    <div v-else class="message-list">
      <article v-for="message in displayedMessages" :key="`${message.properties?.partition ?? 'p'}-${message.messageId || message.position}`" class="message-row">
        <div class="message-meta">
          <span>#{{ message.position }}</span>
          <span v-if="message.properties?.partition != null">{{ t("mqMessages.metaPartition", { partition: message.properties.partition }) }}</span>
          <span>{{ t("mqMessages.metaOffset", { offset: message.messageId || "-" }) }}</span>
          <span v-if="message.key">{{ t("mqMessages.metaKey", { key: message.key }) }}</span>
          <span>{{ formatMessageTimestamp(message.publishTime) }}</span>
        </div>
        <div class="message-payload-section">
          <div class="message-payload-heading">
            <span>{{ t("mqMessages.messageContent") }}</span>
            <Button type="button" variant="outline" size="sm" class="message-copy-action h-7 gap-1.5 px-2 text-xs" :aria-label="`${t('grid.copy')} ${t('mqMessages.messageContent')}`" data-testid="copy-message-payload" @click="copyMessagePayload(message)">
              <Copy :size="14" aria-hidden="true" />
              {{ t("grid.copy") }}
            </Button>
          </div>
          <pre data-native-clipboard class="message-payload">{{ messagePayload(message) }}</pre>
        </div>
        <div v-if="Object.keys(message.headers || {}).length" class="message-headers">
          <div class="message-headers-heading">
            <span>{{ t("mqMessages.messageHeaders") }}</span>
            <Button type="button" variant="outline" size="sm" class="message-copy-action h-7 gap-1.5 px-2 text-xs" :aria-label="`${t('grid.copy')} ${t('mqMessages.messageHeaders')}`" data-testid="copy-message-headers" @click="copyMessageHeaders(message)">
              <Copy :size="14" aria-hidden="true" />
              {{ t("grid.copy") }}
            </Button>
          </div>
          <div class="message-headers-values">
            <span v-for="(value, key) in message.headers" :key="key">{{ key }}: {{ value }}</span>
          </div>
        </div>
        <div v-if="mqSystemKind === 'rabbitmq' && Object.keys(message.properties || {}).length" class="message-headers" data-testid="message-properties">
          <div class="message-headers-heading">
            <span>{{ t("mqMessages.messageProperties") }}</span>
            <Button type="button" variant="outline" size="sm" class="message-copy-action h-7 gap-1.5 px-2 text-xs" :aria-label="`${t('grid.copy')} ${t('mqMessages.messageProperties')}`" data-testid="copy-message-properties" @click="copyMessageProperties(message)">
              <Copy :size="14" aria-hidden="true" />
              {{ t("grid.copy") }}
            </Button>
          </div>
          <div class="message-headers-values">
            <span v-for="(value, key) in message.properties" :key="key">{{ key }}: {{ value }}</span>
          </div>
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped>
@import "./shared/mqPanel.css";

.message-browser {
  margin-top: 4px;
  padding: 14px;
  border: 1px solid var(--color-border);
  border-radius: var(--dbx-radius-fixed-6);
  background: var(--color-background-secondary);
}

.message-browser.is-kafka-table {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
}

.is-kafka-table .peek-control-row,
.is-kafka-table .message-filter-row {
  flex-shrink: 0;
  margin-bottom: 8px;
}

.is-kafka-table .peek-control-row {
  display: flex;
  align-items: flex-end;
  gap: 10px;
}

.is-kafka-table .peek-controls {
  flex: 1;
  min-width: 0;
  margin-bottom: 0;
}

.kafka-load-button {
  flex: none;
}

.is-kafka-table .message-empty {
  flex: 1;
  min-height: 140px;
  display: grid;
  place-content: center;
  justify-items: center;
  gap: 8px;
}

.message-empty.kafka-load-empty {
  border-color: var(--color-border);
  color: var(--color-text);
  cursor: pointer;
}

.kafka-load-empty:hover {
  border-color: var(--color-text-tertiary);
  background: var(--color-hover);
}

.kafka-load-empty:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: -2px;
}

.kafka-load-empty-label {
  font-weight: 600;
}

.kafka-load-empty-status {
  color: var(--color-text-secondary);
}

.kafka-load-empty kbd {
  padding: 2px 6px;
  border: 1px solid var(--color-border);
  border-radius: var(--dbx-radius-fixed-6);
  color: var(--color-text-secondary);
  font: inherit;
  font-size: 11px;
}

.is-kafka-table .peek-default-hint {
  padding: 0;
  margin-bottom: 8px;
  background: none;
  color: var(--color-text-secondary);
}

/* Flatten outer chrome when embedded in a monitoring section. */
.message-browser.is-monitoring {
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
}

/* The monitoring section grows with its content, so give the resizable panes a finite height. */
.message-browser.is-monitoring > .kafka-results {
  flex: 0 0 clamp(340px, 52vh, 500px);
}

.message-browser-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}

.message-browser-header h4 {
  margin: 0;
  color: var(--color-text);
  font-size: 14px;
  font-weight: 600;
}

.btn-sm:disabled,
.peek-controls input:disabled,
.peek-controls :deep(.message-browser-start-position[data-disabled]) {
  opacity: 0.5;
  cursor: not-allowed;
}

.peek-default-hint {
  margin: 0 0 12px;
  padding: 8px 10px;
  border-radius: var(--dbx-radius-fixed-6);
  background: color-mix(in srgb, var(--color-primary) 8%, transparent);
  color: var(--color-text-secondary);
  font-size: 12px;
  line-height: 1.5;
}

.peek-incomplete {
  margin: 0 0 12px;
  padding: 8px 10px;
  border: 1px solid var(--color-warning-border, #d99a22);
  border-radius: var(--dbx-radius-fixed-6);
  background: var(--color-warning-background, #fff6df);
  color: var(--color-warning-text, #7a4a00);
  font-size: 12px;
}

.peek-keyword-summary {
  margin: 0 0 8px;
  padding: 6px 10px;
  border: 1px solid var(--color-border);
  border-radius: var(--dbx-radius-fixed-6);
  background: color-mix(in srgb, var(--color-primary) 6%, var(--color-background));
  color: var(--color-text-secondary);
  font-size: 12px;
  line-height: 1.4;
}

.peek-controls {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: 10px;
  margin-bottom: 12px;
}

.peek-controls label {
  display: flex;
  flex-direction: column;
  gap: 5px;
  color: var(--color-text-secondary);
  font-size: 12px;
  font-weight: 500;
}

.peek-controls input:not([type="checkbox"]),
.peek-controls :deep(.message-browser-start-position) {
  height: 32px;
  width: 100%;
  padding: 7px 10px;
  box-sizing: border-box;
  border: 1px solid var(--color-border);
  border-radius: var(--dbx-radius-fixed-6);
  background: var(--color-background);
  color: var(--color-text);
  font-size: 13px;
}

.peek-controls label.peek-checkbox-control {
  flex-direction: row;
  align-items: center;
  align-self: end;
  height: 32px;
  gap: 6px;
  cursor: pointer;
}

.peek-controls input:not([type="checkbox"]):focus,
.peek-controls :deep(.message-browser-start-position:focus-visible) {
  outline: none;
  border-color: var(--color-primary);
  box-shadow: 0 0 0 2px var(--color-primary-alpha);
}

.non-kafka-controls {
  margin-top: 6px;
}

.message-filter-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 12px;
}

.message-filter-row :deep(.mq-search-input) {
  width: min(420px, 100%);
  flex: 1;
}

.collapse-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0;
  border: none;
  background: none;
  color: var(--color-text-secondary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  user-select: none;
}

.peek-advanced-toggle {
  margin-bottom: 10px;
}

.collapse-arrow {
  display: inline-block;
  font-size: 10px;
  transition: transform 0.15s;
}

.collapse-arrow.expanded {
  transform: rotate(90deg);
}

.collapse-badge {
  color: var(--color-primary);
  font-weight: 700;
}

.panel-error {
  padding: 10px 14px;
  border-radius: var(--dbx-radius-fixed-6);
  background: var(--color-error-bg);
  color: var(--color-error);
  font-size: 13px;
}

.message-empty {
  padding: 18px;
  border: 1px dashed var(--color-border);
  border-radius: var(--dbx-radius-fixed-6);
  color: var(--color-text-tertiary);
  text-align: center;
  font-size: 13px;
}

.message-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: 360px;
  overflow: auto;
}

/* Monitoring page already scrolls via .stats-container — avoid a second vertical bar. */
.message-browser.is-monitoring .message-list {
  max-height: none;
  overflow: visible;
}

.message-row {
  padding: 10px 12px;
  border: 1px solid var(--color-border);
  border-radius: var(--dbx-radius-fixed-6);
  background: var(--color-background);
}

.message-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  color: var(--color-text-tertiary);
  font-size: 12px;
}

.message-meta span:first-child {
  color: var(--color-primary);
  font-weight: 700;
}

.message-copy-action {
  flex-shrink: 0;
}

.message-payload-section,
.message-headers {
  margin-top: 8px;
}

.message-payload-heading,
.message-headers-heading,
.message-headers-values {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.message-payload-heading,
.message-headers-heading {
  color: var(--color-text-secondary);
  font-size: 12px;
  font-weight: 600;
}

.message-payload-heading .message-copy-action,
.message-headers-heading .message-copy-action {
  margin-left: auto;
}

.message-payload {
  margin: 6px 0 0;
  padding: 10px;
  max-height: 160px;
  overflow: auto;
  border-radius: var(--dbx-radius-fixed-6);
  background: var(--color-background-tertiary, var(--color-background-secondary));
  color: var(--color-text);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}

.message-headers-heading {
  margin-bottom: 6px;
}

.message-headers-values span {
  padding: 2px 6px;
  border: 1px solid var(--color-border);
  border-radius: var(--dbx-radius-fixed-4);
  color: var(--color-text-secondary);
  background: var(--color-background-secondary);
  font-size: 12px;
}

@media (min-width: 721px) {
  .peek-controls label.peek-keyword-control {
    grid-column: span 2;
  }
}

@media (max-width: 720px) {
  .peek-controls {
    grid-template-columns: 1fr;
  }
}
</style>
