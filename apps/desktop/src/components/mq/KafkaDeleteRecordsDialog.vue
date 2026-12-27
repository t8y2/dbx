<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import DangerConfirmDialog from "@/components/editor/DangerConfirmDialog.vue";
import { useToast } from "@/composables/useToast";
import { mqDeleteKafkaRecords, mqGetTopicStats } from "@/lib/backend/api";
import { formatError } from "@/lib/backend/errorUtils";
import { exactKafkaOffset, kafkaDeletePreview } from "@/lib/mq/kafkaTopicStats";
import type { KafkaDeleteRecords, TopicRef } from "@/types/mq";
import KafkaTableBody from "./shared/KafkaTableBody.vue";

const props = defineProps<{
  connectionId: string;
  topic: TopicRef;
  confirmWrite: (operation: string) => Promise<boolean>;
}>();
const emit = defineEmits<{ refresh: [] }>();
const { t } = useI18n();
const { toast } = useToast();

const open = ref(false);
const deleting = ref(false);
const error = ref("");
const preview = shallowRef<KafkaDeleteRecords>();
const partition = ref<number | "all">("all");
const before = ref("");
const viewport = ref<HTMLElement>();
let generation = 0;
const warning = computed(() => t("mqMessages.deleteRecordsWarning", { topic: props.topic.topic }));
const selected = computed(() => preview.value?.ranges.find((row) => row.partition === partition.value));
const request = computed(() => {
  const snapshot = preview.value;
  if (!snapshot?.ranges.length) return undefined;
  if (partition.value === "all") return snapshot;
  const row = selected.value;
  const beforeOffset = exactKafkaOffset(before.value);
  if (!row || !beforeOffset || BigInt(beforeOffset) <= BigInt(row.beginOffset) || BigInt(beforeOffset) > BigInt(row.beforeOffset)) return undefined;
  return { ...snapshot, ranges: [{ ...row, beforeOffset }] };
});

watch(selected, (row) => {
  before.value = row?.beforeOffset ?? "";
});
onBeforeUnmount(() => generation++);

async function showPreview() {
  if (open.value || deleting.value) return;
  const version = ++generation;
  partition.value = "all";
  preview.value = undefined;
  error.value = "";
  open.value = true;
  try {
    const stats = await mqGetTopicStats(props.connectionId, props.topic);
    if (generation !== version || !open.value) return;
    preview.value = kafkaDeletePreview(props.topic.topic, stats.raw);
    if (!preview.value) error.value = t("mqMessages.deleteRecordsUnavailable");
  } catch (cause) {
    if (generation === version) error.value = formatError(cause);
  }
}

async function confirm() {
  const reviewed = request.value;
  if (!open.value || deleting.value || error.value || !reviewed) return;
  const version = generation;
  deleting.value = true;
  let submitted = false;
  try {
    const approved = await props.confirmWrite(warning.value);
    // Let pending read-only, topic or reconnect updates unmount this preview.
    await nextTick();
    if (!approved || version !== generation || !open.value || reviewed !== request.value) return;
    submitted = true;
    await mqDeleteKafkaRecords(props.connectionId, reviewed);
    toast(t("mqMessages.deleteRecordsSuccess", { topic: reviewed.topic }));
    open.value = false;
  } catch (cause) {
    if (submitted) {
      // Kafka may apply only some partitions. Never resubmit the old snapshot.
      preview.value = undefined;
      error.value = t("mqMessages.deleteRecordsFailed") + " " + formatError(cause);
    } else {
      error.value = formatError(cause);
    }
  } finally {
    deleting.value = false;
    if (submitted && version === generation) emit("refresh");
  }
}
</script>

<template>
  <button type="button" class="mq-btn-danger" data-testid="kafka-delete-records" @click="showPreview">{{ t("mqMessages.deleteRecords") }}</button>
  <DangerConfirmDialog v-model:open="open" :title="t('mqMessages.deleteRecords')" :message="warning" :confirm-label="t('common.delete')" :confirm-disabled="!request || !!error" :loading="deleting" :close-on-confirm="false" initial-focus="cancel" @confirm="confirm">
    <template #options>
      <p v-if="error" role="alert" class="max-h-[30vh] overflow-auto text-sm text-destructive wrap-anywhere">{{ error }}</p>
      <p v-else-if="!preview" role="status">{{ t("common.loading") }}</p>
      <p v-else-if="!preview.ranges.length" role="status">{{ t("mqMessages.noMessages") }}</p>
      <div v-else class="space-y-3 text-sm">
        <div class="flex flex-wrap gap-3">
          <label class="grid gap-1">
            {{ t("mqMessages.partition") }}
            <select v-model="partition" :disabled="deleting" class="h-8 rounded-md border bg-background px-2">
              <option value="all">{{ t("mqMessages.allPartitions") }}</option>
              <option v-for="row in preview.ranges" :key="row.partition" :value="row.partition">{{ row.partition }}</option>
            </select>
          </label>
          <label v-if="selected" class="grid flex-1 gap-1">
            {{ t("mqMessages.deleteBefore") }}
            <input v-model="before" type="text" inputmode="numeric" :disabled="deleting" :aria-invalid="!request" class="h-8 rounded-md border bg-background px-2 font-mono" />
          </label>
        </div>
        <p v-if="selected && !request" role="alert" class="text-destructive">{{ selected.beginOffset }} &lt; offset ≤ {{ selected.beforeOffset }}</p>
        <div v-if="request" ref="viewport" class="max-h-[30vh] overflow-auto rounded-md border">
          <table class="w-full text-left text-xs">
            <thead class="sticky top-0 bg-muted">
              <tr>
                <th>{{ t("mqMessages.partition") }}</th>
                <th>{{ t("mqMonitoring.tableBeginOffset") }}</th>
                <th>{{ t("mqMessages.deleteBefore") }}</th>
              </tr>
            </thead>
            <KafkaTableBody :rows="request.ranges" :viewport="viewport" key-field="partition" :columns="3" :row-height="32" #default="{ row }">
              <tr class="border-t font-mono">
                <td>{{ row.partition }}</td>
                <td>{{ row.beginOffset }}</td>
                <td>{{ row.beforeOffset }}</td>
              </tr>
            </KafkaTableBody>
          </table>
        </div>
      </div>
    </template>
  </DangerConfirmDialog>
</template>

<style scoped>
@import "./shared/mqPanel.css";

th,
td {
  padding: 6px 10px;
}
</style>
