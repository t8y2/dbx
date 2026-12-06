<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Copy } from "@lucide/vue";
import { SplitterGroup, SplitterPanel, SplitterResizeHandle, TabsContent, TabsList, TabsRoot, TabsTrigger } from "reka-ui";
import { Button } from "@/components/ui/button";
import { isPlainClipboardShortcut } from "@/lib/common/clipboard";
import { formatJsonSource } from "@/lib/common/safeJsonFormat";
import { formatHeadersPreview, formatHeadersTooltip } from "@/lib/mq/kafkaScanUtils";
import type { PeekedMessage } from "@/types/mq";

const props = defineProps<{
  messages: PeekedMessage[];
  formatPayload: (message: PeekedMessage) => string;
  formatTimestamp: (timestamp?: string) => string;
  pageSize?: number;
}>();
const emit = defineEmits<{ copy: [text: string] }>();
const { t } = useI18n();
const radioName = useId();
const selectedId = ref<string>();
const activeTab = ref("value");
const showRaw = ref(false);
const detailContent = ref<HTMLElement>();
const currentPage = ref(1);
const activePageSize = computed(() => Math.max(10, props.pageSize ?? 50));
const totalPages = computed(() => Math.max(1, Math.ceil(props.messages.length / activePageSize.value)));
const pagedMessages = computed(() => {
  const start = (currentPage.value - 1) * activePageSize.value;
  return props.messages.slice(start, start + activePageSize.value);
});

watch(
  () => [props.messages.length, activePageSize.value],
  () => {
    if (currentPage.value > totalPages.value) {
      currentPage.value = 1;
    }
  },
);

function messageId(message: PeekedMessage): string {
  // Offsets are unique only within a partition. Keep their original string precision.
  return `${message.properties.partition ?? ""}:${message.messageId || message.position}`;
}

const selected = computed(() => pagedMessages.value.find((message) => messageId(message) === selectedId.value) ?? pagedMessages.value[0]);
const selectedValueTruncated = computed(() => selected.value?.properties?.valueTruncated === "true");
const originalValue = computed(() => (selected.value ? props.formatPayload(selected.value) : ""));
const formattedValue = computed(() => {
  const text = originalValue.value;
  // Keep very large records readable without blocking selection on formatting.
  if (text.length > 500_000 || !/^\s*[[{]/.test(text)) return undefined;
  try {
    return formatJsonSource(text, 2);
  } catch {
    return undefined;
  }
});
const displayedValue = computed(() => (showRaw.value ? originalValue.value : (formattedValue.value ?? originalValue.value)));
const headerEntries = computed(() => Object.entries(selected.value?.headers ?? {}));
const detailLabel = computed(() => {
  if (activeTab.value === "key") return t("mqMessages.tableKey");
  if (activeTab.value === "headers") return t("mqMessages.messageHeaders");
  return t("mqMessages.kafkaValue");
});
const copyText = computed(() => {
  if (activeTab.value === "key") return selected.value?.key;
  if (activeTab.value === "headers") return headerEntries.value.length ? JSON.stringify(selected.value?.headers, null, 2) : undefined;
  return displayedValue.value;
});

watch(
  selected,
  (message) => {
    if (message) selectedId.value = messageId(message);
  },
  { immediate: true },
);
watch([selectedId, activeTab, showRaw], async () => {
  await nextTick();
  detailContent.value?.scrollTo(0, 0);
});

function selectRow(event: MouseEvent, message: PeekedMessage) {
  selectedId.value = messageId(message);
  (event.currentTarget as HTMLTableRowElement).querySelector("input")?.focus({ preventScroll: true });
}

function handleDetailKeydown(event: KeyboardEvent) {
  const selectAll = isPlainClipboardShortcut(event, "a");
  const copy = isPlainClipboardShortcut(event, "c");
  if (!selectAll && !copy) return;
  const payload = detailContent.value?.querySelector('[data-state="active"] [data-native-clipboard]');
  const selection = window.getSelection();
  if (!payload || !selection) return;

  if (selectAll) {
    event.preventDefault();
    event.stopPropagation();
    const range = document.createRange();
    range.selectNodeContents(payload);
    selection.removeAllRanges();
    selection.addRange(range);
  } else if (!selection.isCollapsed && payload.contains(selection.anchorNode) && payload.contains(selection.focusNode)) {
    event.preventDefault();
    event.stopPropagation();
    emit("copy", selection.toString());
  }
}

function preview(text?: string): string {
  if (text == null || text === "") return "—";
  // Bound each cell's DOM text, including base64, independently of the full detail.
  const prefix = text.slice(0, 180).replace(/\s+/g, " ");
  return text.length > 180 ? `${prefix}…` : prefix;
}
</script>

<template>
  <SplitterGroup direction="vertical" class="kafka-results" data-testid="kafka-message-results">
    <SplitterPanel :default-size="43" :min-size="22">
      <div class="results-pane">
        <div class="results-scroll">
          <table class="results-table" :aria-label="t('mqMessages.messageList')">
            <colgroup>
              <col class="partition-col" />
              <col class="offset-col" />
              <col />
              <col />
              <col class="headers-col" />
              <col class="time-col" />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">{{ t("mqMessages.partition") }}</th>
                <th scope="col">{{ t("mqMessages.offset") }}</th>
                <th scope="col">{{ t("mqMessages.tableKey") }}</th>
                <th scope="col">{{ t("mqMessages.kafkaValue") }}</th>
                <th scope="col">{{ t("mqMessages.messageHeaders") }}</th>
                <th scope="col">{{ t("mqMessages.kafkaTimestampColumn") }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="message in pagedMessages" :key="messageId(message)" :data-selected="message === selected" @click="selectRow($event, message)">
                <td>
                  <input
                    class="sr-only"
                    type="radio"
                    :name="radioName"
                    :checked="message === selected"
                    :aria-label="`${t('mqMessages.metaPartition', { partition: message.properties.partition ?? '—' })}, ${t('mqMessages.metaOffset', { offset: message.messageId ?? '—' })}`"
                    @change="selectedId = messageId(message)"
                  />
                  {{ message.properties.partition ?? "—" }}
                </td>
                <td>{{ message.messageId ?? "—" }}</td>
                <td>{{ preview(message.key) }}</td>
                <td>{{ preview(message.payloadText ?? message.payloadBase64) }}</td>
                <td :title="formatHeadersTooltip(message.headers)">{{ formatHeadersPreview(message.headers) }}</td>
                <td>{{ formatTimestamp(message.publishTime) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-if="totalPages > 1" class="results-pagination" data-testid="kafka-results-pagination">
          <span class="pagination-info">
            {{ t("mqMessages.kafkaPaginationInfo", { page: currentPage, totalPages, total: messages.length.toLocaleString() }) }}
          </span>
          <div class="pagination-actions">
            <Button type="button" variant="outline" size="sm" class="h-6 px-2 text-xs" :disabled="currentPage <= 1" @click="currentPage--">
              {{ t("common.previous") }}
            </Button>
            <Button type="button" variant="outline" size="sm" class="h-6 px-2 text-xs" :disabled="currentPage >= totalPages" @click="currentPage++">
              {{ t("common.next") }}
            </Button>
          </div>
        </div>
      </div>
    </SplitterPanel>
    <SplitterResizeHandle class="results-divider" :aria-label="t('mqMessages.kafkaResizePreview')" />
    <SplitterPanel :min-size="30">
      <TabsRoot v-if="selected" v-model="activeTab" class="record-detail">
        <div class="detail-toolbar">
          <TabsList class="detail-tabs" :aria-label="t('mqMessages.messageDetails')">
            <TabsTrigger value="key">{{ t("mqMessages.tableKey") }}</TabsTrigger>
            <TabsTrigger value="value">{{ t("mqMessages.kafkaValue") }}</TabsTrigger>
            <TabsTrigger value="headers">
              {{ t("mqMessages.messageHeaders") }} <span class="header-count" aria-hidden="true">{{ headerEntries.length }}</span>
            </TabsTrigger>
          </TabsList>
          <div class="detail-actions">
            <span v-if="activeTab === 'value' && selectedValueTruncated" class="truncated-badge" data-testid="kafka-value-truncated-badge">
              {{ t("mqMessages.kafkaValueTruncatedBadge") }}
            </span>
            <Button v-if="activeTab === 'value' && formattedValue !== undefined" type="button" variant="ghost" size="sm" class="h-7 px-2 text-xs" :aria-pressed="showRaw" @click="showRaw = !showRaw">
              {{ t("mqMessages.kafkaRaw") }}
            </Button>
            <Button type="button" variant="outline" size="sm" class="h-7 gap-1.5 px-2 text-xs" :disabled="copyText === undefined" :aria-label="`${t('grid.copy')} ${detailLabel}`" @click="copyText !== undefined && emit('copy', copyText)">
              <Copy :size="14" aria-hidden="true" />
              {{ t("grid.copy") }}
            </Button>
          </div>
        </div>
        <div ref="detailContent" class="detail-scroll" @keydown="handleDetailKeydown">
          <TabsContent value="key">
            <pre v-if="selected.key" data-testid="kafka-message-key" tabindex="0" data-native-clipboard>{{ selected.key }}</pre>
            <p v-else class="detail-empty">—</p>
          </TabsContent>
          <TabsContent value="value">
            <pre v-if="displayedValue" data-testid="kafka-message-value" tabindex="0" data-native-clipboard>{{ displayedValue }}</pre>
            <p v-else class="detail-empty">—</p>
          </TabsContent>
          <TabsContent value="headers">
            <dl v-if="headerEntries.length" class="headers-list" tabindex="0" data-native-clipboard>
              <template v-for="[key, value] in headerEntries" :key="key">
                <dt>{{ key }}</dt>
                <dd>{{ value }}</dd>
              </template>
            </dl>
            <p v-else class="detail-empty">—</p>
          </TabsContent>
        </div>
      </TabsRoot>
    </SplitterPanel>
  </SplitterGroup>
</template>

<style scoped>
.kafka-results {
  flex: 1;
  min-height: 340px;
  border: 1px solid var(--color-border);
  border-radius: var(--dbx-radius-fixed-6);
  overflow: hidden;
  background: var(--color-background);
}

.results-pane,
.record-detail {
  height: 100%;
  display: flex;
  flex-direction: column;
}

.results-scroll {
  flex: 1;
  min-height: 0;
}

.results-pagination {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 10px;
  border-top: 1px solid var(--color-border);
  background: var(--color-background-secondary);
  font-size: 11px;
  color: var(--color-text-secondary);
}

.pagination-actions {
  display: flex;
  gap: 6px;
}

.truncated-badge {
  padding: 2px 6px;
  border-radius: 4px;
  border: 1px solid var(--color-warning-border, #d99a22);
  background: var(--color-warning-background, #fff6df);
  color: var(--color-warning-text, #7a4a00);
  font-size: 11px;
}

.headers-col {
  width: 180px;
}

.results-scroll,
.detail-scroll {
  overflow: auto;
  overscroll-behavior: contain;
}

.results-table {
  width: 100%;
  min-width: 600px;
  table-layout: fixed;
  border-spacing: 0;
  font-size: 12px;
  line-height: 1.4;
}

.partition-col {
  width: 84px;
}
.offset-col {
  width: 154px;
}
.time-col {
  width: 174px;
}

.results-table th,
.results-table td {
  padding: 6px 10px;
  text-align: left;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  border-bottom: 1px solid var(--color-border);
}

.results-table th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--color-background-secondary);
  color: var(--color-text-secondary);
  font-weight: 600;
}

.results-table td {
  font-family: var(--font-mono, monospace);
}

.results-table tbody tr {
  cursor: pointer;
}

.results-table tbody tr:hover {
  background: var(--color-background-secondary);
}

.results-table tbody tr[data-selected="true"] {
  background: color-mix(in srgb, var(--color-primary) 14%, var(--color-background));
}

.results-table tbody tr[data-selected="true"] td:first-child {
  box-shadow: inset 2px 0 var(--color-primary);
}

.results-table tr:has(input:focus-visible) {
  outline: 1px solid var(--color-primary);
  outline-offset: -1px;
}

.results-divider {
  flex: none;
  height: 8px;
  display: grid;
  place-items: center;
  border-block: 1px solid var(--color-border);
  background: var(--color-background-secondary);
}

.results-divider::after {
  content: "";
  width: 24px;
  height: 2px;
  border-radius: 2px;
  background: var(--color-text-tertiary);
}

.results-divider:hover::after,
.results-divider:focus-visible::after {
  background: var(--color-primary);
}

.record-detail {
  display: flex;
  flex-direction: column;
}

.detail-toolbar,
.detail-tabs,
.detail-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.detail-toolbar {
  justify-content: space-between;
  padding: 4px 8px;
  border-bottom: 1px solid var(--color-border);
  flex-wrap: wrap;
}

.detail-tabs button {
  min-height: 28px;
  padding: 3px 8px;
  font-size: 12px;
  color: var(--color-text-secondary);
  border-radius: var(--dbx-radius-fixed-6);
}

.detail-tabs button[data-state="active"],
.detail-actions button[aria-pressed="true"] {
  color: var(--color-primary);
  background: color-mix(in srgb, var(--color-primary) 10%, var(--color-background));
}

.header-count {
  display: inline-block;
  min-width: 16px;
  margin-inline-start: 4px;
  padding: 0 4px;
  border-radius: 8px;
  background: var(--color-background-secondary);
  color: var(--color-text-secondary);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  line-height: 16px;
  text-align: center;
}

.detail-scroll {
  flex: 1;
  min-height: 0;
}

.detail-scroll pre,
.headers-list {
  margin: 0;
  padding: 10px 12px;
  font: 13px / 1.6 var(--font-mono, monospace);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  user-select: text;
}

.headers-list {
  display: grid;
  grid-template-columns: minmax(100px, 25%) minmax(0, 1fr);
  gap: 6px 16px;
}

.headers-list dt,
.detail-empty {
  color: var(--color-text-secondary);
}

.headers-list dd {
  margin: 0;
}
.detail-empty {
  padding: 10px 12px;
}
</style>
