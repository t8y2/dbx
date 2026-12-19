<script setup lang="ts">
import { computed, useId } from "vue";
import { useI18n } from "vue-i18n";
import { Input } from "@/components/ui/input";
import { getTableStructureTriggerDialect } from "@/lib/table/tableStructureCapabilities";
import type { DatabaseType } from "@/types/database";

const props = defineProps<{ databaseType?: DatabaseType; level?: string | null; view?: boolean; disabled?: boolean }>();
const timing = defineModel<string>("timing", { required: true });
const event = defineModel<string>("event", { required: true });
const { t } = useI18n();
const id = useId();

const events = ["INSERT", "UPDATE", "DELETE"];
const dialect = computed(() => getTableStructureTriggerDialect(props.databaseType));
const dameng = computed(() => dialect.value === "dameng");
const oracle = computed(() => dialect.value === "oracle" || dameng.value);
const sqlServer = computed(() => dialect.value === "sqlserver");
const mysql = computed(() => dialect.value === "mysql");
const timings = computed(() => {
  if (sqlServer.value) return props.view ? ["INSTEAD OF"] : ["AFTER", "INSTEAD OF"];
  if (oracle.value) return props.view ? ["INSTEAD OF"] : ["BEFORE", "AFTER"];
  return mysql.value ? ["BEFORE", "AFTER"] : [];
});
const normalizedTiming = computed(() => timing.value.trim().toUpperCase().replace(/\s+/g, " "));
const phase = computed(() =>
  timings.value.find((value) => {
    if (normalizedTiming.value === value) return true;
    if (!oracle.value) return false;
    if (value === "INSTEAD OF") return normalizedTiming.value === "INSTEAD OF EACH ROW";
    return [`${value} EACH ROW`, `${value} STATEMENT`].includes(normalizedTiming.value) || (dameng.value && normalizedTiming.value === `${value} ROW`);
  }),
);
const rowLevel = computed(() => {
  if (phase.value === "INSTEAD OF") return oracle.value;
  return !normalizedTiming.value.endsWith(" STATEMENT") && !(dameng.value && normalizedTiming.value === phase.value);
});
const selectedEvents = computed(() => {
  const values = event.value
    .trim()
    .toUpperCase()
    .split(sqlServer.value ? /\s*(?:,|\n|\bOR\b)\s*/ : /\s+OR\s+/);
  return values.every((value) => events.includes(value)) && (!mysql.value || values.length === 1) ? [...new Set(values)] : null;
});

function changeTiming(value: string, row: boolean) {
  if (phase.value === value && rowLevel.value === row) return;
  timing.value = oracle.value && value !== "INSTEAD OF" ? `${value} ${row ? "EACH ROW" : "STATEMENT"}` : value;
}

function toggleEvent(value: string) {
  const current = selectedEvents.value ?? [];
  if (current.length === 1 && current[0] === value) return;
  const selected = new Set(current);
  if (selected.has(value)) selected.delete(value);
  else selected.add(value);
  event.value = events.filter((value) => selected.has(value)).join(sqlServer.value ? ", " : " OR ");
}
</script>

<template>
  <div class="flex flex-wrap items-start gap-x-5 gap-y-2" data-trigger-parameters>
    <fieldset class="min-w-0 space-y-1" :disabled="disabled">
      <legend class="text-muted-foreground">{{ t("objects.triggerTiming") }}</legend>
      <div v-if="phase" class="flex flex-wrap gap-x-2 gap-y-1">
        <label v-for="value in timings" :key="value" class="inline-flex items-center gap-1 font-mono"> <input type="radio" :name="`${id}-timing`" :checked="phase === value" @change="changeTiming(value, rowLevel)" />{{ value }} </label>
      </div>
      <Input v-else v-model="timing" class="h-[var(--structure-control-height)] w-64 max-w-full font-mono !text-[length:var(--structure-font-size)]" :title="timing" :aria-label="t('objects.triggerTiming')" />
    </fieldset>
    <fieldset v-if="phase && (oracle || mysql || sqlServer)" class="min-w-0 space-y-1" :disabled="disabled">
      <legend class="sr-only">FOR EACH</legend>
      <div v-if="oracle" class="mt-[1.2em] flex flex-wrap gap-x-2 gap-y-1">
        <label class="inline-flex items-center gap-1 font-mono"><input type="radio" :name="`${id}-scope`" :checked="rowLevel" @change="changeTiming(phase, true)" />FOR EACH ROW</label>
        <label v-if="phase !== 'INSTEAD OF'" class="inline-flex items-center gap-1 font-mono"><input type="radio" :name="`${id}-scope`" :checked="!rowLevel" @change="changeTiming(phase, false)" />FOR EACH STATEMENT</label>
      </div>
      <span v-else class="mt-[1.2em] block font-mono text-muted-foreground">{{ mysql ? "FOR EACH ROW" : "FOR EACH STATEMENT" }}</span>
    </fieldset>
    <span v-else-if="level" class="mt-[1.2em] block font-mono text-muted-foreground">{{ level }}</span>
    <fieldset class="min-w-0 space-y-1" :disabled="disabled">
      <legend class="text-muted-foreground">{{ t("objects.triggerEvent") }}</legend>
      <div v-if="selectedEvents && (oracle || mysql || sqlServer)" class="flex flex-wrap gap-x-2 gap-y-1">
        <label v-for="value in events" :key="value" class="inline-flex items-center gap-1 font-mono">
          <input v-if="mysql" type="radio" :name="`${id}-event`" :checked="selectedEvents.includes(value)" @change="event = value" />
          <input v-else type="checkbox" :checked="selectedEvents.includes(value)" :disabled="selectedEvents.length === 1 && selectedEvents[0] === value" @change="toggleEvent(value)" />{{ value }}
        </label>
      </div>
      <Input v-else v-model="event" class="h-[var(--structure-control-height)] w-72 max-w-full font-mono !text-[length:var(--structure-font-size)]" :title="event" :aria-label="t('objects.triggerEvent')" />
    </fieldset>
  </div>
</template>
