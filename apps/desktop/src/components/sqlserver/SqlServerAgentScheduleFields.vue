<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { Input } from "@/components/ui/input";
import { encodeSqlServerAgentSchedule, validateSqlServerAgentSchedule, type SqlServerAgentScheduleDraft } from "@/lib/sqlserver/sqlServerAgentJobCreate";
import SqlServerFormRow from "./SqlServerFormRow.vue";
import SqlServerSelect from "./SqlServerSelect.vue";
import { describeSqlServerAgentSchedule, sqlServerAgentWeekdayName } from "@/lib/sqlserver/sqlServerAgentJobs";

const schedule = defineModel<SqlServerAgentScheduleDraft>({ required: true });
defineProps<{ disabled?: boolean }>();
const { t, locale } = useI18n();

const label = (key: string) => t(`sqlServerAgent.create.${key}`);
const intervalUnits = { daily: "days", weekly: "weeks", monthly: "months" } as const;
const weeks = { 1: "first", 2: "second", 4: "third", 8: "fourth", 16: "last" };
const dayGroups = { 8: "day", 9: "weekday", 10: "weekendDay" };
/** Monday first, like SSMS. */
const weekdays = [1, 2, 3, 4, 5, 6, 0];
const typeOptions = computed(() => (["recurring", "once", "agentStart", "cpuIdle"] as const).map((value) => ({ value, label: label(`scheduleTypes.${value}`) })));
const frequencyOptions = computed(() => (["daily", "weekly", "monthly"] as const).map((value) => ({ value, label: label(`frequencies.${value}`) })));
const subdayOptions = computed(() => (["hours", "minutes", "seconds"] as const).map((value) => ({ value, label: label(`units.${value}`) })));
const weekOptions = computed(() => Object.entries(weeks).map(([value, name]) => ({ value: Number(value), label: t(`sqlServerAgent.schedule.weeks.${name}`) })));
const dayOptions = computed(() => [...weekdays.map((day) => ({ value: day + 1, label: sqlServerAgentWeekdayName(day, locale.value) })), ...Object.entries(dayGroups).map(([value, name]) => ({ value: Number(value), label: t(`sqlServerAgent.schedule.dayGroups.${name}`) }))]);

// A missing name does not change what the schedule does.
const summary = computed(() => (validateSqlServerAgentSchedule(schedule.value).some((code) => code !== "nameRequired") ? "—" : describeSqlServerAgentSchedule(encodeSqlServerAgentSchedule(schedule.value), t, locale.value)));

function setRepeats(repeats: boolean) {
  schedule.value.subday = repeats ? "hours" : "once";
}
</script>

<template>
  <fieldset class="min-w-0 space-y-3" :disabled="disabled">
    <SqlServerFormRow :label="label('name')" :for="`schedule-name-${schedule.key}`">
      <div class="flex items-center gap-4">
        <Input :id="`schedule-name-${schedule.key}`" v-model="schedule.name" class="min-w-0 flex-1" maxlength="128" data-field="schedule-name" />
        <label class="flex shrink-0 items-center gap-2"><input v-model="schedule.enabled" type="checkbox" class="h-3.5 w-3.5 shrink-0 accent-primary" />{{ t("sqlServerAgent.enabled") }}</label>
      </div>
    </SqlServerFormRow>

    <SqlServerFormRow :label="label('scheduleType')" :for="`schedule-type-${schedule.key}`">
      <SqlServerSelect :disabled="disabled" :id="`schedule-type-${schedule.key}`" v-model="schedule.type" :options="typeOptions" data-field="schedule-type" />
    </SqlServerFormRow>

    <SqlServerFormRow v-if="schedule.type === 'once'" :label="label('dateTime')">
      <div class="flex flex-wrap gap-2">
        <Input v-model="schedule.startDate" type="date" class="w-40" :aria-label="t('sqlServerAgent.fields.startDate')" data-field="start-date" />
        <Input v-model="schedule.startTime" type="time" step="1" class="w-40" :aria-label="label('startTime')" data-field="start-time" />
      </div>
    </SqlServerFormRow>

    <template v-else-if="schedule.type === 'recurring'">
      <SqlServerFormRow :label="label('frequency')" :for="`schedule-frequency-${schedule.key}`">
        <SqlServerSelect :disabled="disabled" :id="`schedule-frequency-${schedule.key}`" v-model="schedule.frequency" :options="frequencyOptions" data-field="frequency" />
      </SqlServerFormRow>

      <SqlServerFormRow :label="label('interval')" :for="`schedule-interval-${schedule.key}`">
        <div class="flex items-center gap-2">
          <Input :id="`schedule-interval-${schedule.key}`" v-model="schedule.interval" type="number" min="1" class="w-20" data-field="interval" />
          <span>{{ label(`units.${intervalUnits[schedule.frequency]}`) }}</span>
        </div>
      </SqlServerFormRow>

      <SqlServerFormRow v-if="schedule.frequency === 'weekly'" :label="label('weekdays')" top>
        <div class="grid grid-cols-4 gap-x-3 gap-y-2 py-1.5">
          <label v-for="day in weekdays" :key="day" class="flex min-w-0 items-center gap-2"><input v-model="schedule.weekdays" type="checkbox" :value="day" class="h-3.5 w-3.5 shrink-0 accent-primary" data-field="weekday" />{{ sqlServerAgentWeekdayName(day, locale) }}</label>
        </div>
      </SqlServerFormRow>

      <SqlServerFormRow v-if="schedule.frequency === 'monthly'" :label="label('monthlyOn')" top>
        <div class="space-y-2">
          <div class="flex items-center gap-2">
            <label class="flex shrink-0 items-center gap-2"><input v-model="schedule.monthlyMode" type="radio" value="day" class="h-3.5 w-3.5 shrink-0 accent-primary" />{{ label("dayOfMonth") }}</label>
            <Input v-model="schedule.monthDay" type="number" min="1" max="31" class="w-20" :disabled="schedule.monthlyMode !== 'day'" :aria-label="label('dayOfMonth')" />
          </div>
          <div class="flex items-center gap-2">
            <label class="flex shrink-0 items-center gap-2"><input v-model="schedule.monthlyMode" type="radio" value="relative" class="h-3.5 w-3.5 shrink-0 accent-primary" data-field="relative" />{{ label("relativeDay") }}</label>
            <SqlServerSelect v-model="schedule.relativeWeek" :options="weekOptions" :disabled="disabled || schedule.monthlyMode !== 'relative'" :aria-label="label('relativeDay')" />
            <SqlServerSelect v-model="schedule.relativeDay" :options="dayOptions" :disabled="disabled || schedule.monthlyMode !== 'relative'" :aria-label="label('weekdays')" />
          </div>
        </div>
      </SqlServerFormRow>

      <SqlServerFormRow :label="label('dailyFrequency')" top>
        <div class="space-y-2">
          <div class="flex min-h-8 flex-wrap items-center gap-2">
            <label class="flex shrink-0 items-center gap-2"><input type="radio" class="h-3.5 w-3.5 shrink-0 accent-primary" :checked="schedule.subday === 'once'" @change="setRepeats(false)" />{{ label("onceAt") }}</label>
            <Input v-if="schedule.subday === 'once'" v-model="schedule.startTime" type="time" step="1" class="w-40" :aria-label="label('startTime')" data-field="start-time" />
          </div>
          <div class="flex min-h-8 items-center gap-2">
            <label class="flex shrink-0 items-center gap-2"><input type="radio" class="h-3.5 w-3.5 shrink-0 accent-primary" :checked="schedule.subday !== 'once'" data-field="repeats" @change="setRepeats(true)" />{{ label("interval") }}</label>
            <template v-if="schedule.subday !== 'once'">
              <Input v-model="schedule.subdayInterval" type="number" :min="schedule.subday === 'seconds' ? 10 : 1" class="w-20 shrink-0" :aria-label="label('interval')" data-field="subday-interval" />
              <div class="w-32"><SqlServerSelect :disabled="disabled" v-model="schedule.subday" :options="subdayOptions" :aria-label="label('dailyFrequency')" data-field="subday" /></div>
            </template>
          </div>
        </div>
      </SqlServerFormRow>
      <template v-if="schedule.subday !== 'once'">
        <SqlServerFormRow :label="label('startTime')" :for="`schedule-start-time-${schedule.key}`">
          <Input :id="`schedule-start-time-${schedule.key}`" v-model="schedule.startTime" type="time" step="1" class="w-40" data-field="start-time" />
        </SqlServerFormRow>
        <SqlServerFormRow :label="label('endTime')" :for="`schedule-end-time-${schedule.key}`">
          <Input :id="`schedule-end-time-${schedule.key}`" v-model="schedule.endTime" type="time" step="1" class="w-40" data-field="end-time" />
        </SqlServerFormRow>
      </template>

      <SqlServerFormRow :label="t('sqlServerAgent.fields.startDate')" :for="`schedule-start-${schedule.key}`">
        <Input :id="`schedule-start-${schedule.key}`" v-model="schedule.startDate" type="date" class="w-40" data-field="start-date" />
      </SqlServerFormRow>
      <SqlServerFormRow :label="t('sqlServerAgent.fields.endDate')" :for="`schedule-end-${schedule.key}`">
        <div class="flex items-center gap-4">
          <Input :id="`schedule-end-${schedule.key}`" v-model="schedule.endDate" type="date" class="w-40" :disabled="!schedule.hasEndDate" data-field="end-date" />
          <label class="flex items-center gap-2"><input type="checkbox" class="h-3.5 w-3.5 shrink-0 accent-primary" :checked="!schedule.hasEndDate" data-field="no-end-date" @change="schedule.hasEndDate = !schedule.hasEndDate" />{{ t("sqlServerAgent.noEndDate") }}</label>
        </div>
      </SqlServerFormRow>
    </template>

    <SqlServerFormRow :label="label('summary')" top>
      <p class="min-h-8 select-text rounded-md bg-muted/40 px-2.5 py-1.5" data-schedule-summary>{{ summary }}</p>
    </SqlServerFormRow>
  </fieldset>
</template>
