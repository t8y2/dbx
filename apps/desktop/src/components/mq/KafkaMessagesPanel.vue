<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import type { TopicInfo, TopicRef, TopicStats } from "@/types/mq";
import { mqGetTopicStats } from "@/lib/backend/api";
import { formatError } from "@/lib/backend/errorUtils";
import { extractKafkaPartitionRows } from "@/lib/mq/kafkaTopicStats";
import RocketMqTopicSelect from "./shared/RocketMqTopicSelect.vue";
import KafkaCacheSettingsPanel from "./KafkaCacheSettingsPanel.vue";
import KafkaMessageScanner from "./KafkaMessageScanner.vue";
import MessageBrowser from "./MessageBrowser.vue";
import SendMessagePanel from "./SendMessagePanel.vue";

type KafkaMessagesTab = "search" | "send" | "cache";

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
const topicName = ref(props.topic?.shortName ?? "");
const stats = ref<TopicStats>();
const statsLoading = ref(false);
const statsError = ref<string>();
let statsRequestVersion = 0;
const activeTab = ref<KafkaMessagesTab>("search");
const partitionsExpanded = ref(false);
const useLegacyBrowser = ref(false);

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

async function loadStats() {
  const topic = selectedTopicRef.value;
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

watch([() => props.connectionId, () => props.tenant, () => props.namespace, topicName], () => void loadStats(), { immediate: true });
watch([() => props.connectionId, () => props.tenant, () => props.namespace], () => {
  topics.value = [];
  topicName.value = props.topic?.shortName ?? "";
});
watch(
  () => props.topic?.shortName,
  (name) => {
    if (name) topicName.value = name;
  },
);
watch(selectedTopic, (topic) => emit("topicSelected", topic));
</script>

<template>
  <div class="kafka-messages-panel">
    <div v-if="tenant && namespace" class="panel-toolbar">
      <div class="kafka-subtabs" role="tablist" :aria-label="t('mqMessages.title')">
        <button type="button" role="tab" class="subtab-btn" :class="{ 'is-active': activeTab === 'search' }" :aria-selected="activeTab === 'search'" data-testid="kafka-tab-search" @click="activeTab = 'search'">
          {{ t("mqMessages.kafkaTabSearch") }}
        </button>
        <button v-if="canSendMessage" type="button" role="tab" class="subtab-btn" :class="{ 'is-active': activeTab === 'send' }" :aria-selected="activeTab === 'send'" data-testid="kafka-tab-send" @click="activeTab = 'send'">
          {{ t("mqMessages.kafkaTabSend") }}
        </button>
        <button type="button" role="tab" class="subtab-btn" :class="{ 'is-active': activeTab === 'cache' }" :aria-selected="activeTab === 'cache'" data-testid="kafka-tab-cache" @click="activeTab = 'cache'">
          {{ t("mqMessages.kafkaTabCache") }}
        </button>
      </div>
      <div v-show="activeTab !== 'cache'" class="topic-selector" role="group" :aria-label="t('mqMessages.queryTopicLabel')">
        <RocketMqTopicSelect ref="topicSelector" v-model="topicName" :connection-id="connectionId" :tenant="tenant" :namespace="namespace" :show-type-filter="false" @loaded="handleTopicsLoaded" />
      </div>
      <div v-if="activeTab === 'search' && selectedTopicRef" class="topic-actions">
        <button type="button" class="btn-secondary" :aria-expanded="partitionsExpanded" data-testid="kafka-toggle-partitions" @click="partitionsExpanded = !partitionsExpanded">
          {{ t("mqMonitoring.kafkaPartitionDetails") }}
        </button>
      </div>
    </div>

    <div v-if="!tenant || !namespace" class="panel-placeholder">{{ t("mqMessages.selectNamespaceOrTopicFirst") }}</div>
    <template v-else>
      <div v-show="activeTab === 'cache'" class="kafka-messages-content">
        <KafkaCacheSettingsPanel :active="activeTab === 'cache'" />
      </div>
      <div v-show="activeTab === 'send'" class="kafka-messages-content">
        <div v-if="!selectedTopic && topicSelector?.loading" class="topic-empty-state" role="status">
          {{ t("mqMessages.topicLoading") }}
        </div>
        <button v-else-if="!selectedTopic" type="button" class="topic-empty-state topic-empty-action" data-testid="kafka-select-topic" @click="topicSelector?.openDropdown()">
          {{ t("mqMessages.selectTopicBeforeLoad") }}
        </button>
        <SendMessagePanel v-else-if="canSendMessage" :connection-id="connectionId" :tenant="tenant" :namespace="namespace" :topic="selectedTopic" :read-only="readOnly" mq-system-kind="kafka" is-flat-mq-cluster :supports-peek-messages="false" fixed-topic embedded />
      </div>
      <div v-show="activeTab === 'search'" class="kafka-messages-content">
        <section v-if="selectedTopicRef" v-show="partitionsExpanded" class="partition-overview" data-testid="kafka-partition-overview">
          <div class="section-heading">
            <h4>{{ t("mqMonitoring.kafkaPartitionDetails") }}</h4>
            <button type="button" class="btn-sm" :disabled="statsLoading" @click="loadStats">{{ t("common.refresh") }}</button>
          </div>
          <div v-if="statsError" class="panel-error">{{ statsError }}</div>
          <div v-else-if="statsLoading" class="section-empty">{{ t("common.loading") }}</div>
          <div v-else-if="!partitionRows.length" class="section-empty">{{ t("mqMonitoring.noKafkaPartitionMetrics") }}</div>
          <div v-else class="partition-table-wrap">
            <table class="partition-table">
              <thead>
                <tr>
                  <th>{{ t("mqMonitoring.tablePartition") }}</th>
                  <th>{{ t("mqMonitoring.tableBeginOffset") }}</th>
                  <th>{{ t("mqMonitoring.tableLogEndOffset") }}</th>
                  <th>{{ t("mqMonitoring.tableMessageCount") }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in partitionRows" :key="row.partition">
                  <td>{{ row.partition }}</td>
                  <td>{{ row.beginOffset.toLocaleString() }}</td>
                  <td>{{ row.endOffset.toLocaleString() }}</td>
                  <td>{{ row.messageCount.toLocaleString() }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <div v-if="!selectedTopicRef && topicSelector?.loading" class="topic-empty-state" role="status">
          {{ t("mqMessages.topicLoading") }}
        </div>
        <button v-else-if="!selectedTopicRef" type="button" class="topic-empty-state topic-empty-action" data-testid="kafka-select-topic" @click="topicSelector?.openDropdown()">
          {{ t("mqMessages.selectTopicBeforeLoad") }}
        </button>
        <MessageBrowser v-if="useLegacyBrowser" :connection-id="connectionId" :topic="selectedTopicRef" mq-system-kind="kafka" kafka-table />
        <KafkaMessageScanner v-else :connection-id="connectionId" :topic="selectedTopicRef" :partition-rows="partitionRows" :active="activeTab === 'search'" @fallback-to-legacy="useLegacyBrowser = true" />
      </div>
    </template>
  </div>
</template>

<style scoped>
@import "./shared/mqPanel.css";

.kafka-messages-panel,
.kafka-messages-content {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.kafka-messages-panel {
  height: 100%;
  min-height: 0;
  box-sizing: border-box;
  overflow: hidden;
  padding: 12px;
}

.panel-toolbar {
  display: flex;
  align-items: center;
  flex-shrink: 0;
  flex-wrap: wrap;
  justify-content: flex-start;
  gap: 8px;
  margin-bottom: 0;
}

.kafka-subtabs {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--color-border);
  border-radius: var(--dbx-radius-fixed-6);
  background: var(--color-background-secondary);
  padding: 2px;
  gap: 2px;
}

.subtab-btn {
  padding: 5px 12px;
  border-radius: calc(var(--dbx-radius-fixed-6) - 2px);
  font-size: 12px;
  font-weight: 500;
  color: var(--color-text-secondary);
  background: transparent;
  cursor: pointer;
}

.subtab-btn:hover {
  color: var(--color-text);
}

.subtab-btn.is-active {
  background: var(--color-background);
  color: var(--color-primary);
  font-weight: 600;
  box-shadow: 0 1px 2px rgb(0 0 0 / 6%);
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
  flex: 1;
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
