<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from "vue";
import { RecycleScroller } from "vue-virtual-scroller";
import "vue-virtual-scroller/dist/vue-virtual-scroller.css";
import { useI18n } from "vue-i18n";
import type { TopicInfo, TopicRef, TopicStats } from "@/types/mq";
import { mqGetTopicStats } from "@/lib/backend/api";
import { formatError } from "@/lib/backend/errorUtils";
import { extractKafkaPartitionRows } from "@/lib/mq/kafkaTopicStats";
import RocketMqTopicSelect from "./shared/RocketMqTopicSelect.vue";
import MessageBrowser from "./MessageBrowser.vue";
import MqSearchInput from "./shared/MqSearchInput.vue";
import SendMessagePanel from "./SendMessagePanel.vue";
import KafkaTableBody from "./shared/KafkaTableBody.vue";

interface Props {
  connectionId: string;
  tenant?: string;
  namespace?: string;
  topic?: TopicInfo;
  readOnly?: boolean;
  canSendMessage?: boolean;
}

const props = defineProps<Props>();
const emit = defineEmits<{
  topicSelected: [topic: TopicInfo | undefined];
}>();
const { t } = useI18n();

const topicSelector = ref<InstanceType<typeof RocketMqTopicSelect>>();
const topics = ref<TopicInfo[]>([]);
const messageBrowser = ref<InstanceType<typeof MessageBrowser>>();
const topicSearch = ref("");
const visibleTopics = computed(() => {
  const keyword = topicSearch.value.trim().toLowerCase();
  return keyword ? topics.value.filter((topic) => topic.shortName.toLowerCase().includes(keyword)) : topics.value;
});
const topicName = ref(props.topic?.shortName ?? "");
const partitionViewport = ref<HTMLElement>();
const stats = shallowRef<TopicStats>();
const statsLoading = ref(false);
const statsError = ref<string>();
let statsRequestVersion = 0;
const openSection = ref<"partitions" | "send">();

function toggleSection(section: "partitions" | "send") {
  openSection.value = openSection.value === section ? undefined : section;
  if (openSection.value === "partitions" && !stats.value && !statsLoading.value) void loadStats();
}

const selectedTopic = computed(() => topics.value.find((item) => item.shortName === topicName.value));
const selectedTopicRef = computed<TopicRef | null>(() => {
  const name = topicName.value.trim();
  if (!name || !props.tenant || !props.namespace) return null;
  return {
    tenant: props.tenant,
    namespace: props.namespace,
    topic: name,
    persistent: selectedTopic.value?.persistent ?? true,
    partitioned: selectedTopic.value?.partitioned,
  };
});
const partitionRows = computed(() => extractKafkaPartitionRows(stats.value?.raw));

function handleTopicsLoaded(loaded: TopicInfo[]) {
  topics.value = loaded;
  if (topicName.value && loaded.some((item) => item.shortName === topicName.value)) {
    return;
  }
  if (props.topic && loaded.some((item) => item.shortName === props.topic?.shortName)) {
    topicName.value = props.topic.shortName;
  } else if (loaded.length === 1) {
    topicName.value = loaded[0].shortName;
  } else {
    topicName.value = "";
  }
}

async function browseTopic(topic: TopicInfo) {
  topicName.value = topic.shortName;
  // 等待消息区切换主题并清除上一批分区和位点，再使用当前参数读取。
  await nextTick();
  if (selectedTopic.value === topic) await messageBrowser.value?.loadMessages();
}

async function loadStats() {
  const topic = openSection.value === "partitions" ? selectedTopicRef.value : null;
  const requestVersion = ++statsRequestVersion;
  stats.value = undefined;
  statsError.value = undefined;
  statsLoading.value = !!topic;
  if (!topic) return;
  try {
    const result = await mqGetTopicStats(props.connectionId, topic);
    if (requestVersion === statsRequestVersion) stats.value = result;
  } catch (cause: unknown) {
    if (requestVersion === statsRequestVersion) statsError.value = formatError(cause);
  } finally {
    if (requestVersion === statsRequestVersion) statsLoading.value = false;
  }
}

watch([() => props.connectionId, () => props.tenant, () => props.namespace], () => {
  topics.value = [];
  topicSearch.value = "";
  topicName.value = props.topic?.shortName ?? "";
});
watch(
  () => props.topic?.shortName,
  (name) => {
    if (name) topicName.value = name;
  },
);
watch([() => props.connectionId, () => props.tenant, () => props.namespace, topicName], () => void loadStats());
watch(selectedTopic, (topic) => emit("topicSelected", topic));
</script>

<template>
  <div class="kafka-messages-panel">
    <div v-if="tenant && namespace" class="panel-toolbar">
      <div class="topic-selector" role="group" :aria-label="t('mqMessages.queryTopicLabel')">
        <RocketMqTopicSelect ref="topicSelector" v-model="topicName" :connection-id="connectionId" :tenant="tenant" :namespace="namespace" :show-type-filter="false" @loaded="handleTopicsLoaded" />
      </div>
      <div class="topic-actions">
        <button v-if="selectedTopicRef" type="button" class="btn-secondary" :aria-expanded="openSection === 'partitions'" @click="toggleSection('partitions')">
          {{ t("mqMonitoring.kafkaPartitionDetails") }}
        </button>
        <button v-if="canSendMessage && selectedTopic" type="button" class="btn-secondary" :aria-expanded="openSection === 'send'" @click="toggleSection('send')">
          {{ t("mqMessages.sendMessage") }}
        </button>
      </div>
    </div>

    <aside v-if="tenant && namespace && topics.length" class="topic-list" :aria-label="t('mqMessages.queryTopicLabel')">
      <div class="topic-list-heading">
        <strong>{{ t("mqMessages.queryTopicLabel") }}</strong>
        <span class="mq-result-count">{{ visibleTopics.length }} / {{ topics.length }}</span>
      </div>
      <MqSearchInput v-model="topicSearch" :placeholder="t('mqTopics.searchPlaceholder')" :aria-label="t('mqTopics.searchPlaceholder')" />
      <RecycleScroller v-if="visibleTopics.length" v-slot="{ item }" class="topic-rows" :items="visibleTopics" key-field="shortName" :item-size="32">
        <button type="button" class="topic-row" :data-topic-name="item.shortName" :aria-pressed="item.shortName === topicName" :title="item.shortName" @click="browseTopic(item)">
          {{ item.shortName }}
        </button>
      </RecycleScroller>
      <div v-else class="section-empty">{{ t("common.noResults") }}</div>
    </aside>

    <div v-if="!tenant || !namespace" class="panel-placeholder">{{ t("mqMessages.selectNamespaceOrTopicFirst") }}</div>
    <div v-else class="kafka-messages-content">
      <section v-if="selectedTopicRef" v-show="openSection === 'partitions'" class="partition-overview" data-testid="kafka-partition-overview">
        <div class="section-heading">
          <h4>{{ t("mqMonitoring.kafkaPartitionDetails") }}</h4>
          <button type="button" class="btn-sm" :disabled="statsLoading" @click="loadStats">{{ t("common.refresh") }}</button>
        </div>
        <div v-if="statsError" class="panel-error">{{ statsError }}</div>
        <div v-else-if="statsLoading" class="section-empty">{{ t("common.loading") }}</div>
        <div v-else-if="!partitionRows.length" class="section-empty">{{ t("mqMonitoring.noKafkaPartitionMetrics") }}</div>
        <div v-else ref="partitionViewport" class="partition-table-wrap">
          <table :aria-rowcount="partitionRows.length + 1" class="partition-table">
            <thead>
              <tr>
                <th>{{ t("mqMonitoring.tablePartition") }}</th>
                <th>{{ t("mqMonitoring.tableBeginOffset") }}</th>
                <th>{{ t("mqMonitoring.tableLogEndOffset") }}</th>
                <th>{{ t("mqMonitoring.tableMessageCount") }}</th>
              </tr>
            </thead>
            <KafkaTableBody :rows="partitionRows" :viewport="partitionViewport" key-field="partition" :columns="4" :row-height="36" #default="{ row, rowIndex }">
              <tr :aria-rowindex="rowIndex">
                <td>{{ row.partition }}</td>
                <td>{{ row.beginOffset.toLocaleString() }}</td>
                <td>{{ row.endOffset.toLocaleString() }}</td>
                <td>{{ row.messageCount.toLocaleString() }}</td>
              </tr>
            </KafkaTableBody>
          </table>
        </div>
      </section>

      <SendMessagePanel
        v-if="canSendMessage && selectedTopic"
        v-show="openSection === 'send'"
        :connection-id="connectionId"
        :tenant="tenant"
        :namespace="namespace"
        :topic="selectedTopic"
        :read-only="readOnly"
        mq-system-kind="kafka"
        is-flat-mq-cluster
        :supports-peek-messages="false"
        fixed-topic
        embedded
      />
      <div v-if="!selectedTopicRef && topicSelector?.loading" class="topic-empty-state" role="status">
        {{ t("mqMessages.topicLoading") }}
      </div>
      <button v-else-if="!selectedTopicRef" type="button" class="topic-empty-state topic-empty-action" data-testid="kafka-select-topic" @click="topicSelector?.openDropdown()">
        {{ t("mqMessages.selectTopicBeforeLoad") }}
      </button>
      <MessageBrowser ref="messageBrowser" :connection-id="connectionId" :topic="selectedTopicRef" mq-system-kind="kafka" kafka-table />
    </div>
  </div>
</template>

<style scoped>
@import "./shared/mqPanel.css";

.kafka-messages-panel {
  container-type: inline-size;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  grid-template-rows: auto minmax(0, 1fr);
  row-gap: 10px;
  height: 100%;
  min-height: 0;
  box-sizing: border-box;
  overflow: hidden;
  padding: 12px;
}

.panel-placeholder,
.panel-toolbar {
  grid-column: 1 / -1;
}

.topic-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
  width: clamp(185px, 20cqi, 280px);
  padding-inline-end: 12px;
  margin-inline-end: 12px;
  border-inline-end: 1px solid var(--color-border);
}

@container (max-width: 850px) {
  .topic-list {
    display: none;
  }
}

.topic-list-heading {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.topic-list .mq-search-input {
  min-width: 0;
  width: 100%;
}

.topic-rows {
  flex: 1;
  min-height: 0;
}

.topic-row {
  display: block;
  width: 100%;
  height: 32px;
  padding-inline: 8px;
  text-align: start;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 13px;
  border-radius: var(--dbx-radius-fixed-6);
  cursor: pointer;
}

.topic-row:hover {
  background: var(--color-hover);
}

.topic-row[aria-pressed="true"] {
  background: var(--color-primary-alpha);
  color: var(--color-primary);
  font-weight: 600;
}

.topic-row:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: -2px;
}

.panel-toolbar {
  display: flex;
  align-items: center;
  flex-shrink: 0;
  flex-wrap: wrap;
  justify-content: flex-start;
  gap: 6px;
  margin-bottom: 0;
}

.topic-selector {
  flex: 0 1 360px;
  min-width: 150px;
}

.topic-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-inline-start: auto;
}

.panel-toolbar .btn-secondary {
  min-height: 32px;
}

.topic-actions [aria-expanded="true"] {
  color: var(--color-primary);
  border-color: var(--color-primary);
}

.kafka-messages-content {
  grid-column: 2;
  grid-row: 2;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
}

.topic-empty-state {
  display: grid;
  flex: 1;
  min-height: 140px;
  place-content: center;
  border: 1px dashed var(--color-border);
  border-radius: var(--dbx-radius-fixed-6);
  color: var(--color-text-secondary);
  font-size: 13px;
  text-align: center;
}

.topic-empty-action {
  color: var(--color-text);
  cursor: pointer;
}

.topic-empty-action:hover {
  background: var(--color-hover);
}

.topic-empty-action:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: -2px;
}

.partition-overview {
  flex: none;
  padding: 14px;
  border: 1px solid var(--color-border);
  border-radius: var(--dbx-radius-fixed-6);
  background: var(--color-background-secondary);
}

.section-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
}

.section-heading h4 {
  margin: 0;
  font-size: 14px;
}

.partition-table-wrap {
  max-height: 170px;
  overflow: auto;
}

.partition-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.partition-table th,
.partition-table td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--color-border);
  text-align: left;
}

.partition-table th {
  color: var(--color-text-secondary);
  font-weight: 600;
}

.section-empty {
  padding: 14px;
  color: var(--color-text-tertiary);
  text-align: center;
  font-size: 13px;
}
</style>
