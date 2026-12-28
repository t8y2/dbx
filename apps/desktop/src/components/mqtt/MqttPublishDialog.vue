<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { mqttPublish } from "@/lib/backend/api";
import { ChevronUp, X } from "@lucide/vue";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { historyEntryKey, loadPublishHistory, rememberPublish, removePublishHistory, type MqttPublishHistoryEntry } from "@/lib/mqtt/mqttPublishHistory";
import { Button } from "@/components/ui/button";
import LightDropdown from "@/components/ui/LightDropdown.vue";
import { PAYLOAD_ENCODINGS, PAYLOAD_ENCODING_LABELS, encodePayload, type PayloadEncoding } from "@/lib/mqtt/mqttPayloadCodec";

interface Props {
  connectionId: string;
  initialTopic?: string;
}

const props = defineProps<Props>();
const emit = defineEmits<{
  published: [];
  "topic-changed": [topic: string];
}>();
const { t } = useI18n();

const topic = ref(props.initialTopic || "");
watch(topic, (value) => emit("topic-changed", value));
const historyOpen = ref(false);
const historyListRef = ref<HTMLElement | null>(null);
const topicInputRef = ref<HTMLInputElement | null>(null);
const history = ref(loadPublishHistory(props.connectionId));
watch(
  () => props.connectionId,
  () => {
    historyOpen.value = false;
    history.value = loadPublishHistory(props.connectionId);
  },
);
watch(historyOpen, (open) => {
  if (open) history.value = loadPublishHistory(props.connectionId);
});
function focusLatestHistory(event: Event) {
  event.preventDefault();
  void nextTick(() => {
    const list = historyListRef.value;
    if (!list) return;
    list.scrollTop = list.scrollHeight;
    list
      .querySelectorAll<HTMLButtonElement>("[data-history-entry]")
      .item(history.value.length - 1)
      ?.focus({ preventScroll: true });
  });
}
function selectHistory(entry: MqttPublishHistoryEntry) {
  topic.value = entry.topic;
  qos.value = entry.qos;
  retain.value = entry.retain;
  historyOpen.value = false;
  void nextTick(() => topicInputRef.value?.focus());
}
function deleteHistory(entry: MqttPublishHistoryEntry) {
  history.value = removePublishHistory(props.connectionId, entry);
  if (!history.value.length) historyOpen.value = false;
}
const qos = ref<0 | 1 | 2>(0);
const retain = ref(false);
const payloadText = ref("");
const encoding = ref<PayloadEncoding>("plaintext");
const encodingOptions = PAYLOAD_ENCODINGS.map((value) => ({ value, label: PAYLOAD_ENCODING_LABELS[value], role: "menuitemradio" as const }));
const loading = ref(false);
const error = ref<string | null>(null);
const success = ref(false);
const publishPanelRef = ref<HTMLElement | null>(null);
const payloadTextareaRef = ref<HTMLTextAreaElement | null>(null);
const payloadHeight = ref(80);
const resizing = ref(false);
const formVersion = ref(0);

const MQTT_PAYLOAD_MIN_HEIGHT_PX = 60;
const MQTT_PAYLOAD_MAX_PANEL_RATIO = 0.5;
const MQTT_PAYLOAD_KEYBOARD_STEP_PX = 10;
const MQTT_PAYLOAD_HEIGHT_STORAGE_KEY = "dbx-mqtt-payload-height";
const MQTT_LAST_PUBLISHED_MESSAGE_KEY_PREFIX = "dbx-mqtt-last-published-message:";
let resizeStartY = 0;
let resizeStartHeight = 0;
let panelResizeObserver: ResizeObserver | undefined;

const qosLabels = ["QoS 0", "QoS 1", "QoS 2"];
const qosHints = computed(() => [t("connection.mqttQosAtMostOnce"), t("connection.mqttQosAtLeastOnce"), t("connection.mqttQosExactlyOnce")]);

watch(
  () => [topic.value, qos.value, retain.value, payloadText.value, encoding.value],
  () => {
    formVersion.value += 1;
  },
  { flush: "sync" },
);

/* 根据编码格式调整输入提示和占位符 */
const payloadPlaceholder = computed(() => {
  switch (encoding.value) {
    case "json":
      return t("connection.mqttPayloadPlaceholderJson", { example: '{"key": "value"}' });
    case "base64":
      return t("connection.mqttPayloadPlaceholderBase64");
    case "hex":
      return t("connection.mqttPayloadPlaceholderHex");
    case "cbor":
    case "msgpack":
      return t("connection.mqttPayloadPlaceholderStructured", { encoding: encoding.value.toUpperCase() });
    default:
      return t("connection.mqttPayloadPlaceholderPlaintext");
  }
});

/* 监听 topic prop 变化 */
watch(
  () => props.initialTopic,
  (val) => {
    if (val !== undefined && val !== topic.value && !hasStoredPublishForm()) {
      topic.value = val;
    }
  },
);

watch(
  () => props.connectionId,
  () => {
    restoreLastPublishedMessage();
  },
);

function lastPublishedMessageStorageKey() {
  return `${MQTT_LAST_PUBLISHED_MESSAGE_KEY_PREFIX}${encodeURIComponent(props.connectionId)}`;
}

function hasStoredPublishForm() {
  try {
    return localStorage.getItem(lastPublishedMessageStorageKey()) !== null;
  } catch {
    return false;
  }
}

function restoreLastPublishedMessage(): boolean {
  try {
    const raw = localStorage.getItem(lastPublishedMessageStorageKey());
    if (!raw) {
      topic.value = props.initialTopic || "";
      qos.value = 0;
      retain.value = false;
      payloadText.value = "";
      encoding.value = "plaintext";
      return false;
    }
    const saved = JSON.parse(raw) as Partial<{
      cleared: boolean;
      topic: string;
      qos: 0 | 1 | 2;
      retain: boolean;
      payloadText: string;
      encoding: PayloadEncoding;
    }>;
    if (saved.cleared === true) {
      topic.value = "";
      qos.value = 0;
      retain.value = false;
      payloadText.value = "";
      encoding.value = "plaintext";
      return true;
    }
    if (typeof saved.topic === "string") topic.value = saved.topic;
    if (saved.qos === 0 || saved.qos === 1 || saved.qos === 2) qos.value = saved.qos;
    if (typeof saved.retain === "boolean") retain.value = saved.retain;
    if (typeof saved.payloadText === "string") payloadText.value = saved.payloadText;
    if (saved.encoding && PAYLOAD_ENCODINGS.includes(saved.encoding)) encoding.value = saved.encoding;
    return true;
  } catch {
    // Keep the default form usable if local browser storage is unavailable or invalid.
    topic.value = props.initialTopic || "";
    qos.value = 0;
    retain.value = false;
    payloadText.value = "";
    encoding.value = "plaintext";
    return false;
  }
}

function rememberLastPublishedMessage() {
  try {
    localStorage.setItem(
      lastPublishedMessageStorageKey(),
      JSON.stringify({
        topic: topic.value.trim(),
        qos: qos.value,
        retain: retain.value,
        payloadText: payloadText.value,
        encoding: encoding.value,
      }),
    );
  } catch {
    // The publish itself has succeeded; a storage failure must not report it as failed.
  }
}

/** 计算消息输入框允许使用的最大高度，避免挤占全部消息列表区域 */
function maxPayloadHeight() {
  const containerHeight = publishPanelRef.value?.parentElement?.clientHeight || window.innerHeight || 0;
  const panelHeight = publishPanelRef.value?.offsetHeight || 0;
  const currentTextareaHeight = payloadTextareaRef.value?.offsetHeight || payloadHeight.value;
  const panelChromeHeight = Math.max(0, panelHeight - currentTextareaHeight);
  return Math.max(MQTT_PAYLOAD_MIN_HEIGHT_PX, Math.floor(containerHeight * MQTT_PAYLOAD_MAX_PANEL_RATIO - panelChromeHeight));
}

/** 将消息输入框高度限制在可用区域内 */
function clampPayloadHeight(height: number) {
  return Math.max(MQTT_PAYLOAD_MIN_HEIGHT_PX, Math.min(maxPayloadHeight(), Math.round(height)));
}

function persistPayloadHeight(height: number) {
  payloadHeight.value = clampPayloadHeight(height);
  localStorage.setItem(MQTT_PAYLOAD_HEIGHT_STORAGE_KEY, payloadHeight.value.toString());
}

/** 容器尺寸变化时同步收缩输入框，保证消息列表仍可见 */
function handlePanelResize() {
  payloadHeight.value = clampPayloadHeight(payloadHeight.value);
}

/** 开始拖动消息输入框顶部的高度调节条 */
function startResize(event: MouseEvent) {
  event.preventDefault();
  resizing.value = true;
  resizeStartY = event.clientY;
  resizeStartHeight = payloadHeight.value;

  document.addEventListener("mousemove", handleResize);
  document.addEventListener("mouseup", stopResize);
  document.body.style.userSelect = "none";
  document.body.style.cursor = "ns-resize";
}

/** 根据向上拖动的距离实时调整消息输入框高度 */
function handleResize(event: MouseEvent) {
  if (!resizing.value) return;
  payloadHeight.value = clampPayloadHeight(resizeStartHeight + resizeStartY - event.clientY);
}

function handleResizeKeydown(event: KeyboardEvent) {
  const direction = event.key === "ArrowUp" ? 1 : event.key === "ArrowDown" ? -1 : 0;
  if (direction === 0) return;
  event.preventDefault();
  persistPayloadHeight(payloadHeight.value + direction * MQTT_PAYLOAD_KEYBOARD_STEP_PX);
}

/** 结束拖动并记住用户设置的高度 */
function stopResize() {
  if (!resizing.value) return;
  resizing.value = false;
  document.removeEventListener("mousemove", handleResize);
  document.removeEventListener("mouseup", stopResize);
  document.body.style.userSelect = "";
  document.body.style.cursor = "";
  persistPayloadHeight(payloadHeight.value);
}

onMounted(() => {
  restoreLastPublishedMessage();
  const savedHeight = Number.parseInt(localStorage.getItem(MQTT_PAYLOAD_HEIGHT_STORAGE_KEY) ?? "", 10);
  if (Number.isFinite(savedHeight)) payloadHeight.value = clampPayloadHeight(savedHeight);

  window.addEventListener("resize", handlePanelResize);
  if (typeof ResizeObserver !== "undefined" && publishPanelRef.value?.parentElement) {
    panelResizeObserver = new ResizeObserver(handlePanelResize);
    panelResizeObserver.observe(publishPanelRef.value.parentElement);
  }
});

onUnmounted(() => {
  document.removeEventListener("mousemove", handleResize);
  document.removeEventListener("mouseup", stopResize);
  window.removeEventListener("resize", handlePanelResize);
  panelResizeObserver?.disconnect();
  if (resizing.value) {
    document.body.style.userSelect = "";
    document.body.style.cursor = "";
  }
});

async function publish() {
  const publishTopic = topic.value.trim();
  if (!publishTopic) {
    error.value = t("connection.mqttPublishTopicRequired");
    return;
  }
  if (publishTopic.includes("#") || publishTopic.includes("+")) {
    error.value = t("connection.mqttPublishTopicWildcard");
    return;
  }
  loading.value = true;
  error.value = null;
  success.value = false;
  try {
    const connectionId = props.connectionId;
    const entry: MqttPublishHistoryEntry = { topic: publishTopic, qos: qos.value, retain: retain.value };
    const payloadBase64 = encodePayload(payloadText.value, encoding.value);
    await mqttPublish(connectionId, {
      topic: publishTopic,
      payloadBase64,
      payloadText: encoding.value === "plaintext" ? payloadText.value : null,
      qos: entry.qos === 0 ? "atmostonce" : entry.qos === 1 ? "atleastonce" : "exactlyonce",
      retain: entry.retain,
    });
    const updatedHistory = rememberPublish(connectionId, entry);
    if (props.connectionId === connectionId) history.value = updatedHistory;
    success.value = true;
    rememberLastPublishedMessage();
    emit("published");
    /* 成功后保留表单内容便于连续测试，1.5 秒后清除成功提示 */
    setTimeout(() => {
      success.value = false;
    }, 1500);
  } catch (e) {
    error.value = String(e);
  } finally {
    loading.value = false;
  }
}

function clearForm() {
  topic.value = "";
  payloadText.value = "";
  qos.value = 0;
  retain.value = false;
  encoding.value = "plaintext";
  error.value = null;
  success.value = false;
  try {
    localStorage.setItem(lastPublishedMessageStorageKey(), JSON.stringify({ cleared: true }));
  } catch {
    // The form is still cleared for this session if browser storage is unavailable.
  }
  formVersion.value += 1;
}
</script>

<template>
  <div ref="publishPanelRef" class="publish-panel">
    <div
      class="payload-resize-handle"
      role="separator"
      tabindex="0"
      aria-orientation="horizontal"
      :aria-label="t('connection.mqttResizePayload')"
      :aria-valuemin="MQTT_PAYLOAD_MIN_HEIGHT_PX"
      :aria-valuemax="maxPayloadHeight()"
      :aria-valuenow="payloadHeight"
      :title="t('connection.mqttResizePayload')"
      @mousedown="startResize"
      @keydown="handleResizeKeydown"
    />
    <div class="panel-header">
      <span class="panel-title">{{ t("connection.mqttPublish") }}</span>
      <Button size="sm" variant="ghost" class="h-6 text-xs" @click="clearForm">{{ t("common.clear") }}</Button>
    </div>

    <!-- Topic + QoS + Retain 行 -->
    <div class="form-row">
      <div class="form-group flex-1">
        <label class="form-label">{{ t("connection.mqttTopic") }}</label>
        <div class="relative flex min-w-0 items-center">
          <input ref="topicInputRef" v-model="topic" class="form-input w-full pr-9! font-mono text-xs" :placeholder="t('connection.mqttTopicExample')" @keydown.enter="publish()" />
          <Popover v-model:open="historyOpen">
            <PopoverTrigger as-child>
              <button type="button" class="absolute right-1 flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-muted disabled:opacity-40" :disabled="!history.length" :aria-label="t('connection.mqttPublishHistory')" :title="t('connection.mqttPublishHistory')">
                <ChevronUp class="h-3.5 w-3.5" />
              </button>
            </PopoverTrigger>
            <PopoverContent side="top" align="end" :avoid-collisions="false" class="w-[min(480px,calc(100vw-24px))] gap-0 p-1" @open-auto-focus="focusLatestHistory">
              <div ref="historyListRef" class="max-h-[min(320px,50vh)] overflow-y-auto" :aria-label="t('connection.mqttPublishHistory')">
                <div v-for="entry in history" :key="historyEntryKey(entry)" class="group flex items-center rounded hover:bg-accent focus-within:bg-accent">
                  <button type="button" data-history-entry class="flex min-w-0 flex-1 items-center gap-3 px-2 py-2 text-left text-xs outline-hidden focus-visible:ring-1 focus-visible:ring-ring" :title="entry.topic" @click="selectHistory(entry)">
                    <span class="min-w-0 flex-1 truncate font-mono text-primary">{{ entry.topic }}</span>
                    <span class="shrink-0 text-muted-foreground">QoS:{{ entry.qos }} &nbsp; retain:{{ entry.retain ? 1 : 0 }}</span>
                  </button>
                  <button
                    type="button"
                    class="mr-1 flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground opacity-0 hover:text-destructive focus:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
                    :aria-label="t('connection.mqttDeletePublishHistory', { topic: entry.topic })"
                    @click="deleteHistory(entry)"
                  >
                    <X class="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </PopoverContent>
          </Popover>
        </div>
      </div>
    </div>

    <div class="form-row form-row-wrap">
      <!-- QoS -->
      <div class="form-group">
        <label class="form-label">QoS</label>
        <div class="segmented-control">
          <button v-for="(label, i) in qosLabels" :key="i" class="segment-item" :class="{ active: qos === i }" :title="qosHints[i]" @click="qos = i as 0 | 1 | 2">
            {{ label }}
          </button>
        </div>
      </div>

      <!-- Retain -->
      <div class="form-group form-group-check">
        <label class="form-label">&nbsp;</label>
        <label class="checkbox-label">
          <input type="checkbox" :checked="retain" @change="retain = !retain" class="form-checkbox" />
          <span class="text-xs">{{ t("connection.mqttRetainMessage") }}</span>
        </label>
      </div>

      <!-- 编码格式 -->
      <div class="form-group">
        <label class="form-label">{{ t("connection.mqttPayloadEncoding") }}</label>
        <LightDropdown
          :model-value="encoding"
          :items="encodingOptions"
          :aria-label="t('connection.mqttPayloadEncoding')"
          trigger-class="inline-flex h-7 items-center justify-between gap-2 rounded border bg-background px-1.5 text-xs hover:bg-muted"
          :match-trigger-width="false"
          @update:model-value="encoding = $event as PayloadEncoding"
        />
      </div>
    </div>

    <!-- Payload -->
    <div class="form-group flex-1 flex flex-col min-h-0">
      <label class="form-label">{{ t("connection.mqttPayload") }}</label>
      <textarea ref="payloadTextareaRef" v-model="payloadText" class="form-textarea font-mono text-xs" :style="{ height: `${payloadHeight}px`, maxHeight: `${maxPayloadHeight()}px` }" :placeholder="payloadPlaceholder" @keydown.ctrl.enter="publish()" />
      <span class="form-hint">{{ t("connection.mqttPublishShortcut") }}</span>
    </div>

    <!-- 状态提示 -->
    <div v-if="error" class="publish-error">{{ error }}</div>
    <div v-if="success" class="publish-success">✓ {{ t("connection.mqttPublishSuccess") }}</div>

    <!-- 操作按钮 -->
    <div class="form-actions">
      <Button size="sm" class="publish-btn" :disabled="loading || !topic.trim()" @click="publish">
        {{ loading ? t("connection.mqttPublishing") : t("connection.mqttPublish") }}
      </Button>
    </div>
  </div>
</template>

<style scoped>
.publish-panel {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-top: 1px solid var(--color-border);
  background: var(--color-background);
}

.payload-resize-handle {
  position: absolute;
  top: -4px;
  left: 0;
  right: 0;
  z-index: 1;
  height: 9px;
  cursor: ns-resize;
}

.payload-resize-handle::before {
  content: "";
  position: absolute;
  top: 3px;
  left: 0;
  right: 0;
  height: 1px;
  background-color: var(--color-border);
  transition: background-color 0.15s ease;
}

.payload-resize-handle:hover::before,
.payload-resize-handle:focus-visible::before {
  background-color: color-mix(in srgb, var(--color-text) 20%, transparent);
}

.payload-resize-handle:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: -2px;
}

.panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.panel-title {
  font-size: 12px;
  font-weight: 600;
  text-transform: uppercase;
  color: var(--color-text-secondary);
  letter-spacing: 0.5px;
}

.form-row {
  display: flex;
  gap: 8px;
  align-items: flex-end;
}

.form-row-wrap {
  flex-wrap: wrap;
}

.form-group {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.form-group-check {
  justify-content: flex-end;
}

.form-label {
  font-size: 11px;
  font-weight: 500;
  color: var(--color-text-secondary);
}

.form-input {
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  background: var(--color-background);
  color: var(--color-text);
  outline: none;
  box-sizing: border-box;
}

.form-input:focus {
  border-color: var(--color-primary);
  box-shadow: 0 0 0 1px var(--color-primary-alpha);
}

.form-textarea {
  padding: 6px 8px;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  background: var(--color-background);
  color: var(--color-text);
  outline: none;
  resize: none;
  min-height: 60px;
  box-sizing: border-box;
  line-height: 1.4;
}

.form-textarea:focus {
  border-color: var(--color-primary);
  box-shadow: 0 0 0 1px var(--color-primary-alpha);
}

.form-checkbox {
  width: 14px;
  height: 14px;
  cursor: pointer;
  accent-color: var(--color-primary);
}

.checkbox-label {
  display: flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
  user-select: none;
}

.form-hint {
  font-size: 10px;
  color: var(--color-text-tertiary);
  margin-top: 2px;
}

.segmented-control {
  display: flex;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  overflow: hidden;
}

.segment-item {
  padding: 2px 10px;
  font-size: 11px;
  font-weight: 500;
  border: none;
  background: transparent;
  color: var(--color-text-secondary);
  cursor: pointer;
  transition: all 0.15s;
  border-right: 1px solid var(--color-border);
  white-space: nowrap;
}

.segment-item:last-child {
  border-right: none;
}

.segment-item:hover {
  background: var(--color-background-secondary);
}

.segment-item.active {
  background: var(--color-primary);
  color: white;
}

.publish-error {
  font-size: 12px;
  color: var(--color-error);
  padding: 4px 8px;
  background: var(--color-error-bg);
  border-radius: 4px;
}

.publish-success {
  font-size: 12px;
  color: var(--color-success);
  padding: 4px 8px;
  background: color-mix(in srgb, var(--color-success) 12%, transparent);
  border-radius: 4px;
  font-weight: 500;
}

.form-actions {
  display: flex;
  gap: 8px;
}

.publish-btn {
  flex: 1;
  height: 30px;
  font-size: 13px;
  font-weight: 500;
}
</style>
