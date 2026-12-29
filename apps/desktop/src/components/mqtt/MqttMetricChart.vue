<script setup lang="ts">
import { computed, watch } from "vue";
import { useI18n } from "vue-i18n";
import MetricLineChart from "@/components/chart/MetricLineChart.vue";
import { appendJsonPointer } from "@/lib/common/jsonTree";
import type { MqttMessage } from "@/types/mqtt";

const props = defineProps<{ messages: MqttMessage[] }>();
const topic = defineModel<string>("topic", { required: true });
const paths = defineModel<string[]>("paths", { required: true });
const { t } = useI18n();

// A wildcard subscription may receive identical field names from many devices.
// Pin the first concrete topic until the user chooses another one.
const received = computed(() => props.messages.filter((message) => message.direction !== "sent"));
const topics = computed(() => [...new Set(received.value.map((message) => message.topic))].sort());
watch(
  topics,
  (available) => {
    if (!topic.value && available.length) topic.value = available[0]!;
  },
  { immediate: true },
);

// Keep the work on each refresh bounded even for deep arrays and large packets.
const MAX_FIELDS = 128;
function numericFields(text: string | null | undefined): Map<string, number> {
  const fields = new Map<string, number>();
  if (!text || text.length > 64 * 1024) return fields;
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return fields;
  }

  function visit(value: unknown, path: string, depth: number) {
    if (typeof value === "number" && Number.isFinite(value)) {
      fields.set(path || "$", value);
    } else if (value && typeof value === "object" && depth < 8) {
      for (const [key, child] of Object.entries(value)) {
        if (fields.size >= MAX_FIELDS) break;
        visit(child, appendJsonPointer(path, key), depth + 1);
      }
    }
  }
  visit(payload, "", 0);
  return fields;
}

const samples = computed(() =>
  received.value
    .filter((message) => message.topic === topic.value)
    .map((message) => ({
      time: message.receivedAtMs,
      fields: numericFields(message.payloadText),
    })),
);

const availablePaths = computed(() => {
  const available = new Set<string>(paths.value);
  for (const sample of samples.value) {
    for (const path of sample.fields.keys()) {
      if (available.size >= MAX_FIELDS) break;
      available.add(path);
    }
  }
  return [...available].sort();
});

// The console receives newest first. Keep gaps for missing and nonnumeric values.
const timeline = computed(() => [...samples.value].reverse());
const labels = computed(() =>
  timeline.value.map(({ time }) => {
    const date = new Date(time);
    return date.toTimeString().slice(0, 8) + "." + String(date.getMilliseconds()).padStart(3, "0");
  }),
);
const series = computed(() =>
  paths.value.map((name) => ({
    name,
    data: timeline.value.map((sample) => sample.fields.get(name) ?? null),
  })),
);
const hasSamples = computed(() => samples.value.some((sample) => sample.fields.size > 0));
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-3 text-xs">
    <div class="flex flex-wrap items-center gap-2">
      <label class="flex min-w-0 items-center gap-2">
        <span class="shrink-0 text-muted-foreground">{{ t("connection.mqttTopic") }}</span>
        <select v-model="topic" class="h-7 min-w-0 rounded-md border bg-background px-2" :disabled="!topics.length" @change="paths = []">
          <option v-if="topic && !topics.includes(topic)" :value="topic">{{ topic }}</option>
          <option v-for="name in topics" :key="name" :value="name">{{ name }}</option>
        </select>
      </label>
      <span class="text-muted-foreground">{{ t("connection.mqttMetricHint") }}</span>
    </div>
    <div v-if="availablePaths.length" class="flex max-h-24 shrink-0 flex-wrap gap-2 overflow-auto">
      <label v-for="path in availablePaths" :key="path" class="flex min-w-0 cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 font-mono hover:bg-muted" :title="path">
        <input v-model="paths" type="checkbox" :value="path" class="accent-primary" />
        <span class="truncate">{{ path }}</span>
        <span class="text-muted-foreground">{{ samples[0]?.fields.get(path) ?? "—" }}</span>
      </label>
    </div>
    <p v-if="!hasSamples" class="p-4 text-center text-muted-foreground">{{ t("connection.mqttNoMetrics") }}</p>
    <MetricLineChart v-else-if="series.length" :title="topic" :labels="labels" :series="series" :height="190" :value-formatter="(value) => String(value ?? '—')" show-symbol />
  </div>
</template>
