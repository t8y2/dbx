<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import type { MqSystemKind, TopicInfo, TopicRef, SendMessageRequest, SendMessageResponse } from "@/types/mq";
import { mqSendMessage, mqListTopics } from "@/lib/backend/api";
import { formatError } from "@/lib/backend/errorUtils";
import { isAllVhostsNamespace, resolveRabbitMqSendNamespace } from "@/lib/mq/mqConsoleDefaults";
import { useMqMutationGuard } from "@/composables/useMqMutationGuard";
import MessageBrowser from "./MessageBrowser.vue";
import RocketMqTopicSelect from "./shared/RocketMqTopicSelect.vue";

interface Props {
  connectionId: string;
  tenant?: string;
  namespace?: string;
  topic?: TopicInfo;
  readOnly?: boolean;
  mqSystemKind?: MqSystemKind;
  isFlatMqCluster?: boolean;
  supportsPeekMessages?: boolean;
  supportsListTopics?: boolean;
  fixedTopic?: boolean;
  /** Hide outer toolbar when embedded in a dialog. */
  embedded?: boolean;
}

const props = withDefaults(defineProps<Props>(), { supportsListTopics: undefined });
const { t } = useI18n();
const { confirmMqWrite } = useMqMutationGuard(() => props.connectionId);

const topicName = ref("");
const messageKey = ref("");
const messageTag = ref("");
const exchangeName = ref("");
const routingKey = ref("");
const messageValue = ref("");
const headersText = ref("");
const rabbitMqProperties = ref<Record<string, string>>({});
const rabbitMqPropertyNames = ["content_type", "content_encoding", "delivery_mode", "priority", "correlation_id", "reply_to", "expiration", "message_id", "timestamp", "type", "user_id", "app_id"];
const numericRabbitMqProperties = new Set(["priority", "expiration", "timestamp"]);
const loading = ref(false);
const error = ref<string>();
const success = ref<SendMessageResponse>();
const availableTopics = ref<TopicInfo[]>([]);
const topicsLoading = ref(false);
const rocketMqTopicSelectRef = ref<InstanceType<typeof RocketMqTopicSelect>>();
const headersExpanded = ref(false);
const propertiesExpanded = ref(false);
const populatedRabbitMqProperties = computed(() =>
  Object.fromEntries(
    Object.entries(rabbitMqProperties.value)
      .map(([key, value]) => [key, value.trim()])
      .filter(([, value]) => value !== ""),
  ),
);

let successTimer: ReturnType<typeof setTimeout> | undefined;

const readOnlyMessage = computed(() => t("mqMessages.readOnlyCannotSend"));
const isRocketMqCluster = computed(() => props.mqSystemKind === "rocketmq");
const isRabbitMqCluster = computed(() => props.mqSystemKind === "rabbitmq");

const topicOptions = computed(() => {
  return availableTopics.value.map((t) => ({
    value: t.shortName,
    label: t.shortName,
    partitions: t.partitions,
  }));
});

const selectedTopic = computed(() => {
  const name = topicName.value.trim();
  if (!name) return undefined;
  if (isRabbitMqCluster.value && isAllVhostsNamespace(props.namespace)) {
    // 从队列行进入时保留该行的虚拟主机。手输同名队列无法定位时，预览和发送都要等待明确选择。
    if (props.topic?.shortName === name && props.topic.namespace && !isAllVhostsNamespace(props.topic.namespace)) return props.topic;
    if (topicsLoading.value) return null;
    const matches = availableTopics.value.filter((item) => item.shortName === name);
    if (matches.length !== 1 || !matches[0]?.namespace || isAllVhostsNamespace(matches[0].namespace)) return null;
    return matches[0];
  }
  if (isRabbitMqCluster.value && topicsLoading.value) return null;
  return availableTopics.value.find((item) => item.shortName === name);
});

const selectedTopicRef = computed<TopicRef | null>(() => {
  const topic = topicName.value.trim();
  if (!topic || !props.tenant || !props.namespace) return null;
  const selected = selectedTopic.value;
  if (selected === null) return null;
  return {
    tenant: props.tenant,
    // Cross-vhost listings tag each row with its own vhost; row-level
    // operations (e.g. peek) must target that vhost, not the "*" selection.
    namespace: selected?.namespace || props.topic?.namespace || props.namespace,
    topic,
    persistent: selected?.persistent ?? true,
    partitioned: selected?.partitioned,
  };
});

const canBrowseMessages = computed(() => props.isFlatMqCluster === true && props.supportsPeekMessages !== false && !isRocketMqCluster.value);
const topicListId = computed(() => `mq-topic-options-${props.connectionId}`);

function clearSuccessLater() {
  if (successTimer) clearTimeout(successTimer);
  successTimer = setTimeout(() => {
    success.value = undefined;
  }, 4000);
}

onUnmounted(() => {
  if (successTimer) clearTimeout(successTimer);
});

async function guardWritable() {
  if (props.readOnly) {
    error.value = readOnlyMessage.value;
    return false;
  }
  return confirmMqWrite(t("mqMessages.sendMessage"));
}

let topicLoadVersion = 0;
async function loadTopics() {
  const version = ++topicLoadVersion;
  if (props.supportsListTopics === false) return;
  if (props.fixedTopic) {
    availableTopics.value = props.topic ? [props.topic] : [];
    topicName.value = props.topic?.shortName ?? "";
    return;
  }
  if (isRocketMqCluster.value) {
    await rocketMqTopicSelectRef.value?.loadTopics();
    return;
  }
  if (!props.tenant || !props.namespace) return;
  topicsLoading.value = true;
  if (isRabbitMqCluster.value) availableTopics.value = [];
  try {
    const topics = await mqListTopics(
      props.connectionId,
      {
        tenant: props.tenant,
        namespace: props.namespace,
      },
      { includeNonPersistent: false },
    );
    if (version !== topicLoadVersion) return;
    availableTopics.value = topics;
    if (props.topic && !topicName.value) {
      topicName.value = props.topic.shortName;
    }
  } catch (e: unknown) {
    console.warn("Failed to load topics:", e);
  } finally {
    if (version === topicLoadVersion) topicsLoading.value = false;
  }
}

function handleRocketMqTopicsLoaded(topics: TopicInfo[]) {
  availableTopics.value = topics;
  if (props.topic && !topicName.value) {
    topicName.value = props.topic.shortName;
  }
}

function parseHeaders(): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headersText.value.trim()) return result;
  for (const line of headersText.value.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.includes(":")) continue;
    const colonIndex = trimmed.indexOf(":");
    const key = trimmed.slice(0, colonIndex).trim();
    const value = trimmed.slice(colonIndex + 1).trim();
    if (key) result[key] = value;
  }
  return result;
}

async function sendMessage() {
  if (!(await guardWritable())) return;
  error.value = undefined;
  success.value = undefined;

  const topic = topicName.value.trim();
  if (!topic) {
    error.value = t("mqMessages.selectTargetTopic");
    return;
  }
  if (!messageValue.value) {
    error.value = t("mqMessages.messageContentRequired");
    return;
  }

  loading.value = true;
  try {
    const headers = parseHeaders();
    if (isRocketMqCluster.value && messageTag.value.trim()) {
      headers.TAGS = messageTag.value.trim();
    }
    const payloadBase64 = btoa(unescape(encodeURIComponent(messageValue.value)));
    const req: SendMessageRequest = {
      topic,
      key: messageKey.value.trim() || undefined,
      payloadBase64,
      payloadText: messageValue.value,
      headers,
    };
    // RabbitMQ: publish through a specific exchange only when one is given;
    // an empty exchange keeps the default-exchange behavior. The vhost is
    // resolved for every publish: a topic picked from the datalist keeps the
    // vhost of that row (cross-vhost listings), then the selected topic prop,
    // then the current selection; in all-vhosts mode without a row topic the
    // publish falls back to the connection default vhost (no explicit
    // namespace).
    const exchange = exchangeName.value.trim();
    if (isRabbitMqCluster.value) {
      if (Object.keys(populatedRabbitMqProperties.value).length) {
        req.properties = populatedRabbitMqProperties.value;
      }
      if (exchange) {
        req.exchange = exchange;
        req.routingKey = routingKey.value.trim() || undefined;
      }
      if (selectedTopic.value === null) return;
      const sendNamespace = resolveRabbitMqSendNamespace(selectedTopic.value, props.namespace, props.topic);
      if (sendNamespace) req.namespace = sendNamespace;
    }
    success.value = await mqSendMessage(props.connectionId, req);
    messageValue.value = "";
    messageKey.value = "";
    clearSuccessLater();
  } catch (e: unknown) {
    error.value = formatError(e);
  } finally {
    loading.value = false;
  }
}

function formatJson() {
  try {
    const parsed = JSON.parse(messageValue.value);
    messageValue.value = JSON.stringify(parsed, null, 2);
  } catch {
    // Not valid JSON, leave as-is
  }
}

function clearForm() {
  topicName.value = "";
  messageKey.value = "";
  exchangeName.value = "";
  routingKey.value = "";
  messageValue.value = "";
  headersText.value = "";
  rabbitMqProperties.value = {};
  error.value = undefined;
  success.value = undefined;
}

watch(
  () => [props.connectionId, props.tenant, props.namespace],
  () => {
    loadTopics();
  },
  { immediate: true },
);

watch(
  () => props.topic,
  (newTopic) => {
    if (props.fixedTopic) {
      availableTopics.value = newTopic ? [newTopic] : [];
    }
    if (newTopic) {
      topicName.value = newTopic.shortName;
    }
  },
);
</script>

<template>
  <div class="send-message-panel" :class="{ embedded: embedded }">
    <div v-if="!embedded" class="panel-toolbar">
      <h3>{{ t("mqMessages.title") }}</h3>
      <button @click="clearForm" :disabled="loading" class="btn-sm">{{ t("mqMessages.clear") }}</button>
    </div>

    <div v-if="!tenant || !namespace" class="panel-placeholder">
      {{ isRocketMqCluster ? t("mqRocketmq.connectionNotReady") : t("mqMessages.selectNamespaceOrTopicFirst") }}
    </div>

    <div v-else class="send-form">
      <div v-if="readOnly" class="readonly-hint">{{ readOnlyMessage }}</div>
      <div v-if="error" class="panel-error">{{ error }}</div>
      <div v-if="success" class="panel-success">
        <span class="success-icon">✓</span>
        <span>{{ isRocketMqCluster ? t("mqMessages.sendSuccessRocketmq") : t("mqMessages.sendSuccess", { partition: success.partition ?? "-", offset: success.partition == null ? "-" : success.offset }) }}</span>
      </div>

      <div class="form-group">
        <label>{{ t("mqMessages.targetTopic") }} <span class="required">*</span></label>
        <input v-if="fixedTopic" :value="topicName" type="text" class="topic-input" disabled />
        <input v-else-if="supportsListTopics === false" v-model="topicName" type="text" class="topic-input" :disabled="readOnly" :placeholder="t('mqMessages.topicSearchPlaceholder')" />
        <RocketMqTopicSelect v-else-if="isRocketMqCluster" ref="rocketMqTopicSelectRef" v-model="topicName" :connection-id="connectionId" :tenant="tenant" :namespace="namespace" grouping="business" :show-type-filter="false" :disabled="readOnly" @loaded="handleRocketMqTopicsLoaded" />
        <template v-else>
          <div class="topic-select-row">
            <input v-model="topicName" :list="topicListId" :disabled="readOnly || topicsLoading" class="topic-input" :placeholder="topicsLoading ? t('mqMessages.topicLoading') : t('mqMessages.topicSearchPlaceholder')" autocomplete="off" />
            <datalist :id="topicListId">
              <option v-for="t in topicOptions" :key="t.value" :value="t.value" :label="t.partitions != null ? $t('mqMessages.topicOptionWithPartitions', { label: t.label, partitions: t.partitions }) : t.label" />
            </datalist>
            <button @click="loadTopics" :disabled="topicsLoading" class="btn-icon" :title="t('mqMessages.refreshTopicList')">
              <span v-if="topicsLoading" class="spin">⟳</span>
              <span v-else>⟳</span>
            </button>
          </div>
          <div v-if="selectedTopic === null && !topicsLoading" class="form-hint">{{ t("mqAdmin.selectNamespaceToWrite") }}</div>
          <div v-if="!availableTopics.length && !topicsLoading" class="form-hint">{{ t("mqMessages.noTopicsAvailable") }}</div>
          <div v-else class="form-hint">{{ t("mqMessages.topicSearchHint") }}</div>
        </template>
      </div>

      <!-- 消息键 -->
      <div class="form-group">
        <label>{{ t("mqMessages.messageKey") }}</label>
        <input v-model="messageKey" type="text" :placeholder="t('mqMessages.optional')" :disabled="readOnly" />
      </div>

      <div v-if="isRocketMqCluster" class="form-group">
        <label>{{ t("mqMessages.messageTag") }}</label>
        <input v-model="messageTag" type="text" :placeholder="t('mqMessages.optional')" :disabled="readOnly" />
      </div>

      <template v-if="isRabbitMqCluster">
        <div class="form-group">
          <label>{{ t("mqMessages.exchange") }}</label>
          <input v-model="exchangeName" type="text" :placeholder="t('mqMessages.exchangePlaceholder')" :disabled="readOnly" />
          <div class="form-hint">{{ t("mqMessages.exchangeHint") }}</div>
        </div>
        <div v-if="exchangeName.trim()" class="form-group">
          <label>{{ t("mqMessages.routingKey") }}</label>
          <input v-model="routingKey" type="text" :placeholder="t('mqMessages.optional')" :disabled="readOnly" />
        </div>
      </template>

      <!-- 消息内容 -->
      <div class="form-group">
        <div class="label-row">
          <label>{{ t("mqMessages.messageContent") }} <span class="required">*</span></label>
          <button @click="formatJson" :disabled="readOnly || !messageValue" class="btn-sm">{{ t("mqMessages.formatJson") }}</button>
        </div>
        <textarea v-model="messageValue" :disabled="readOnly" :placeholder="t('mqMessages.jsonBodyPlaceholder')" rows="8" class="code-textarea" />
      </div>

      <!-- 消息头（可折叠） -->
      <div class="form-group">
        <button type="button" class="collapse-toggle" @click="headersExpanded = !headersExpanded">
          <span class="collapse-arrow" :class="{ expanded: headersExpanded }">▶</span>
          <span>{{ t("mqMessages.messageHeaders") }}</span>
          <span v-if="headersText.trim() && !headersExpanded" class="collapse-badge">·</span>
        </button>
        <div v-if="headersExpanded" class="collapse-body">
          <textarea v-model="headersText" :disabled="readOnly" :placeholder="t('mqMessages.headersPlaceholder')" rows="3" class="headers-textarea" />
        </div>
      </div>

      <div v-if="isRabbitMqCluster" class="form-group">
        <button type="button" class="collapse-toggle" :aria-expanded="propertiesExpanded" @click="propertiesExpanded = !propertiesExpanded">
          <span class="collapse-arrow" :class="{ expanded: propertiesExpanded }">▶</span>
          <span>{{ t("mqMessages.messageProperties") }}</span>
          <span v-if="Object.keys(populatedRabbitMqProperties).length && !propertiesExpanded" class="collapse-badge">·</span>
        </button>
        <div v-if="propertiesExpanded" class="collapse-body properties-grid">
          <div v-for="property in rabbitMqPropertyNames" :key="property" class="form-group">
            <div class="label-row">
              <label :for="`${connectionId}-property-${property}`">
                {{ property }}
                <span v-if="property === 'expiration'">({{ t("mqMessages.milliseconds") }})</span>
                <span v-if="property === 'timestamp'">({{ t("mqMessages.unixSeconds") }})</span>
              </label>
              <button v-if="property === 'content_type'" type="button" class="btn-sm" :disabled="readOnly" @click="rabbitMqProperties.content_type = 'application/json'">application/json</button>
            </div>
            <select
              v-if="property === 'delivery_mode'"
              :id="`${connectionId}-property-${property}`"
              :value="rabbitMqProperties[property] ?? ''"
              :data-rabbitmq-property="property"
              :disabled="readOnly"
              class="property-select"
              @change="rabbitMqProperties[property] = ($event.target as HTMLSelectElement).value"
            >
              <option value="">{{ t("mqMessages.optional") }}</option>
              <option value="1">1 — {{ t("mqMessages.nonPersistent") }}</option>
              <option value="2">2 — {{ t("mqMessages.persistent") }}</option>
            </select>
            <input
              v-else
              :id="`${connectionId}-property-${property}`"
              :value="rabbitMqProperties[property] ?? ''"
              :data-rabbitmq-property="property"
              :type="numericRabbitMqProperties.has(property) ? 'number' : 'text'"
              :min="numericRabbitMqProperties.has(property) ? 0 : undefined"
              :max="property === 'priority' ? 255 : undefined"
              :step="numericRabbitMqProperties.has(property) ? 1 : undefined"
              :disabled="readOnly"
              :placeholder="t('mqMessages.optional')"
              @input="rabbitMqProperties[property] = ($event.target as HTMLInputElement).value"
            />
          </div>
        </div>
      </div>

      <!-- 发送按钮 -->
      <div class="form-actions">
        <button @click="sendMessage" :disabled="loading || readOnly || !topicName || !messageValue || selectedTopic === null" class="btn-primary">
          {{ loading ? t("mqMessages.sending") : t("mqMessages.sendMessage") }}
        </button>
      </div>

      <MessageBrowser v-if="canBrowseMessages" :connection-id="connectionId" :topic="selectedTopicRef" :mq-system-kind="mqSystemKind" />
    </div>
  </div>
</template>

<style scoped>
@import "./shared/mqPanel.css";

.send-message-panel {
  height: 100%;
  display: flex;
  flex-direction: column;
}

.send-message-panel.embedded {
  height: auto;
}

.panel-toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 12px 16px;
  border-bottom: 1px solid var(--color-border);
}

.panel-toolbar h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

.panel-placeholder {
  padding: 40px 24px;
  text-align: center;
  color: var(--color-text-secondary);
  font-size: 14px;
}

.send-form {
  flex: 1;
  overflow: auto;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.readonly-hint {
  padding: 10px 14px;
  border-radius: var(--dbx-radius-fixed-6);
  background: var(--color-warning-alpha);
  color: var(--color-warning);
  font-size: 13px;
}

.panel-error {
  padding: 10px 14px;
  border-radius: var(--dbx-radius-fixed-6);
  background: var(--color-error-bg);
  color: var(--color-error);
  font-size: 13px;
}

.panel-success {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 14px 18px;
  border: 1px solid color-mix(in srgb, var(--color-success) 34%, transparent);
  border-left: 4px solid var(--color-success);
  border-radius: var(--dbx-radius-fixed-6);
  background: color-mix(in srgb, var(--color-success) 13%, var(--color-background));
  color: var(--color-success);
  font-size: 15px;
  font-weight: 700;
  box-shadow: 0 8px 22px rgba(0, 0, 0, 0.08);
}

.success-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 28px;
  height: 28px;
  border-radius: 999px;
  background: var(--color-success);
  color: #fff;
  font-size: 16px;
  line-height: 1;
}

.panel-success span:last-child {
  padding-top: 3px;
  line-height: 1.45;
}

.form-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.properties-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(240px, 100%), 1fr));
  gap: 12px;
}

.properties-grid input {
  min-width: 0;
}

.property-select {
  padding: 7px 10px;
  border: 1px solid var(--color-border);
  border-radius: var(--dbx-radius-fixed-6);
  background: var(--color-background);
  color: var(--color-text);
  font-size: 13px;
}

.label-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}

.form-group label {
  font-weight: 500;
  font-size: 13px;
  color: var(--color-text-secondary);
}

.required {
  color: var(--color-error);
}

.topic-select-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.topic-input {
  flex: 1;
  padding: 7px 10px;
  border: 1px solid var(--color-border);
  border-radius: var(--dbx-radius-fixed-6);
  background: var(--color-background);
  color: var(--color-text);
  font-size: 13px;
  min-width: 0;
}

.topic-input:focus {
  outline: none;
  border-color: var(--color-primary);
  box-shadow: 0 0 0 2px var(--color-primary-alpha);
}

.spin {
  display: inline-block;
  animation: spin-anim 0.8s linear infinite;
}

@keyframes spin-anim {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}

input[type="text"],
input[type="number"] {
  padding: 7px 10px;
  border: 1px solid var(--color-border);
  border-radius: var(--dbx-radius-fixed-6);
  background: var(--color-background);
  color: var(--color-text);
  font-size: 13px;
  box-sizing: border-box;
}

input[type="text"]:focus,
input[type="number"]:focus {
  outline: none;
  border-color: var(--color-primary);
  box-shadow: 0 0 0 2px var(--color-primary-alpha);
}

.code-textarea,
.headers-textarea {
  width: 100%;
  padding: 8px 10px;
  border: 1px solid var(--color-border);
  border-radius: var(--dbx-radius-fixed-6);
  background: var(--color-background);
  color: var(--color-text);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 13px;
  resize: vertical;
  box-sizing: border-box;
  line-height: 1.5;
}

.code-textarea:focus,
.headers-textarea:focus {
  outline: none;
  border-color: var(--color-primary);
  box-shadow: 0 0 0 2px var(--color-primary-alpha);
}

.headers-textarea {
  font-family: inherit;
}

.form-hint {
  font-size: 12px;
  color: var(--color-text-tertiary);
  line-height: 1.4;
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

.collapse-arrow {
  font-size: 10px;
  transition: transform 0.15s;
  display: inline-block;
}

.collapse-arrow.expanded {
  transform: rotate(90deg);
}

.collapse-badge {
  color: var(--color-primary);
  font-weight: 700;
}

.collapse-body {
  margin-top: 6px;
}

.form-actions {
  display: flex;
  gap: 8px;
  padding-top: 4px;
}

/* Keep send CTA visually balanced next to optional secondary actions */
.form-actions .btn-primary {
  min-width: 100px;
}

button:disabled,
input:disabled,
textarea:disabled,
select:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
</style>
