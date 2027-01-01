<script setup lang="ts">
import { ref, watch, computed, onBeforeUnmount, useId } from "vue";
import { useI18n } from "vue-i18n";
import { RefreshCw } from "@lucide/vue";
import { RecycleScroller } from "vue-virtual-scroller";
import "vue-virtual-scroller/dist/vue-virtual-scroller.css";
import type { NamespaceRef, TopicRef, TopicInfo, ListTopicsOpts, MqListPageRequest, MqSystemKind, RocketMqTopicMessageType } from "@/types/mq";
import { mqListTopics, mqListTopicsPage, mqCreateTopic, mqDeleteTopic, mqUpdatePartitions, mqGetClusterInfo, mqGetTopicMessageCounts } from "@/lib/backend/api";
import type { ClusterInfo } from "@/types/mq";
import RocketMqTopicDialogs, { type RocketMqTopicDialogKind } from "./rocketmq/RocketMqTopicDialogs.vue";
import SendMessagePanel from "./SendMessagePanel.vue";
import ExchangesPanel from "./ExchangesPanel.vue";
import MqTypeFilterBar from "./shared/MqTypeFilterBar.vue";
import type { MqTab } from "@/lib/mq/mqConsoleDefaults";
import { isAllVhostsNamespace, resolveMqRowNamespace } from "@/lib/mq/mqConsoleDefaults";
import { formatMqRateCompact, rabbitMqArgumentsSummary, rabbitMqFeatureBadges, rabbitMqQueueType, type RabbitMqFeatureBadge } from "@/lib/mq/rabbitmqQueueFeatures";
import { formatError } from "@/lib/backend/errorUtils";
import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";
import { DEFAULT_ROCKETMQ_TOPIC_TYPE_FILTERS, isProtectedRocketMqTopic, isRocketMqBusinessMessageType, matchesRocketMqTypeFilters, resolveRocketMqMessageType, ROCKETMQ_CREATABLE_TOPIC_MESSAGE_TYPES, ROCKETMQ_TOPIC_MESSAGE_TYPES } from "@/lib/mq/rocketmqTopicTypes";
import { useMqMutationGuard } from "@/composables/useMqMutationGuard";
import DangerConfirmDialog from "@/components/editor/DangerConfirmDialog.vue";
import MqListPagination from "./shared/MqListPagination.vue";
import { useMqTopicColumnResize } from "@/composables/useMqTopicColumnResize";

const TOPIC_ROW_HEIGHT = 44;
const RABBITMQ_DEFAULT_PAGE_SIZE = 100;
const RABBITMQ_SEARCH_DEBOUNCE_MS = 250;
const KAFKA_MESSAGE_COUNT_UNITS = ["k", "M", "B", "T", "P", "E"];
const KAFKA_MESSAGE_COUNT_BATCH_SIZE = 100;

type VirtualTopicRow = {
  id: string;
  topic: TopicInfo;
};

interface Props {
  connectionId: string;
  tenant?: string;
  namespace?: string;
  readOnly?: boolean;
  supportsPartitionedTopics?: boolean;
  supportsSubscriptions?: boolean;
  isFlatMqCluster?: boolean;
  mqSystemKind?: MqSystemKind;
  supportsExchanges?: boolean;
  supportsCreateTopic?: boolean;
  supportsDeleteTopic?: boolean;
  supportsTopicStats?: boolean;
  supportsBrokerAdmin?: boolean;
  supportsMessageQuery?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  supportsCreateTopic: undefined,
  supportsDeleteTopic: undefined,
  supportsTopicStats: undefined,
  supportsBrokerAdmin: undefined,
  supportsMessageQuery: undefined,
});
const emit = defineEmits<{
  topicSelected: [topic: TopicInfo];
  navigateTab: [payload: { tab: MqTab; topic?: TopicInfo; subscription?: string; preferDlqTopic?: boolean }];
}>();

const { t } = useI18n();
const kafkaConfigsId = useId();

const topics = ref<TopicInfo[]>([]);
const loading = ref(false);
const error = ref<string>();
const dialogError = ref<string>();
const showCreateDialog = ref(false);
const showPartitionsDialog = ref(false);
const selectedTopic = ref<TopicInfo>();
const editingTopic = ref<TopicInfo>();
const topicSearch = ref("");
const deleteTarget = ref<TopicInfo>();
const showDeleteDialog = ref(false);
const deleting = ref(false);

const clusterInfo = ref<ClusterInfo>();
const activeRocketMqDialog = ref<RocketMqTopicDialogKind | null>(null);
const rocketMqDialogTopic = ref<TopicInfo>();
const showSendDialog = ref(false);
const sendDialogTopic = ref<TopicInfo>();

const ROCKETMQ_PERM_OPTIONS = [
  { value: 6, labelKey: "mqTopics.permReadWrite" },
  { value: 4, labelKey: "mqTopics.permRead" },
  { value: 2, labelKey: "mqTopics.permWrite" },
] as const;

const replicationFactorInput = ref<HTMLInputElement>();
const formData = ref({
  topicName: "",
  persistent: true,
  partitioned: false,
  replicationFactor: 1,
  partitions: 4,
  messageType: "NORMAL" as RocketMqTopicMessageType,
  brokerName: "",
  readQueueNums: 8,
  writeQueueNums: 8,
  perm: 6,
});

const kafkaConfigsInput = ref("");
const newPartitions = ref(4);

const includeNonPersistent = ref(false);
const includeSystemTopics = ref(false);
const messageTypeFilters = ref<Record<RocketMqTopicMessageType, boolean>>({
  ...DEFAULT_ROCKETMQ_TOPIC_TYPE_FILTERS,
});

const isRocketMqCluster = computed(() => props.mqSystemKind === "rocketmq");
const isKafkaCluster = computed(() => props.mqSystemKind === "kafka");
const isRabbitMqCluster = computed(() => props.mqSystemKind === "rabbitmq");
const kafkaTopicLoadKey = computed(() => `dbx-kafka-auto-load-topics:${props.connectionId}`);
const kafkaAutoLoadTopics = ref(true);
const kafkaTopicsRequested = ref(false);
const kafkaVisibleRange = ref<{ start: number; end: number }>();
const kafkaMessageCounts = ref(new Map<string, number | null>());
const retryingKafkaTopic = ref<string>();
let kafkaCountRequestSequence: number | undefined;
// RabbitMQ "all vhosts" mode: rows carry their own vhost in `namespace`.
const showNamespaceColumn = computed(() => isRabbitMqCluster.value && isAllVhostsNamespace(props.namespace));
// RabbitMQ splits the topics tab into Queues (topics table) and Exchanges views.
const showRabbitMqSubTabs = computed(() => isRabbitMqCluster.value && props.supportsExchanges === true);
const rabbitMqSubTab = ref<"queues" | "exchanges">("queues");
const rabbitMqMessageSort = ref<"asc" | "desc" | null>(null);
const rabbitMqPage = ref(1);
const rabbitMqPageSize = ref(RABBITMQ_DEFAULT_PAGE_SIZE);
const rabbitMqTotalCount = ref(0);
const rabbitMqHasMore = ref(false);
let topicLoadSequence = 0;
let topicSearchTimer: ReturnType<typeof setTimeout> | undefined;
const rocketMqTopicTypeOptions = ROCKETMQ_TOPIC_MESSAGE_TYPES;
const rocketMqCreatableTopicTypes = ROCKETMQ_CREATABLE_TOPIC_MESSAGE_TYPES;
const rocketMqClusterName = computed(() => clusterInfo.value?.clusterId ?? "-");
const rocketMqBrokerOptions = computed(() => clusterInfo.value?.brokers ?? []);
const rocketMqMasterBrokers = computed(() => rocketMqBrokerOptions.value.filter((broker) => !broker.role || broker.role === "MASTER"));

const typeFilteredTopics = computed(() => {
  let rows = topics.value;
  if (isRocketMqCluster.value) {
    rows = rows.filter((topic) => matchesRocketMqTypeFilters(topic, messageTypeFilters.value));
  } else if (props.isFlatMqCluster && !includeSystemTopics.value) {
    rows = rows.filter((topic) => !topic.internal);
  }
  return rows;
});

const filteredTopics = computed(() => {
  const query = topicSearch.value.trim().toLowerCase();
  if (!query) return typeFilteredTopics.value;
  return typeFilteredTopics.value.filter((topic) => {
    return topic.name.toLowerCase().includes(query) || topic.shortName.toLowerCase().includes(query);
  });
});

const displayedTopics = computed(() => {
  if (!isRabbitMqCluster.value || !rabbitMqMessageSort.value) return filteredTopics.value;
  const direction = rabbitMqMessageSort.value === "asc" ? 1 : -1;
  return [...filteredTopics.value].sort((left, right) => {
    const countDifference = (rabbitMqReadyMessageCount(left) - rabbitMqReadyMessageCount(right)) * direction;
    return countDifference || left.shortName.localeCompare(right.shortName);
  });
});

/** Stable ids for RecycleScroller; avoids mounting all topic rows at once. */
const virtualTopicRows = computed<VirtualTopicRow[]>(() =>
  displayedTopics.value.map((topic) => ({
    id: showNamespaceColumn.value ? `${topic.namespace ?? ""}:${topic.name}` : topic.name,
    topic,
  })),
);

const { columns: topicColumns, gridTemplateColumns: topicsGridTemplate, minWidth: topicsTableMinWidthPx, resizingColumn, onResizeStart } = useMqTopicColumnResize(() => props.mqSystemKind, showNamespaceColumn);

const userTopicCount = computed(() => {
  if (isRocketMqCluster.value) {
    return topics.value.filter((topic) => isRocketMqBusinessMessageType(resolveRocketMqMessageType(topic))).length;
  }
  return topics.value.filter((topic) => !topic.internal).length;
});

function topicRowSelected(topic: TopicInfo): boolean {
  return selectedTopic.value?.name === topic.name && selectedTopic.value?.namespace === topic.namespace;
}

function rabbitMqReadyMessageCount(topic: TopicInfo): number {
  return topic.messagesReady ?? topic.messageCount ?? 0;
}

function formatKafkaMessageCount(count: number | undefined): string {
  if (count == null || !Number.isInteger(count) || count < 0) return "-";
  if (count < 10_000) return String(count);

  let unitIndex = 0;
  let divisor = 1_000;
  // Advance at the rounding boundary so a count never displays as 1000k.
  while (unitIndex < KAFKA_MESSAGE_COUNT_UNITS.length - 1 && count >= divisor * 999.5) {
    unitIndex += 1;
    divisor *= 1_000;
  }
  const rounded = count < 10 * divisor ? Math.round(count / (divisor / 10)) / 10 : Math.round(count / divisor);
  return `${rounded}${KAFKA_MESSAGE_COUNT_UNITS[unitIndex]}`;
}

/** Queue type label for the type column; unknown types are never guessed. */
function rabbitMqQueueTypeLabel(topic: TopicInfo): string {
  return rabbitMqQueueType(topic) ?? t("mqTopics.rabbitmqQueueTypeUnknown");
}

function rabbitMqQueueTypeBadgeClass(topic: TopicInfo): string {
  const type = rabbitMqQueueType(topic);
  if (type === "quorum") return "badge-info";
  if (type === "stream") return "badge-warning";
  return "badge-default";
}

function rabbitMqFeatureBadgesFor(topic: TopicInfo): RabbitMqFeatureBadge[] {
  return rabbitMqFeatureBadges(topic);
}

/** Tooltip for the message-count column: Ready / Unacked / Total / Consumers. */
function rabbitMqMessageCountTitle(topic: TopicInfo): string {
  const parts = [`${t("mqRabbitMqMonitoring.messagesReady")}: ${topic.messagesReady ?? "-"}`, `${t("mqRabbitMqMonitoring.messagesUnacked")}: ${topic.messagesUnacked ?? "-"}`, `${t("mqTopics.messageCount")}: ${topic.messageCount ?? "-"}`];
  if (topic.consumerCount !== undefined) parts.push(`${t("mqTopics.consumers")}: ${topic.consumerCount}`);
  if (topic.state) parts.push(`${t("mqTopics.rabbitmqState")}: ${topic.state}`);
  const summary = rabbitMqArgumentsSummary(topic);
  if (summary) parts.push(`${t("mqTopics.rabbitmqArguments")}: ${summary}`);
  return parts.join(" · ");
}

/** Tooltip for the rates column; rates are msg/s sampled by the management API. */
function rabbitMqRatesTitle(): string {
  return `${t("mqTopics.rabbitmqPublishRate")} / ${t("mqTopics.rabbitmqDeliverRate")} / ${t("mqTopics.rabbitmqAckRate")} (msg/s)`;
}

function toggleRabbitMqMessageSort() {
  rabbitMqMessageSort.value = rabbitMqMessageSort.value === "desc" ? "asc" : "desc";
  rabbitMqPage.value = 1;
  void loadTopics();
}

function topicTypeLabel(topic: TopicInfo): string {
  if (isRocketMqCluster.value) {
    const type = resolveRocketMqMessageType(topic);
    return t(`mqTopics.rocketmqType.${type.toLowerCase()}`);
  }
  if (topic.internal) return t("mqTopics.systemTopic");
  if (topic.partitioned) return t("mqTopics.partitionedTopic");
  return t("mqTopics.normalTopic");
}

function topicTypeBadgeClass(topic: TopicInfo): string {
  if (isRocketMqCluster.value) {
    const type = resolveRocketMqMessageType(topic);
    if (type === "SYSTEM" || type === "RETRY" || type === "DLQ") return "badge-warning";
    if (type === "DELAY" || type === "FIFO" || type === "TRANSACTION") return "badge-info";
    return "badge-default";
  }
  if (topic.internal) return "badge-warning";
  if (topic.partitioned) return "badge-info";
  return "badge-default";
}

function isTopicProtected(topic: TopicInfo): boolean {
  return isRocketMqCluster.value ? isProtectedRocketMqTopic(topic) : !!topic.internal;
}
const editingCurrentPartitions = computed(() => editingTopic.value?.partitions ?? 0);
const canSubmitPartitionUpdate = computed(() => {
  const current = editingCurrentPartitions.value;
  return !props.readOnly && current > 0 && Number.isFinite(newPartitions.value) && newPartitions.value > current;
});

const { confirmMqWrite } = useMqMutationGuard(() => props.connectionId);

async function guardWritable(operation: string): Promise<boolean> {
  if (props.readOnly) {
    error.value = t("mqTopics.readOnly");
    return false;
  }
  return confirmMqWrite(operation);
}

async function loadTopics() {
  kafkaMessageCounts.value.clear();
  retryingKafkaTopic.value = undefined;
  if (!props.tenant || !props.namespace) {
    topicLoadSequence += 1;
    topics.value = [];
    rabbitMqTotalCount.value = 0;
    rabbitMqHasMore.value = false;
    loading.value = false;
    return;
  }
  if (isKafkaCluster.value) kafkaTopicsRequested.value = true;
  const loadSequence = ++topicLoadSequence;
  loading.value = true;
  error.value = undefined;
  try {
    const ns: NamespaceRef = {
      tenant: props.tenant,
      namespace: props.namespace,
    };
    const opts: ListTopicsOpts = {
      includeNonPersistent: includeNonPersistent.value,
    };
    if (isRabbitMqCluster.value) {
      const pagination: MqListPageRequest = {
        page: rabbitMqPage.value,
        pageSize: rabbitMqPageSize.value,
        search: topicSearch.value.trim() || undefined,
        sort: rabbitMqMessageSort.value ? "messagesReady" : "name",
        sortDescending: rabbitMqMessageSort.value === "desc",
      };
      const result = await mqListTopicsPage(props.connectionId, ns, opts, pagination);
      if (loadSequence !== topicLoadSequence) return;
      const lastPage = Math.max(1, Math.ceil(result.totalCount / result.pageSize));
      if (result.page > lastPage) {
        rabbitMqPage.value = lastPage;
        void loadTopics();
        return;
      }
      topics.value = result.items;
      rabbitMqPage.value = result.page;
      rabbitMqPageSize.value = result.pageSize;
      rabbitMqTotalCount.value = result.totalCount;
      rabbitMqHasMore.value = result.hasMore;
    } else {
      const result = await mqListTopics(props.connectionId, ns, opts);
      if (loadSequence !== topicLoadSequence) return;
      topics.value = result;
      rabbitMqTotalCount.value = topics.value.length;
      rabbitMqHasMore.value = false;
    }
  } catch (e: unknown) {
    if (loadSequence !== topicLoadSequence) return;
    error.value = formatError(e);
  } finally {
    if (loadSequence === topicLoadSequence) loading.value = false;
  }
}

function updateKafkaVisibleRange(start: number, end: number) {
  const range = kafkaVisibleRange.value;
  if (range?.start !== start || range.end !== end) kafkaVisibleRange.value = { start, end };
}

async function loadVisibleKafkaCounts() {
  const range = kafkaVisibleRange.value;
  const sequence = topicLoadSequence;
  if (!isKafkaCluster.value || loading.value || error.value || !range || kafkaCountRequestSequence === sequence) return;

  const names = displayedTopics.value
    .slice(range.start, range.end)
    .filter((topic) => !kafkaMessageCounts.value.has(topic.name))
    .slice(0, KAFKA_MESSAGE_COUNT_BATCH_SIZE)
    .map((topic) => topic.name);
  if (!names.length) return;

  kafkaCountRequestSequence = sequence;
  await fetchKafkaCounts(names, sequence);
  if (sequence !== topicLoadSequence) return;

  kafkaCountRequestSequence = undefined;
  void loadVisibleKafkaCounts();
}

async function retryKafkaCount(name: string) {
  if (loading.value || retryingKafkaTopic.value !== undefined || kafkaMessageCounts.value.get(name) !== null) return;

  const sequence = topicLoadSequence;
  retryingKafkaTopic.value = name;
  await fetchKafkaCounts([name], sequence);
  if (sequence === topicLoadSequence) retryingKafkaTopic.value = undefined;
}

async function fetchKafkaCounts(names: string[], sequence: number) {
  let counts: Record<string, number> = {};
  try {
    counts = await mqGetTopicMessageCounts(props.connectionId, names);
  } catch {
    // An unavailable count leaves the topic row usable.
  }
  if (sequence !== topicLoadSequence) return;

  for (const name of names) {
    const count = Object.prototype.hasOwnProperty.call(counts, name) ? counts[name] : undefined;
    kafkaMessageCounts.value.set(name, count ?? null);
  }
}

function kafkaMessageCountTitle(topic: TopicInfo): string | undefined {
  const count = kafkaMessageCounts.value.get(topic.name);
  return count != null && count >= 0 && Number.isSafeInteger(count) ? count.toLocaleString() : undefined;
}

function setKafkaAutoLoadTopics(enabled: boolean) {
  kafkaAutoLoadTopics.value = enabled;
  safeLocalStorageSet(kafkaTopicLoadKey.value, String(enabled));
  if (enabled && !kafkaTopicsRequested.value && !loading.value) void loadTopics();
}

function changeRabbitMqPage(page: number) {
  if (page < 1 || page === rabbitMqPage.value) return;
  rabbitMqPage.value = page;
  void loadTopics();
}

function changeRabbitMqPageSize(pageSize: number) {
  rabbitMqPageSize.value = pageSize;
  rabbitMqPage.value = 1;
  void loadTopics();
}

async function loadClusterInfo() {
  if (!isRocketMqCluster.value || props.supportsBrokerAdmin === false) return;
  try {
    clusterInfo.value = await mqGetClusterInfo(props.connectionId);
  } catch (e: unknown) {
    console.warn("[DBX] Failed to load RocketMQ cluster info:", e);
  }
}

function openCreateDialog() {
  if (props.supportsCreateTopic === false) return;
  if (props.readOnly) {
    error.value = t("mqTopics.readOnly");
    return;
  }
  dialogError.value = undefined;
  const defaultBroker = rocketMqMasterBrokers.value[0]?.brokerName ?? rocketMqBrokerOptions.value[0]?.brokerName ?? "";
  formData.value = {
    topicName: "",
    persistent: true,
    partitioned: props.isFlatMqCluster ?? false,
    replicationFactor: 1,
    partitions: 4,
    messageType: "NORMAL",
    brokerName: defaultBroker,
    readQueueNums: 8,
    writeQueueNums: 8,
    perm: 6,
  };
  kafkaConfigsInput.value = "";
  showCreateDialog.value = true;
}

function openRocketMqDialog(kind: RocketMqTopicDialogKind, topic: TopicInfo) {
  if (kind === "status" && props.supportsTopicStats === false) return;
  if (kind === "route" && props.supportsBrokerAdmin === false) return;
  rocketMqDialogTopic.value = topic;
  activeRocketMqDialog.value = kind;
}

function closeRocketMqDialog() {
  activeRocketMqDialog.value = null;
  rocketMqDialogTopic.value = undefined;
}

function handleRocketMqNavigate(payload: { tab: "subscriptions" | "messages"; subscription?: string }) {
  if (!rocketMqDialogTopic.value) return;
  if (payload.tab === "messages") {
    openSendDialog(rocketMqDialogTopic.value);
    closeRocketMqDialog();
    return;
  }
  emit("navigateTab", {
    tab: payload.tab,
    topic: rocketMqDialogTopic.value,
    subscription: payload.subscription,
  });
  closeRocketMqDialog();
}

function openSendDialog(topic: TopicInfo) {
  sendDialogTopic.value = topic;
  showSendDialog.value = true;
}

function closeSendDialog() {
  showSendDialog.value = false;
  sendDialogTopic.value = undefined;
}

function navigateToMessages(topic: TopicInfo) {
  if (isRocketMqCluster.value) {
    openSendDialog(topic);
    return;
  }
  emit("navigateTab", { tab: "messages", topic });
}

function navigateToMessageQuery(topic: TopicInfo, preferDlqTopic = false) {
  if (props.supportsMessageQuery === false) return;
  emit("navigateTab", {
    tab: "messages",
    topic,
    preferDlqTopic,
  });
}

function isDlqTopic(topic: TopicInfo): boolean {
  return resolveRocketMqMessageType(topic) === "DLQ";
}

function openPartitionsDialog(topic: TopicInfo) {
  if (props.readOnly) {
    error.value = t("mqTopics.readOnly");
    return;
  }
  dialogError.value = undefined;
  if (!topic.partitions || topic.partitions < 1) {
    error.value = t("mqTopics.currentPartitionsUnknown");
    return;
  }
  editingTopic.value = topic;
  newPartitions.value = topic.partitions + 1;
  showPartitionsDialog.value = true;
}

async function handleCreate() {
  if (props.supportsCreateTopic === false) return;
  if (isKafkaCluster.value && !replicationFactorInput.value?.reportValidity()) return;
  if (!(await guardWritable(t("mqTopics.create")))) return;
  if (!formData.value.topicName.trim() || !props.tenant || !props.namespace) {
    dialogError.value = t("mqTopics.topicNameRequired");
    return;
  }
  const kafkaConfigs = new Map<string, string>();
  if (isKafkaCluster.value) {
    for (const line of kafkaConfigsInput.value.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const separator = line.indexOf("=");
      const key = separator < 0 ? "" : line.slice(0, separator).trim();
      if (!key || kafkaConfigs.has(key)) {
        dialogError.value = t("mqTopics.invalidKafkaConfigs");
        return;
      }
      kafkaConfigs.set(key, line.slice(separator + 1));
    }
  }
  loading.value = true;
  error.value = undefined;
  try {
    const topicRef: TopicRef = {
      tenant: props.tenant,
      namespace: props.namespace,
      topic: formData.value.topicName,
      persistent: formData.value.persistent,
    };
    if (kafkaConfigs.size) {
      topicRef.kafkaConfigs = Object.fromEntries(kafkaConfigs);
    }
    if (isKafkaCluster.value) topicRef.replicationFactor = formData.value.replicationFactor;
    if (isRocketMqCluster.value) {
      topicRef.messageType = formData.value.messageType;
      topicRef.brokerName = formData.value.brokerName || undefined;
      topicRef.readQueueNums = formData.value.readQueueNums;
      topicRef.writeQueueNums = formData.value.writeQueueNums;
      topicRef.perm = formData.value.perm;
    }
    const partitions = props.supportsPartitionedTopics !== false && formData.value.partitioned ? formData.value.partitions : undefined;
    await mqCreateTopic(props.connectionId, topicRef, partitions);
    showCreateDialog.value = false;
    dialogError.value = undefined;
    await loadTopics();
  } catch (e: unknown) {
    dialogError.value = formatError(e);
  } finally {
    loading.value = false;
  }
}

function handleDelete(topic: TopicInfo) {
  if (props.supportsDeleteTopic === false) return;
  if (props.readOnly) {
    error.value = t("mqTopics.readOnly");
    return;
  }
  deleteTarget.value = topic;
  showDeleteDialog.value = true;
}

async function confirmDelete() {
  if (props.supportsDeleteTopic === false) return;
  if (!(await guardWritable(t("mqTopics.delete")))) return;
  const topic = deleteTarget.value;
  if (!topic || !props.tenant || !props.namespace) return;
  const namespace = resolveMqRowNamespace(topic, props.namespace);
  if (!namespace) {
    error.value = t("mqAdmin.selectNamespaceToWrite");
    showDeleteDialog.value = false;
    return;
  }
  deleting.value = true;
  error.value = undefined;
  try {
    const topicRef: TopicRef = {
      tenant: props.tenant,
      namespace,
      topic: topic.shortName,
      persistent: topic.persistent,
    };
    await mqDeleteTopic(props.connectionId, topicRef, false);
    if (selectedTopic.value?.name === topic.name && selectedTopic.value?.namespace === topic.namespace) {
      selectedTopic.value = undefined;
    }
    showDeleteDialog.value = false;
    await loadTopics();
  } catch (e: unknown) {
    error.value = formatError(e);
  } finally {
    deleting.value = false;
  }
}

async function handleUpdatePartitions() {
  if (!(await guardWritable(t("mqTopics.adjustPartitions")))) return;
  if (!editingTopic.value || !props.tenant || !props.namespace) return;
  const currentPartitions = editingTopic.value.partitions;
  if (!currentPartitions || currentPartitions < 1) {
    dialogError.value = t("mqTopics.currentPartitionsUnknown");
    return;
  }
  if (newPartitions.value <= currentPartitions) {
    dialogError.value = t("mqTopics.partitionMustIncrease");
    return;
  }
  loading.value = true;
  error.value = undefined;
  try {
    const topicRef: TopicRef = {
      tenant: props.tenant,
      namespace: props.namespace,
      topic: editingTopic.value.shortName,
      persistent: editingTopic.value.persistent,
    };
    await mqUpdatePartitions(props.connectionId, topicRef, newPartitions.value);
    showPartitionsDialog.value = false;
    dialogError.value = undefined;
    await loadTopics();
  } catch (e: unknown) {
    dialogError.value = formatError(e);
  } finally {
    loading.value = false;
  }
}

function selectTopic(topic: TopicInfo) {
  selectedTopic.value = topic;
  emit("topicSelected", topic);
}

function normalizePartitionInput() {
  const min = editingCurrentPartitions.value + 1;
  if (!showPartitionsDialog.value || min <= 1) return;
  if (!Number.isFinite(Number(newPartitions.value)) || Number(newPartitions.value) < min) {
    newPartitions.value = min;
  }
}

watch(
  [() => props.connectionId, () => props.tenant, () => props.namespace, () => props.mqSystemKind],
  () => {
    if (topicSearchTimer) clearTimeout(topicSearchTimer);
    kafkaVisibleRange.value = undefined;
    kafkaMessageCounts.value.clear();
    retryingKafkaTopic.value = undefined;
    rabbitMqPage.value = 1;
    selectedTopic.value = undefined;
    if (isKafkaCluster.value) {
      topicLoadSequence += 1;
      topics.value = [];
      loading.value = false;
      error.value = undefined;
      kafkaTopicsRequested.value = false;
      kafkaAutoLoadTopics.value = safeLocalStorageGet(kafkaTopicLoadKey.value) !== "false";
    }
    if (!isKafkaCluster.value || kafkaAutoLoadTopics.value) void loadTopics();
    if (isRocketMqCluster.value) void loadClusterInfo();
  },
  { immediate: true },
);

watch(
  () => props.mqSystemKind,
  () => {
    if (isRocketMqCluster.value) void loadClusterInfo();
  },
  { immediate: true },
);

watch(includeNonPersistent, () => {
  rabbitMqPage.value = 1;
  loadTopics();
});

watch([displayedTopics, kafkaVisibleRange, loading, error], loadVisibleKafkaCounts, { flush: "post" });

watch(topicSearch, () => {
  if (!isRabbitMqCluster.value) return;
  if (topicSearchTimer) clearTimeout(topicSearchTimer);
  topicSearchTimer = setTimeout(() => {
    topicSearchTimer = undefined;
    rabbitMqPage.value = 1;
    void loadTopics();
  }, RABBITMQ_SEARCH_DEBOUNCE_MS);
});

watch(newPartitions, () => {
  if (dialogError.value === t("mqTopics.partitionMustIncrease") && canSubmitPartitionUpdate.value) {
    dialogError.value = undefined;
  }
});

onBeforeUnmount(() => {
  topicLoadSequence += 1;
  if (topicSearchTimer) clearTimeout(topicSearchTimer);
});
</script>

<template>
  <div class="topics-panel">
    <div v-if="showRabbitMqSubTabs" class="rabbitmq-subtabs">
      <button :class="{ active: rabbitMqSubTab === 'queues' }" @click="rabbitMqSubTab = 'queues'">{{ t("mqTopics.tabQueues") }}</button>
      <button :class="{ active: rabbitMqSubTab === 'exchanges' }" @click="rabbitMqSubTab = 'exchanges'">{{ t("mqTopics.tabExchanges") }}</button>
    </div>

    <ExchangesPanel v-if="showRabbitMqSubTabs && rabbitMqSubTab === 'exchanges'" :connection-id="connectionId" :tenant="tenant" :namespace="namespace" :read-only="readOnly" />

    <template v-else>
      <div class="panel-toolbar">
        <div class="toolbar-left">
          <h3>{{ t("mqTopics.title") }}</h3>
          <input v-model="topicSearch" type="search" class="topic-search" :placeholder="t('mqTopics.searchPlaceholder')" :disabled="loading && !topics.length && !topicSearch" />
          <span v-if="topics.length" class="topic-count"> {{ filteredTopics.length }} / {{ isRabbitMqCluster ? rabbitMqTotalCount : typeFilteredTopics.length }} </span>
          <label v-if="isKafkaCluster" class="checkbox-label">
            <input v-model="includeSystemTopics" type="checkbox" />
            {{ t("mqTopics.includeSystemTopics") }}
          </label>
          <label v-else-if="!isRocketMqCluster" class="checkbox-label">
            <input v-model="includeNonPersistent" type="checkbox" />
            {{ t("mqTopics.includeNonPersistent") }}
          </label>
          <label v-if="isKafkaCluster" class="checkbox-label">
            <input type="checkbox" :checked="kafkaAutoLoadTopics" @change="setKafkaAutoLoadTopics(($event.target as HTMLInputElement).checked)" />
            {{ t("mqTopics.autoLoadKafkaTopics") }}
          </label>
        </div>
        <div class="toolbar-actions">
          <button @click="loadTopics" :disabled="loading || !tenant || !namespace" class="btn-secondary">
            {{ loading ? t("mqTopics.refreshing") : isKafkaCluster && !kafkaTopicsRequested ? t("mqTopics.loadTopics") : t("mqTopics.refresh") }}
          </button>
          <button @click="openCreateDialog" :disabled="loading || readOnly || supportsCreateTopic === false || !tenant || !namespace || showNamespaceColumn" :title="showNamespaceColumn ? t('mqAdmin.selectNamespaceToCreate') : undefined" class="btn-primary">+ {{ t("mqTopics.createTopic") }}</button>
        </div>
      </div>

      <MqTypeFilterBar v-if="isRocketMqCluster && tenant && namespace" :label="t('mqTopics.typeFilter')">
        <label v-for="type in rocketMqTopicTypeOptions" :key="type" class="checkbox-label compact">
          <input v-model="messageTypeFilters[type]" type="checkbox" />
          {{ t(`mqTopics.rocketmqType.${type.toLowerCase()}`) }}
        </label>
      </MqTypeFilterBar>

      <div v-if="!tenant || !namespace" class="panel-placeholder">{{ t("mqTopics.selectTenantNamespace") }}</div>

      <div v-else-if="error" class="panel-error">{{ error }}</div>

      <div v-else-if="loading && !topics.length" class="panel-loading">{{ t("mqTopics.loading") }}</div>

      <div v-else-if="isKafkaCluster && !kafkaTopicsRequested" class="panel-placeholder">{{ t("mqTopics.kafkaTopicsNotLoaded") }}</div>

      <div v-else-if="!topics.length" class="panel-placeholder">{{ isRabbitMqCluster && topicSearch.trim() ? t("mqTopics.noMatches") : t("mqTopics.noTopics") }}</div>

      <div v-else-if="!filteredTopics.length" class="panel-placeholder">
        {{ isRocketMqCluster && userTopicCount === 0 ? t("mqTopics.noUserTopics") : isKafkaCluster && !includeSystemTopics && userTopicCount === 0 ? t("mqTopics.noUserTopics") : t("mqTopics.noMatches") }}
      </div>

      <div v-else class="topics-table">
        <!-- Shared horizontal scroller keeps header/body columns aligned when the grid min-width exceeds the panel. -->
        <div class="topics-table-hscroll" :style="{ '--topics-table-min-width': `${topicsTableMinWidthPx}px` }">
          <div class="topics-table-header" :style="{ gridTemplateColumns: topicsGridTemplate }">
            <div v-for="column in topicColumns" :key="column.key" class="topics-col topics-header-col" :data-column="column.key" :title="column.key === 'rates' ? rabbitMqRatesTitle() : undefined">
              <button v-if="column.key === 'messages'" type="button" class="topics-sort-button" data-testid="rabbitmq-message-sort" @click="toggleRabbitMqMessageSort">
                {{ t(column.label) }}
                <span v-if="rabbitMqMessageSort" aria-hidden="true">{{ rabbitMqMessageSort === "desc" ? "↓" : "↑" }}</span>
              </button>
              <span v-else-if="column.key === 'estimatedMessages'">{{ t(column.label) }} (&#8776;)</span>
              <span v-else>{{ t(column.label) }}</span>
              <div class="topics-column-resize-handle" :class="{ resizing: resizingColumn === column.key }" data-column-resize-handle :title="t('nacos.resizeColumn')" @mousedown.stop="onResizeStart(column, $event)" @click.stop @dblclick.stop />
            </div>
          </div>
          <RecycleScroller class="topics-scroller" :items="virtualTopicRows" :item-size="TOPIC_ROW_HEIGHT" :buffer="isKafkaCluster ? 0 : 200" :emit-update="isKafkaCluster" key-field="id" @update="updateKafkaVisibleRange">
            <template #default="{ item: row }">
              <div class="topics-row" :class="{ selected: topicRowSelected(row.topic) }" :style="{ gridTemplateColumns: topicsGridTemplate, height: `${TOPIC_ROW_HEIGHT}px` }" @click="selectTopic(row.topic)">
                <div class="topics-col topic-name">
                  <div class="topic-name-cell">
                    <span class="topic-name-text" :title="row.topic.shortName">{{ row.topic.shortName }}</span>
                    <span v-if="!row.topic.persistent" class="badge badge-warning">{{ t("mqTopics.nonPersistent") }}</span>
                  </div>
                </div>
                <div v-if="showNamespaceColumn" class="topics-col">{{ row.topic.namespace || "-" }}</div>
                <div v-if="isRabbitMqCluster" class="topics-col">
                  <span class="badge" :class="rabbitMqQueueTypeBadgeClass(row.topic)" :title="t('mqTopics.rabbitmqQueueTypeHint')">
                    {{ rabbitMqQueueTypeLabel(row.topic) }}
                  </span>
                  <span v-if="row.topic.state" class="queue-state" :title="t('mqTopics.rabbitmqState')">{{ row.topic.state }}</span>
                </div>
                <div v-else class="topics-col">
                  <span class="badge" :class="topicTypeBadgeClass(row.topic)">
                    {{ topicTypeLabel(row.topic) }}
                  </span>
                </div>
                <div v-if="isRabbitMqCluster" class="topics-col" data-testid="rabbitmq-features">
                  <span v-if="rabbitMqFeatureBadgesFor(row.topic).length" class="feature-badges">
                    <span v-for="badge in rabbitMqFeatureBadgesFor(row.topic)" :key="badge.key" class="feature-badge" :class="badge.kind === 'feature' ? 'feature-flag' : ''" :title="badge.title">
                      {{ badge.label }}
                    </span>
                  </span>
                  <span v-else class="text-muted">-</span>
                </div>
                <div v-if="isRabbitMqCluster" class="topics-col" data-testid="rabbitmq-message-count" :title="rabbitMqMessageCountTitle(row.topic)">
                  {{ rabbitMqReadyMessageCount(row.topic) }}
                </div>
                <div v-else-if="!isRocketMqCluster" class="topics-col">
                  <span v-if="row.topic.partitioned">{{ row.topic.partitions ? t("mqTopics.partitionCount", { count: row.topic.partitions }) : t("mqTopics.partitionsUnknown") }}</span>
                  <span v-else class="text-muted">-</span>
                </div>
                <div v-if="isKafkaCluster" class="topics-col kafka-count-cell" data-testid="kafka-message-count" :title="kafkaMessageCountTitle(row.topic)">
                  <span>{{ formatKafkaMessageCount(kafkaMessageCounts.get(row.topic.name) ?? undefined) }}</span>
                  <button
                    v-if="kafkaMessageCounts.get(row.topic.name) === null"
                    type="button"
                    class="kafka-count-retry"
                    :disabled="retryingKafkaTopic !== undefined"
                    :aria-busy="retryingKafkaTopic === row.topic.name"
                    :aria-label="`${t('common.retry')}: ${row.topic.shortName}`"
                    :title="t('common.retry')"
                    @click.stop="retryKafkaCount(row.topic.name)"
                  >
                    <RefreshCw :size="14" :class="{ 'motion-safe:animate-spin': retryingKafkaTopic === row.topic.name }" aria-hidden="true" />
                  </button>
                </div>
                <div v-if="isRabbitMqCluster" class="topics-col" data-testid="rabbitmq-consumers">
                  <button
                    v-if="supportsSubscriptions && (row.topic.consumerCount ?? 0) > 0 && resolveMqRowNamespace(row.topic, namespace) && !isAllVhostsNamespace(row.topic.namespace)"
                    type="button"
                    class="cursor-pointer text-primary underline underline-offset-2"
                    :aria-label="`${t('mqTopics.actionConsumers')} ${row.topic.namespace || namespace} / ${row.topic.shortName} (${row.topic.consumerCount})`"
                    @click.stop="emit('navigateTab', { tab: 'subscriptions', topic: row.topic })"
                  >
                    {{ row.topic.consumerCount }}
                  </button>
                  <template v-else>{{ row.topic.consumerCount ?? "-" }}</template>
                </div>
                <div v-if="isRabbitMqCluster" class="topics-col topics-rates" data-testid="rabbitmq-rates" :title="rabbitMqRatesTitle()">
                  <span>{{ formatMqRateCompact(row.topic.publishRate) }}</span>
                  <span class="rate-sep">/</span>
                  <span>{{ formatMqRateCompact(row.topic.deliverRate) }}</span>
                  <span class="rate-sep">/</span>
                  <span>{{ formatMqRateCompact(row.topic.ackRate) }}</span>
                </div>
                <div class="topics-col actions" @click.stop>
                  <template v-if="isRocketMqCluster">
                    <button type="button" class="btn-sm" :disabled="supportsTopicStats === false" @click="openRocketMqDialog('status', row.topic)">{{ t("mqTopics.actionStatus") }}</button>
                    <button type="button" class="btn-sm" :disabled="supportsBrokerAdmin === false" @click="openRocketMqDialog('route', row.topic)">{{ t("mqTopics.actionRoute") }}</button>
                    <button type="button" class="btn-sm" @click="openRocketMqDialog('consumers', row.topic)">{{ t("mqTopics.actionConsumers") }}</button>
                    <button v-if="isDlqTopic(row.topic)" type="button" class="btn-sm" :disabled="supportsMessageQuery === false" @click="navigateToMessageQuery(row.topic, true)">{{ t("mqRocketmq.viewDlqMessages") }}</button>
                    <template v-else>
                      <button type="button" class="btn-sm" :disabled="supportsMessageQuery === false" @click="navigateToMessageQuery(row.topic)">{{ t("mqRocketmq.actionMessageQuery") }}</button>
                      <button type="button" class="btn-sm" :disabled="readOnly" @click="navigateToMessages(row.topic)">{{ t("mqRocketmq.actionSendMessage") }}</button>
                    </template>
                    <button type="button" class="btn-sm" @click="openRocketMqDialog('config', row.topic)">{{ t("mqTopics.actionConfig") }}</button>
                    <button type="button" class="btn-sm" :disabled="readOnly || isTopicProtected(row.topic)" @click="openRocketMqDialog('reset', row.topic)">{{ t("mqTopics.actionReset") }}</button>
                    <button type="button" class="btn-sm" :disabled="readOnly || isTopicProtected(row.topic)" @click="openRocketMqDialog('skip', row.topic)">{{ t("mqTopics.actionSkip") }}</button>
                    <button type="button" class="btn-sm btn-danger" :disabled="readOnly || supportsDeleteTopic === false || isTopicProtected(row.topic)" @click="handleDelete(row.topic)">{{ t("mqTopics.delete") }}</button>
                  </template>
                  <template v-else>
                    <button v-if="row.topic.partitioned && supportsPartitionedTopics !== false && !isTopicProtected(row.topic)" type="button" @click="openPartitionsDialog(row.topic)" :disabled="readOnly || !row.topic.partitions" class="btn-sm">
                      {{ t("mqTopics.adjustPartitions") }}
                    </button>
                    <button
                      type="button"
                      @click="handleDelete(row.topic)"
                      :disabled="readOnly || supportsDeleteTopic === false || isTopicProtected(row.topic) || (showNamespaceColumn && !row.topic.namespace)"
                      :title="showNamespaceColumn && !row.topic.namespace ? t('mqAdmin.selectNamespaceToWrite') : undefined"
                      class="btn-sm btn-danger"
                    >
                      {{ t("mqTopics.delete") }}
                    </button>
                  </template>
                </div>
              </div>
            </template>
          </RecycleScroller>
        </div>
      </div>

      <MqListPagination
        v-if="isRabbitMqCluster && (rabbitMqTotalCount > rabbitMqPageSize || rabbitMqPage > 1)"
        :page="rabbitMqPage"
        :page-size="rabbitMqPageSize"
        :total-count="rabbitMqTotalCount"
        :has-more="rabbitMqHasMore"
        :loading="loading"
        @page-change="changeRabbitMqPage"
        @page-size-change="changeRabbitMqPageSize"
      />

      <!-- Create Dialog -->
      <div v-if="showCreateDialog" class="dialog-overlay" @click="showCreateDialog = false">
        <div class="dialog" @click.stop>
          <div class="dialog-header">
            <h3>{{ t("mqTopics.createTopic") }}</h3>
            <button @click="showCreateDialog = false" class="btn-close">×</button>
          </div>
          <div class="dialog-body">
            <div v-if="!isRocketMqCluster && !isFlatMqCluster" class="form-group">
              <label>{{ t("mqTopics.tenantNamespace") }}</label>
              <input type="text" :value="`${tenant} / ${namespace}`" disabled />
            </div>
            <div v-if="isRocketMqCluster" class="form-group">
              <label>{{ t("mqTopics.clusterName") }}</label>
              <input type="text" :value="rocketMqClusterName" disabled />
            </div>
            <div v-if="isRocketMqCluster" class="form-group">
              <label>{{ t("mqTopics.brokerName") }}*</label>
              <select v-model="formData.brokerName" :disabled="readOnly">
                <option value="">{{ t("mqTopics.allBrokers") }}</option>
                <option v-for="broker in rocketMqMasterBrokers.length ? rocketMqMasterBrokers : rocketMqBrokerOptions" :key="broker.brokerName || broker.id" :value="broker.brokerName || ''">
                  {{ broker.brokerName || `${broker.host}:${broker.port}` }}
                </option>
              </select>
            </div>
            <div class="form-group">
              <label>{{ t("mqTopics.topicName") }}*</label>
              <input v-model="formData.topicName" type="text" :placeholder="t('mqTopics.topicNamePlaceholder')" :disabled="readOnly" />
            </div>
            <div v-if="isRocketMqCluster" class="form-group">
              <label>{{ t("mqTopics.messageType") }}*</label>
              <select v-model="formData.messageType" :disabled="readOnly">
                <option v-for="type in rocketMqCreatableTopicTypes" :key="type" :value="type">
                  {{ t(`mqTopics.rocketmqType.${type.toLowerCase()}`) }}
                </option>
              </select>
              <div class="form-hint">{{ t("mqTopics.messageTypeHint") }}</div>
            </div>
            <div v-if="isRocketMqCluster" class="form-row-inline">
              <div class="form-group">
                <label>{{ t("mqTopics.readQueues") }}*</label>
                <input v-model.number="formData.readQueueNums" type="number" min="1" max="256" :disabled="readOnly" />
              </div>
              <div class="form-group">
                <label>{{ t("mqTopics.writeQueues") }}*</label>
                <input v-model.number="formData.writeQueueNums" type="number" min="1" max="256" :disabled="readOnly" />
              </div>
              <div class="form-group">
                <label>{{ t("mqTopics.perm") }}*</label>
                <select v-model.number="formData.perm" :disabled="readOnly">
                  <option v-for="opt in ROCKETMQ_PERM_OPTIONS" :key="opt.value" :value="opt.value">{{ t(opt.labelKey) }}</option>
                </select>
              </div>
            </div>
            <div v-if="isKafkaCluster" class="form-group">
              <label>
                {{ t("mqMonitoring.replicationFactor") }}*
                <input ref="replicationFactorInput" v-model.number="formData.replicationFactor" type="number" min="1" max="32767" step="1" required :disabled="readOnly" />
              </label>
            </div>
            <div v-if="!isRocketMqCluster" class="form-group">
              <label class="checkbox-label">
                <input type="checkbox" v-model="formData.persistent" :disabled="readOnly" />
                {{ t("mqTopics.persistentRecommended") }}
              </label>
              <div class="form-hint">{{ t("mqTopics.persistentHint") }}</div>
            </div>
            <div v-if="!isRocketMqCluster && supportsPartitionedTopics !== false" class="form-group">
              <label class="checkbox-label">
                <input type="checkbox" v-model="formData.partitioned" :disabled="readOnly" />
                {{ t("mqTopics.enablePartitions") }}
              </label>
              <div v-if="formData.partitioned" class="form-subgroup">
                <label>{{ t("mqTopics.partitionQuantity") }}*</label>
                <input v-model.number="formData.partitions" type="number" min="1" max="256" :disabled="readOnly" />
                <div class="form-hint">{{ t("mqTopics.partitionHint") }}</div>
              </div>
            </div>
            <div v-if="isKafkaCluster" class="form-group">
              <label :for="kafkaConfigsId">{{ t("mqTopics.kafkaConfigs") }}</label>
              <textarea :id="kafkaConfigsId" v-model="kafkaConfigsInput" :aria-describedby="`${kafkaConfigsId}-hint`" rows="3" placeholder="retention.ms=3600000" :disabled="readOnly" />
              <div :id="`${kafkaConfigsId}-hint`" class="form-hint">{{ t("mqTopics.kafkaConfigsHint") }}</div>
            </div>
            <div v-if="dialogError" class="form-error">{{ dialogError }}</div>
          </div>
          <div class="dialog-footer">
            <button @click="showCreateDialog = false" class="btn-secondary">{{ t("mqTopics.cancel") }}</button>
            <button @click="handleCreate" :disabled="loading || readOnly || supportsCreateTopic === false" class="btn-primary">{{ t("mqTopics.create") }}</button>
          </div>
        </div>
      </div>

      <!-- Update Partitions Dialog -->
      <div v-if="showPartitionsDialog" class="dialog-overlay" @click="showPartitionsDialog = false">
        <div class="dialog" @click.stop>
          <div class="dialog-header">
            <h3>{{ t("mqTopics.updatePartitionsTitle", { name: editingTopic?.shortName }) }}</h3>
            <button @click="showPartitionsDialog = false" class="btn-close">×</button>
          </div>
          <div class="dialog-body">
            <div class="form-group">
              <label>{{ t("mqTopics.currentPartitions") }}</label>
              <input type="number" :value="editingTopic?.partitions" disabled />
            </div>
            <div class="form-group">
              <label>{{ t("mqTopics.newPartitions") }}*</label>
              <input v-model.number="newPartitions" type="number" :min="editingCurrentPartitions + 1" max="256" :disabled="readOnly" @change="normalizePartitionInput" @blur="normalizePartitionInput" />
              <div class="form-hint">{{ t("mqTopics.partitionMinHint", { min: editingCurrentPartitions + 1 }) }}</div>
            </div>
            <div v-if="dialogError" class="form-error">{{ dialogError }}</div>
          </div>
          <div class="dialog-footer">
            <button @click="showPartitionsDialog = false" class="btn-secondary">{{ t("mqTopics.cancel") }}</button>
            <button @click="handleUpdatePartitions" :disabled="loading || !canSubmitPartitionUpdate" class="btn-primary">{{ t("mqTopics.update") }}</button>
          </div>
        </div>
      </div>

      <!-- Delete Confirm Dialog -->
      <DangerConfirmDialog v-model:open="showDeleteDialog" :title="t('mqTopics.delete')" :message="t('mqTopics.confirmDelete', { name: deleteTarget?.shortName ?? '' })" :confirm-label="t('mqTopics.delete')" :loading="deleting" :close-on-confirm="false" @confirm="confirmDelete" />

      <RocketMqTopicDialogs
        v-if="isRocketMqCluster"
        :connection-id="connectionId"
        :tenant="tenant"
        :namespace="namespace"
        :topic="rocketMqDialogTopic"
        :dialog="activeRocketMqDialog"
        :read-only="readOnly"
        :broker-options="rocketMqBrokerOptions"
        @close="closeRocketMqDialog"
        @navigate="handleRocketMqNavigate"
        @refreshed="loadTopics"
      />

      <div v-if="showSendDialog && sendDialogTopic" class="dialog-overlay" @click="closeSendDialog">
        <div class="dialog send-dialog" @click.stop>
          <div class="dialog-header">
            <h3>{{ t("mqMessages.title") }}</h3>
            <button type="button" class="btn-close" @click="closeSendDialog">×</button>
          </div>
          <div class="dialog-body send-dialog-body">
            <SendMessagePanel embedded :connection-id="connectionId" :tenant="tenant" :namespace="namespace" :topic="sendDialogTopic" :read-only="readOnly" mq-system-kind="rocketmq" :is-flat-mq-cluster="true" :supports-peek-messages="false" />
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
@import "./shared/mqPanel.css";

.topics-panel {
  --topics-surface: var(--card, var(--color-background, #ffffff));
  --topics-header-bg: color-mix(in srgb, var(--secondary, #f5f5f5) 86%, var(--card, #ffffff));
  --topics-border: var(--border, var(--color-border, #e5e7eb));
  --topics-border-light: color-mix(in srgb, var(--topics-border) 68%, transparent);
  height: 100%;
  display: flex;
  flex-direction: column;
}

.rabbitmq-subtabs {
  display: flex;
  gap: 4px;
  padding: 8px 16px 0;
  border-bottom: 1px solid var(--color-border);
  background: var(--color-background-secondary);
}

.rabbitmq-subtabs button {
  padding: 8px 16px;
  border: none;
  background: transparent;
  cursor: pointer;
  color: var(--color-text-secondary);
  border-bottom: 2px solid transparent;
  font-size: 13px;
  font-weight: 500;
  transition: all 0.2s;
}

.rabbitmq-subtabs button:hover {
  color: var(--color-text);
  background: var(--color-hover);
}

.rabbitmq-subtabs button.active {
  color: var(--color-primary);
  border-bottom-color: var(--color-primary);
  background: var(--color-background);
}

.panel-toolbar {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--color-border);
}

.topic-type-filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 14px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--topics-border-light);
  background: color-mix(in srgb, var(--topics-header-bg) 72%, transparent);
}

.topic-type-filters-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--color-text-secondary, #6b7280);
  margin-right: 4px;
}

.checkbox-label.compact {
  font-size: 12px;
  gap: 6px;
}

.toolbar-left {
  display: flex;
  align-items: center;
  gap: 16px;
  min-width: 0;
}

.toolbar-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.toolbar-left h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  flex: 0 0 auto;
}

.topic-search {
  width: min(320px, 32vw);
  min-width: 180px;
  padding: 6px 10px;
  border: 1px solid var(--color-border);
  border-radius: var(--dbx-radius-fixed-6);
  background: var(--color-background);
  color: var(--color-text);
  font-size: 13px;
}

.topic-search:focus {
  outline: none;
  border-color: var(--color-primary);
  box-shadow: 0 0 0 2px var(--color-primary-alpha);
}

.topic-count {
  flex: 0 0 auto;
  color: var(--color-text-tertiary);
  font-size: 12px;
}

.checkbox-label {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  cursor: pointer;
}

.checkbox-label input[type="checkbox"] {
  cursor: pointer;
}

.panel-placeholder,
.panel-error,
.panel-loading {
  padding: 24px;
  text-align: center;
  color: var(--color-text-secondary);
}

.panel-error {
  color: var(--color-error);
}

.topics-table {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--topics-surface);
}

.topics-table-hscroll {
  flex: 1;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow-x: auto;
  overflow-y: hidden;
}

.topics-table-header,
.topics-row {
  display: grid;
  align-items: center;
  column-gap: 8px;
  padding: 0 12px;
  min-width: var(--topics-table-min-width, 100%);
}

.topics-table-header {
  flex: 0 0 auto;
  height: 38px;
  /* Match RecycleScroller classic-scrollbar gutter so header/body columns stay aligned. */
  overflow: hidden;
  scrollbar-gutter: stable;
  background: var(--topics-header-bg);
  border-bottom: 1px solid var(--topics-border);
  box-shadow:
    0 1px 0 var(--topics-border),
    0 2px 6px rgba(0, 0, 0, 0.04);
  z-index: 2;
}

.topics-table-header .topics-col {
  font-weight: 600;
  font-size: 13px;
  color: var(--color-text-secondary);
}

.topics-header-col {
  position: relative;
  height: 100%;
  display: flex;
  align-items: center;
}

.topics-header-col > span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.topics-column-resize-handle {
  position: absolute;
  top: 0;
  right: -4px;
  width: 8px;
  height: 100%;
  cursor: col-resize;
  z-index: 1;
}

.topics-column-resize-handle::after {
  content: "";
  position: absolute;
  top: 8px;
  bottom: 8px;
  left: 3px;
  width: 2px;
  background: var(--topics-border);
}

.topics-column-resize-handle:hover::after,
.topics-column-resize-handle.resizing::after {
  background: var(--color-primary);
}

.topics-sort-button {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.topics-scroller {
  flex: 1;
  min-height: 0;
  height: 100%;
  min-width: var(--topics-table-min-width, 100%);
  /* RecycleScroller owns overflow-y; reserve gutter for classic scrollbars (Windows). */
  scrollbar-gutter: stable;
}

.topics-row {
  width: 100%;
  cursor: pointer;
  border-bottom: 1px solid var(--topics-border-light);
  background: var(--topics-surface);
  box-sizing: border-box;
}

.topics-row:hover {
  background: var(--color-hover);
}

.topics-row.selected {
  background: var(--color-primary-alpha);
}

.topics-col {
  min-width: 0;
  font-size: 13px;
}

.kafka-count-cell {
  display: flex;
  align-items: center;
  gap: 4px;
}

.kafka-count-retry {
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  flex: none;
  border-radius: 4px;
  color: var(--color-text-muted);
  cursor: pointer;
}

.kafka-count-retry:hover:not(:disabled) {
  background: var(--color-primary-alpha);
  color: var(--color-primary);
}

.kafka-count-retry:disabled {
  cursor: default;
}

.topic-name-cell {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.topic-name-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
}

.topic-name {
  font-weight: 500;
}

.badge {
  display: inline-block;
  padding: 2px 8px;
  border-radius: var(--dbx-radius-fixed-4);
  font-size: 11px;
  font-weight: 500;
}

.badge-default {
  background: var(--color-background-secondary);
  color: var(--color-text-secondary);
}

.badge-info {
  background: var(--color-info-alpha);
  color: var(--color-info);
}

.badge-warning {
  background: var(--color-warning-alpha);
  color: var(--color-warning);
}

.text-muted {
  color: var(--color-text-tertiary);
  font-style: italic;
}

/* RabbitMQ queue feature badges (compact, tooltip-bearing). */
.queue-state {
  margin-left: 4px;
  font-size: 11px;
  color: var(--color-text-tertiary);
  white-space: nowrap;
}

.feature-badges {
  display: inline-flex;
  gap: 3px;
  flex-wrap: nowrap;
  overflow: hidden;
}

.feature-badge {
  display: inline-block;
  padding: 1px 5px;
  border-radius: var(--dbx-radius-fixed-4);
  font-size: 10px;
  font-weight: 600;
  line-height: 1.5;
  background: var(--color-background-secondary);
  border: 1px solid var(--color-border);
  color: var(--color-text-secondary);
  white-space: nowrap;
  cursor: help;
}

.feature-badge.feature-flag {
  background: var(--color-warning-alpha);
  border-color: transparent;
  color: var(--color-warning);
}

.topics-rates {
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  white-space: nowrap;
  cursor: help;
}

.topics-rates .rate-sep {
  margin: 0 3px;
  color: var(--color-text-tertiary);
}

.actions {
  display: flex;
  gap: 6px;
  flex-wrap: nowrap;
  align-items: center;
  justify-content: flex-start;
  overflow-x: auto;
  min-width: 0;
}

.form-row-inline {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

.form-group select {
  width: 100%;
  padding: 8px 12px;
  border: 1px solid var(--color-border);
  border-radius: var(--dbx-radius-fixed-4);
  font-size: 14px;
  box-sizing: border-box;
  background: var(--color-background);
  color: var(--color-text);
}

button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

/* Dialog styles */
.dialog-overlay {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1000;
}

.dialog {
  background: var(--color-background);
  border-radius: var(--dbx-radius-fixed-6);
  width: 90%;
  max-width: 500px;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
}

.dialog-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 16px 20px;
  border-bottom: 1px solid var(--color-border);
}

.dialog-header h3 {
  margin: 0;
  font-size: 18px;
}

.dialog-body {
  padding: 20px;
  max-height: 60vh;
  overflow-y: auto;
}

.form-group {
  margin-bottom: 16px;
}

.form-group label {
  display: block;
  margin-bottom: 6px;
  font-weight: 500;
  font-size: 13px;
}

.form-group input[type="text"],
.form-group input[type="number"],
.form-group textarea {
  width: 100%;
  padding: 8px 12px;
  border: 1px solid var(--color-border);
  border-radius: var(--dbx-radius-fixed-4);
  font-size: 14px;
  box-sizing: border-box;
}

.form-group textarea {
  resize: vertical;
}

.form-group input:disabled,
.form-group textarea:disabled {
  background: var(--color-background-secondary);
  color: var(--color-text-secondary);
}

.form-subgroup {
  margin-top: 12px;
  padding-left: 24px;
}

.form-hint {
  margin-top: 4px;
  font-size: 12px;
  color: var(--color-text-tertiary);
}

.form-error {
  margin-top: 12px;
  padding: 8px 12px;
  background: var(--color-error-bg);
  color: var(--color-error);
  border-radius: var(--dbx-radius-fixed-4);
  font-size: 13px;
}

.dialog-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 16px 20px;
  border-top: 1px solid var(--color-border);
}

.send-dialog {
  width: min(760px, calc(100vw - 32px));
  max-height: calc(100vh - 64px);
}

.send-dialog-body {
  padding: 0;
  max-height: calc(100vh - 140px);
  overflow: auto;
}
</style>
