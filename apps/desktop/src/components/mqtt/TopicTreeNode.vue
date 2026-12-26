<script setup lang="ts">
import type { MqttSavedTopic, MqttSubscriptionState, MqttSubscriptionStatus, MqttTopicNode } from "@/types/mqtt";
import { ChevronRight, ChevronDown, Pencil, Power, Trash2 } from "@lucide/vue";
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";

interface Props {
  node: MqttTopicNode;
  depth: number;
  selectedTopic: string;
  subscribedTopics: [string, string][];
  subscriptionStatuses: MqttSubscriptionStatus[];
  savedTopics: MqttSavedTopic[];
  filter?: string;
}

const props = defineProps<Props>();
const { t } = useI18n();
const emit = defineEmits<{
  select: [topic: string];
  toggleEnabled: [config: MqttSavedTopic];
  edit: [config: MqttSavedTopic];
  delete: [config: MqttSavedTopic];
}>();

const expanded = ref(props.depth < 2);
const savedConfig = computed(() => props.savedTopics.find((config) => config.topic === props.node.fullPath));
const active = computed(() => props.subscribedTopics.some(([topic]) => topic === props.node.fullPath));
const enabled = computed(() => savedConfig.value?.enabled !== false);
const runtimeStatus = computed(() => props.subscriptionStatuses.find((entry) => entry.topic === props.node.fullPath));
const rejectedError = computed(() => (runtimeStatus.value?.status === "rejected" ? (runtimeStatus.value.error ?? "") : ""));
const displayStatus = computed<MqttSubscriptionState>(() => {
  const status = runtimeStatus.value?.status;
  if (status) return status;
  if (active.value) return "subscribed";
  return enabled.value ? "pending" : "disabled";
});
const statusLabel = computed(() => {
  switch (displayStatus.value) {
    case "subscribed":
      return t("connection.mqttSubscriptionStatusActive");
    case "pending":
      return t("connection.mqttSubscriptionStatusPending");
    case "rejected":
      return t("connection.mqttSubscriptionStatusRejected");
    case "disconnected":
      return t("connection.mqttSubscriptionStatusDisconnected");
    default:
      return t("connection.mqttSubscriptionStatusDisabled");
  }
});
const statusClass = computed(() => {
  if (displayStatus.value === "rejected") return "font-medium text-destructive";
  if (displayStatus.value === "pending") return "text-amber-600 dark:text-amber-400";
  return "text-muted-foreground";
});
const visible = computed(() => {
  const filter = props.filter?.trim().toLowerCase();
  if (!filter) return true;
  const matches = (node: MqttTopicNode): boolean =>
    node.fullPath.toLowerCase().includes(filter) ||
    !!props.savedTopics
      .find((config) => config.topic === node.fullPath)
      ?.alias?.toLowerCase()
      .includes(filter) ||
    (node.children ?? []).some(matches);
  return matches(props.node);
});

function toggle() {
  expanded.value = !expanded.value;
}
</script>

<template>
  <div v-if="visible">
    <div
      :data-mqtt-subscription-row="node.fullPath"
      class="group flex min-h-8 items-center gap-1 border-b border-border/50 py-1 pr-1 text-[13px] transition-colors"
      :class="[
        selectedTopic === node.fullPath ? 'border-l-2 border-l-primary bg-primary/10 pl-1 text-primary' : 'border-l-2 border-l-transparent pl-1 hover:bg-muted/60',
        selectedTopic !== node.fullPath && displayStatus === 'rejected' ? 'bg-destructive/5 text-destructive' : selectedTopic !== node.fullPath ? 'text-foreground/90' : '',
      ]"
      :style="{ paddingLeft: `${depth * 14 + 4}px` }"
    >
      <button v-if="node.children?.length" type="button" class="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted" @click.stop="toggle">
        <ChevronRight v-if="!expanded" class="h-3.5 w-3.5" />
        <ChevronDown v-else class="h-3.5 w-3.5" />
      </button>
      <span v-else class="w-5 shrink-0" />

      <button type="button" class="min-w-0 flex-1 truncate text-left font-mono font-medium" :title="node.fullPath" @click="node.isLeaf ? emit('select', node.fullPath) : toggle()">{{ node.name }}<span v-if="!node.isLeaf" class="text-muted-foreground/70">/</span></button>

      <span v-if="savedConfig?.alias" data-mqtt-topic-alias class="max-w-32 truncate text-xs text-muted-foreground" :title="savedConfig.alias">{{ savedConfig.alias }}</span>
      <template v-if="savedConfig">
        <span class="shrink-0 rounded border px-1 py-0.5 text-[10px] text-muted-foreground">QoS {{ savedConfig.qos === "atmostonce" ? 0 : savedConfig.qos === "atleastonce" ? 1 : 2 }}</span>
        <span v-if="savedConfig.noLocal" class="shrink-0 rounded border border-blue-400/40 px-1 py-0.5 text-[10px] text-blue-600 dark:text-blue-400" :title="t('connection.mqttNoLocalMqtt5Only')">NL</span>
        <span class="hidden shrink-0 text-[10px] sm:inline" :class="statusClass" :title="rejectedError || undefined" :data-mqtt-subscription-status="displayStatus">{{ statusLabel }}</span>
        <button
          type="button"
          class="flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
          :title="enabled ? t('connection.mqttSubscriptionDisable') : t('connection.mqttSubscriptionEnable')"
          :data-mqtt-subscription-toggle="node.fullPath"
          @click.stop="emit('toggleEnabled', savedConfig)"
        >
          <Power class="h-3.5 w-3.5" :class="displayStatus === 'subscribed' ? 'text-emerald-600 dark:text-emerald-400' : displayStatus === 'rejected' ? 'text-destructive' : ''" />
        </button>
        <button type="button" class="flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground" :title="t('connection.mqttSubscriptionEdit')" @click.stop="emit('edit', savedConfig)">
          <Pencil class="h-3.5 w-3.5" />
        </button>
        <button type="button" class="flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-destructive/10 hover:text-destructive" :title="t('connection.mqttSubscriptionDelete')" @click.stop="emit('delete', savedConfig)">
          <Trash2 class="h-3.5 w-3.5" />
        </button>
      </template>
    </div>

    <TopicTreeNode
      v-if="expanded"
      v-for="child in node.children"
      :key="child.fullPath"
      :node="child"
      :depth="depth + 1"
      :selected-topic="selectedTopic"
      :subscribed-topics="subscribedTopics"
      :subscription-statuses="subscriptionStatuses"
      :saved-topics="savedTopics"
      :filter="filter"
      @select="emit('select', $event)"
      @toggle-enabled="emit('toggleEnabled', $event)"
      @edit="emit('edit', $event)"
      @delete="emit('delete', $event)"
    />
  </div>
</template>

<script lang="ts">
export default { name: "TopicTreeNode" };
</script>
