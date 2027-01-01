<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { formatError } from "@/lib/backend/errorUtils";
import { mqDeleteSubscription, mqGetKafkaConsumerGroupSnapshot } from "@/lib/backend/api";
import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";
import DangerConfirmDialog from "@/components/editor/DangerConfirmDialog.vue";
import TruncatedTextTooltip from "@/components/ui/TruncatedTextTooltip.vue";
import type { KafkaConsumerGroupSummary, KafkaConsumerGroupPartitionLag } from "@/types/mq";
import MqPanelToolbar from "./shared/MqPanelToolbar.vue";
import MqSearchInput from "./shared/MqSearchInput.vue";
import KafkaTableBody from "./shared/KafkaTableBody.vue";

const GROUP_COLUMN_WIDTHS_STORAGE_KEY = "dbx-mq-kafka-consumer-group-column-widths";

const groupColumns = [
  { key: "groupId", labelKey: "mqKafkaConsumerGroups.groupId", minWidth: 160, defaultWidth: 280 },
  { key: "state", labelKey: "mqKafkaConsumerGroups.state", minWidth: 80, defaultWidth: 110 },
  { key: "members", labelKey: "mqKafkaConsumerGroups.members", minWidth: 80, defaultWidth: 110 },
  { key: "topics", labelKey: "mqKafkaConsumerGroups.topics", minWidth: 140, defaultWidth: 240 },
  { key: "totalLag", labelKey: "mqKafkaConsumerGroups.totalLag", minWidth: 90, defaultWidth: 120 },
] as const;

type GroupColumn = (typeof groupColumns)[number];
type GroupColumnKey = GroupColumn["key"];

function loadGroupColumnWidths(): Partial<Record<GroupColumnKey, number>> {
  try {
    const parsed: unknown = JSON.parse(safeLocalStorageGet(GROUP_COLUMN_WIDTHS_STORAGE_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const widths: Partial<Record<GroupColumnKey, number>> = {};
    for (const column of groupColumns) {
      const width = (parsed as Record<string, unknown>)[column.key];
      if (typeof width === "number" && Number.isFinite(width) && width > 0) {
        widths[column.key] = Math.max(column.minWidth, Math.round(width));
      }
    }
    return widths;
  } catch {
    // Corrupt or unavailable storage must not prevent the consumer group list from opening.
    return {};
  }
}

interface Props {
  connectionId: string;
  readOnly?: boolean;
  confirmWrite?: (operation: string) => Promise<boolean>;
}

const props = defineProps<Props>();
const emit = defineEmits<{
  navigateSubscriptions: [topic: string];
}>();
const { t } = useI18n();

const groupViewport = ref<HTMLElement>();
const partitionViewport = ref<HTMLElement>();
const groups = shallowRef<KafkaConsumerGroupSummary[]>([]);
const selectedGroupId = ref<string>();
const searchKeyword = ref("");
const loading = ref(false);
const error = ref<string>();
const deleteTarget = ref<string>();
const deleteError = ref<string>();
const deleting = ref(false);
let loadSequence = 0;

const groupColumnWidths = ref<Partial<Record<GroupColumnKey, number>>>(loadGroupColumnWidths());
const resizingGroupColumn = ref<GroupColumnKey | null>(null);
const groupsHeaderRow = ref<HTMLTableRowElement | null>(null);
let stopGroupColumnResize: (() => void) | undefined;

function effectiveGroupColumnWidth(column: GroupColumn): number {
  return groupColumnWidths.value[column.key] ?? column.defaultWidth;
}

const groupsTableStyle = computed(() => ({
  width: `${groupColumns.reduce((sum, column) => sum + effectiveGroupColumnWidth(column), 0)}px`,
}));

function startGroupColumnResize(column: GroupColumn, event: MouseEvent) {
  if (event.button !== 0) return;
  const headerRow = groupsHeaderRow.value;
  if (!headerRow) return;
  stopGroupColumnResize?.();
  event.preventDefault();
  const measured: Partial<Record<GroupColumnKey, number>> = {};
  for (const cell of Array.from(headerRow.querySelectorAll<HTMLElement>("th[data-column]"))) {
    const key = cell.dataset.column as GroupColumnKey | undefined;
    const config = groupColumns.find((item) => item.key === key);
    const width = Math.round(cell.getBoundingClientRect().width);
    if (config && width > 0) measured[config.key] = Math.max(config.minWidth, width);
  }
  if (Object.keys(measured).length) groupColumnWidths.value = measured;
  const startX = event.clientX;
  const startWidth = effectiveGroupColumnWidth(column);
  const previousCursor = document.body.style.cursor;
  const previousUserSelect = document.body.style.userSelect;
  document.body.style.cursor = "col-resize";
  document.body.style.userSelect = "none";
  resizingGroupColumn.value = column.key;

  const onMove = (moveEvent: MouseEvent) => {
    groupColumnWidths.value = {
      ...groupColumnWidths.value,
      [column.key]: Math.max(column.minWidth, Math.round(startWidth + moveEvent.clientX - startX)),
    };
  };
  const cleanup = () => {
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
    window.removeEventListener("blur", cleanup);
    document.body.style.cursor = previousCursor;
    document.body.style.userSelect = previousUserSelect;
    resizingGroupColumn.value = null;
    stopGroupColumnResize = undefined;
  };
  const onUp = (upEvent: MouseEvent) => {
    onMove(upEvent);
    safeLocalStorageSet(GROUP_COLUMN_WIDTHS_STORAGE_KEY, JSON.stringify(groupColumnWidths.value));
    cleanup();
  };
  stopGroupColumnResize = cleanup;
  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
  window.addEventListener("blur", cleanup);
}

const sortedGroups = computed(() => {
  return [...groups.value].sort((left, right) => {
    if (left.lagAvailable !== right.lagAvailable) return left.lagAvailable ? -1 : 1;
    if (left.lagAvailable && right.lagAvailable && left.totalLag !== right.totalLag) {
      return (right.totalLag ?? 0) - (left.totalLag ?? 0);
    }
    return left.groupId.localeCompare(right.groupId);
  });
});

const filteredGroups = computed(() => {
  const keyword = searchKeyword.value.trim().toLowerCase();
  if (!keyword) return sortedGroups.value;
  return sortedGroups.value.filter((group) => {
    return group.groupId.toLowerCase().includes(keyword) || group.topics.some((topic) => topic.toLowerCase().includes(keyword));
  });
});

const selectedGroup = computed(() => groups.value.find((group) => group.groupId === selectedGroupId.value));

watch(filteredGroups, (nextGroups) => {
  if (!nextGroups.length || nextGroups.some((group) => group.groupId === selectedGroupId.value)) return;
  selectedGroupId.value = nextGroups[0].groupId;
});

function partitionKey(row: KafkaConsumerGroupPartitionLag) {
  return `${row.topic}:${row.partition}`;
}

watch(searchKeyword, () => {
  if (groupViewport.value) groupViewport.value.scrollTop = 0;
});
watch(selectedGroupId, () => {
  if (partitionViewport.value) partitionViewport.value.scrollTop = 0;
});

async function loadGroups() {
  const sequence = ++loadSequence;
  loading.value = true;
  error.value = undefined;
  try {
    const snapshot = await mqGetKafkaConsumerGroupSnapshot(props.connectionId);
    if (sequence !== loadSequence) return;
    groups.value = snapshot.groups;
    if (!selectedGroup.value) selectedGroupId.value = sortedGroups.value[0]?.groupId;
  } catch (e: unknown) {
    if (sequence === loadSequence) error.value = formatError(e);
  } finally {
    if (sequence === loadSequence) loading.value = false;
  }
}

async function deleteGroup() {
  const groupId = deleteTarget.value;
  if (!groupId || props.readOnly || deleting.value || !props.confirmWrite) return;
  const connectionId = props.connectionId;
  deleting.value = true;
  deleteError.value = undefined;
  try {
    const approved = await props.confirmWrite(t("mqKafkaConsumerGroups.confirmDelete", { name: groupId }));
    if (!approved || props.readOnly || props.connectionId !== connectionId || deleteTarget.value !== groupId) return;
    // The Kafka adapter deletes by group ID and ignores the topic reference.
    await mqDeleteSubscription(connectionId, { tenant: "", namespace: "", topic: "", persistent: true }, groupId, false);
    if (props.connectionId !== connectionId || deleteTarget.value !== groupId) return;
    deleteTarget.value = undefined;
    await loadGroups();
  } catch (error: unknown) {
    if (props.connectionId === connectionId && deleteTarget.value === groupId) deleteError.value = formatError(error);
  } finally {
    deleting.value = false;
  }
}

function formatNumber(value: number | undefined): string {
  return value === undefined ? "-" : value.toLocaleString();
}

function openTopicSubscriptions(topic: string) {
  emit("navigateSubscriptions", topic);
}

watch(
  () => props.connectionId,
  () => {
    groups.value = [];
    selectedGroupId.value = undefined;
    deleteTarget.value = undefined;
    deleteError.value = undefined;
    searchKeyword.value = "";
    void loadGroups();
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  deleteTarget.value = undefined;
  stopGroupColumnResize?.();
});
</script>

<template>
  <div class="kafka-consumer-groups-panel">
    <MqPanelToolbar :title="t('mqKafkaConsumerGroups.title')">
      <template #left-extra>
        <MqSearchInput v-model="searchKeyword" :placeholder="t('mqKafkaConsumerGroups.searchPlaceholder')" :disabled="loading && !groups.length" />
        <span v-if="groups.length" class="mq-result-count" data-testid="kafka-consumer-group-count">{{ filteredGroups.length }} / {{ groups.length }}</span>
      </template>
      <template #actions>
        <button class="mq-btn-secondary" :disabled="loading" @click="loadGroups">
          {{ loading ? t("mqKafkaConsumerGroups.refreshing") : t("mqKafkaConsumerGroups.refresh") }}
        </button>
      </template>
    </MqPanelToolbar>

    <div v-if="error" class="panel-error" role="alert">{{ error }}</div>
    <div v-else-if="loading && !groups.length" class="panel-placeholder">{{ t("mqKafkaConsumerGroups.loading") }}</div>
    <div v-else-if="!groups.length" class="panel-placeholder">{{ t("mqKafkaConsumerGroups.empty") }}</div>
    <div v-else-if="!filteredGroups.length" class="panel-placeholder">{{ t("mqKafkaConsumerGroups.noMatches") }}</div>

    <div v-else class="consumer-groups-content">
      <div ref="groupViewport" class="groups-table-wrap">
        <table :aria-rowcount="filteredGroups.length + 1" data-testid="kafka-consumer-groups-table" :style="groupsTableStyle">
          <colgroup>
            <col v-for="column in groupColumns" :key="column.key" :style="{ width: `${effectiveGroupColumnWidth(column)}px` }" />
          </colgroup>
          <thead>
            <tr ref="groupsHeaderRow">
              <th v-for="column in groupColumns" :key="column.key" :class="{ 'number-cell': column.key === 'totalLag' }" :data-column="column.key">
                <span class="group-header-label">{{ t(column.labelKey) }}</span>
                <div class="group-column-resize-handle" :class="{ resizing: resizingGroupColumn === column.key }" data-column-resize-handle :title="t('nacos.resizeColumn')" @mousedown.stop="startGroupColumnResize(column, $event)" @click.stop @dblclick.stop />
              </th>
            </tr>
          </thead>
          <KafkaTableBody :rows="filteredGroups" :viewport="groupViewport" key-field="groupId" :columns="5" :row-height="42" #default="{ row: group, rowIndex }">
            <tr :aria-rowindex="rowIndex" :class="{ selected: group.groupId === selectedGroupId }" :data-group-id="group.groupId" @click="selectedGroupId = group.groupId">
              <td class="group-id-cell">
                <TruncatedTextTooltip :text="group.groupId" class="group-id-text" side="top" :delay="150" />
                <span v-if="group.error" class="partial-warning" :title="group.error" :aria-label="t('mqKafkaConsumerGroups.partialData')">!</span>
              </td>
              <td>
                <span class="state-badge">{{ group.state || "UNKNOWN" }}</span>
              </td>
              <td>{{ formatNumber(group.memberCount) }}</td>
              <td class="topics-cell" :title="group.topics.join(', ')">{{ group.topics.length ? group.topics.join(", ") : "-" }}</td>
              <td class="number-cell" :class="{ 'lag-positive': group.lagAvailable && (group.totalLag ?? 0) > 0 }">
                {{ group.lagAvailable ? formatNumber(group.totalLag) : "-" }}
              </td>
            </tr>
          </KafkaTableBody>
        </table>
      </div>

      <section v-if="selectedGroup" class="group-detail" data-testid="kafka-consumer-group-detail">
        <div class="detail-header">
          <div>
            <h4>{{ selectedGroup.groupId }}</h4>
            <p>{{ t("mqKafkaConsumerGroups.partitionDetail") }}</p>
          </div>
          <div class="flex shrink-0 items-center gap-2">
            <span v-if="selectedGroup.error" class="detail-warning" :title="selectedGroup.error">{{ t("mqKafkaConsumerGroups.partialData") }}</span>
            <button
              v-if="confirmWrite"
              type="button"
              class="mq-btn-sm mq-btn-danger"
              :disabled="readOnly || deleting"
              @click="
                deleteError = undefined;
                deleteTarget = selectedGroup.groupId;
              "
            >
              {{ t("mqKafkaConsumerGroups.deleteGroup") }}
            </button>
          </div>
        </div>

        <div v-if="!selectedGroup.partitions.length" class="detail-empty">{{ t("mqKafkaConsumerGroups.noCommittedOffsets") }}</div>
        <div v-else ref="partitionViewport" class="partition-table-wrap">
          <table :aria-rowcount="selectedGroup.partitions.length + 1">
            <thead>
              <tr>
                <th>{{ t("mqKafkaConsumerGroups.topic") }}</th>
                <th class="number-cell">{{ t("mqKafkaConsumerGroups.partition") }}</th>
                <th>{{ t("mqKafkaConsumerGroups.consumerHost") }}</th>
                <th>{{ t("mqKafkaConsumerGroups.leaderHost") }}</th>
                <th class="number-cell">{{ t("mqKafkaConsumerGroups.committedOffset") }}</th>
                <th class="number-cell">{{ t("mqKafkaConsumerGroups.logEndOffset") }}</th>
                <th class="number-cell">{{ t("mqKafkaConsumerGroups.lag") }}</th>
              </tr>
            </thead>
            <KafkaTableBody :rows="selectedGroup.partitions" :viewport="partitionViewport" :key-field="partitionKey" :columns="7" :row-height="40" #default="{ row: partition, rowIndex }">
              <tr :aria-rowindex="rowIndex">
                <td>
                  <button
                    type="button"
                    class="topic-link"
                    :data-topic="partition.topic"
                    :title="t('mqKafkaConsumerGroups.openTopicSubscriptions', { topic: partition.topic })"
                    :aria-label="t('mqKafkaConsumerGroups.openTopicSubscriptions', { topic: partition.topic })"
                    @click="openTopicSubscriptions(partition.topic)"
                  >
                    {{ partition.topic }}
                  </button>
                </td>
                <td class="number-cell">{{ partition.partition }}</td>
                <td class="host-cell" :title="partition.consumerHost || undefined">{{ partition.consumerHost || "-" }}</td>
                <td class="host-cell" :title="partition.leaderHost || undefined">{{ partition.leaderHost || "-" }}</td>
                <td class="number-cell">{{ formatNumber(partition.currentOffset) }}</td>
                <td class="number-cell">{{ formatNumber(partition.endOffset) }}</td>
                <td class="number-cell" :class="{ 'lag-positive': (partition.lag ?? 0) > 0 }">{{ formatNumber(partition.lag) }}</td>
              </tr>
            </KafkaTableBody>
          </table>
        </div>
      </section>
    </div>
    <DangerConfirmDialog
      v-if="deleteTarget"
      :open="true"
      :title="t('mqKafkaConsumerGroups.deleteGroup')"
      :message="t('mqKafkaConsumerGroups.confirmDelete', { name: deleteTarget ?? '' })"
      :details-text="deleteError"
      :confirm-label="t('mqKafkaConsumerGroups.deleteGroup')"
      :loading="deleting"
      :close-on-confirm="false"
      initial-focus="cancel"
      @update:open="(open) => !open && (deleteTarget = undefined)"
      @confirm="deleteGroup"
    />
  </div>
</template>

<style scoped>
@import "./shared/mqPanel.css";

.kafka-consumer-groups-panel {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.panel-placeholder,
.panel-error {
  padding: 24px;
  text-align: center;
  color: var(--color-text-secondary);
}

.panel-error {
  color: var(--color-error);
}

.consumer-groups-content {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-rows: minmax(180px, 46%) minmax(180px, 1fr);
}

.groups-table-wrap,
.partition-table-wrap {
  min-height: 0;
  overflow: auto;
}

.groups-table-wrap {
  border-bottom: 1px solid var(--color-border);
}

table {
  width: 100%;
  min-width: 100%;
  border-collapse: collapse;
  table-layout: fixed;
}

thead {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--color-background-secondary);
}

th,
td {
  padding: 9px 12px;
  border-bottom: 1px solid var(--color-border-light, var(--color-border));
  text-align: left;
  font-size: 13px;
}

th {
  color: var(--color-text-secondary);
  font-weight: 600;
}

th {
  position: relative;
}

.group-header-label {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.group-column-resize-handle {
  position: absolute;
  top: 0;
  right: -4px;
  width: 8px;
  height: 100%;
  cursor: col-resize;
  z-index: 2;
}

.group-column-resize-handle::after {
  content: "";
  position: absolute;
  top: 8px;
  bottom: 8px;
  left: 3px;
  width: 1px;
  background: var(--color-border);
  transition:
    background 0.15s ease,
    width 0.15s ease;
}

.group-column-resize-handle:hover::after,
.group-column-resize-handle.resizing::after {
  left: 2px;
  width: 2px;
  background: var(--color-primary);
}

.groups-table-wrap tbody tr {
  cursor: pointer;
}

.groups-table-wrap tbody tr:hover {
  background: var(--color-hover);
}

.groups-table-wrap tbody tr.selected {
  background: var(--color-primary-alpha);
}

.group-id-cell {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-weight: 500;
}

.group-id-text,
.topics-cell,
.host-cell {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.group-id-text {
  min-width: 0;
}

.state-badge {
  display: inline-block;
  padding: 2px 7px;
  line-height: 15px;
  border-radius: var(--dbx-radius-fixed-4);
  background: var(--color-background-secondary);
  color: var(--color-text-secondary);
  font-size: 11px;
}

.partial-warning {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex: 0 0 16px;
  border-radius: 50%;
  background: var(--color-warning);
  color: #fff;
  font-size: 11px;
  font-weight: 700;
}

.number-cell {
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.lag-positive {
  color: var(--color-warning);
  font-weight: 600;
}

.group-detail {
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.detail-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--color-border);
}

.detail-header h4,
.detail-header p {
  margin: 0;
}

.detail-header h4 {
  font-size: 14px;
}

.detail-header p {
  margin-top: 2px;
  color: var(--color-text-secondary);
  font-size: 12px;
}

.detail-warning {
  color: var(--color-warning);
  font-size: 12px;
}

.detail-empty {
  padding: 24px;
  text-align: center;
  color: var(--color-text-secondary);
}

.topic-link {
  max-width: 100%;
  overflow: hidden;
  vertical-align: middle;
  white-space: nowrap;
  text-overflow: ellipsis;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--color-primary);
  font: inherit;
  cursor: pointer;
  text-decoration: underline;
  text-decoration-color: transparent;
  text-underline-offset: 2px;
}

.topic-link:hover {
  text-decoration-color: currentColor;
}

.topic-link:focus-visible {
  border-radius: var(--dbx-radius-fixed-4);
  outline: 2px solid var(--color-primary);
  outline-offset: 2px;
}

@media (max-height: 620px) {
  .consumer-groups-content {
    grid-template-rows: minmax(150px, 42%) minmax(150px, 1fr);
  }
}
</style>
