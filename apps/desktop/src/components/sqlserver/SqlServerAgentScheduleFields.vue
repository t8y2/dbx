<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { Input } from "@/components/ui/input";
import { encodeSqlServerAgentSchedule, validateSqlServerAgentSchedule, type SqlServerAgentScheduleDraft } from "@/lib/sqlserver/sqlServerAgentJobCreate";
import { describeSqlServerAgentSchedule, sqlServerAgentWeekdayName } from "@/lib/sqlserver/sqlServerAgentJobs";

const schedule = defineModel<SqlServerAgentScheduleDraft>({ required: true });
const { t, locale } = useI18n();

const label = (key: string) => t(`sqlServerAgent.create.${key}`);
const types = ["recurring", "once", "agentStart", "cpuIdle"] as const;
const frequencies = ["daily", "weekly", "monthly"] as const;
const intervalUnits = { daily: "days", weekly: "weeks", monthly: "months" } as const;
const subdayUnits = ["hours", "minutes", "seconds"] as const;
const weeks = { 1: "first", 2: "second", 4: "third", 8: "fourth", 16: "last" };
const dayGroups = { 8: "day", 9: "weekday", 10: "weekendDay" };
/** Monday first, like SSMS. */
const weekdays = [1, 2, 3, 4, 5, 6, 0];
const selectClass = "h-8 min-w-0 rounded-md border bg-background px-2 text-sm";

// A missing name does not change what the schedule does.
const summary = computed(() => (validateSqlServerAgentSchedule(schedule.value).some((code) => code !== "nameRequired") ? "—" : describeSqlServerAgentSchedule(encodeSqlServerAgentSchedule(schedule.value), t, locale.value)));

function setRepeats(repeats: boolean) {
  schedule.value.subday = repeats ? "hours" : "once";
}
</script>

<template>
  <div class="grid grid-cols-[7rem_minmax(0,1fr)] items-center gap-x-3 gap-y-2 text-sm">
    <label :for="`schedule-name-${schedule.key}`">{{ label("name") }}</label>
    <div class="flex items-center gap-3">
      <Input :id="`schedule-name-${schedule.key}`" v-model="schedule.name" maxlength="128" data-field="schedule-name" />
      <label class="flex shrink-0 items-center gap-1.5"><input v-model="schedule.enabled" type="checkbox" class="accent-primary" />{{ t("sqlServerAgent.enabled") }}</label>
    </div>

    <label :for="`schedule-type-${schedule.key}`">{{ label("scheduleType") }}</label>
    <select :id="`schedule-type-${schedule.key}`" v-model="schedule.type" :class="selectClass" data-field="schedule-type">
      <option v-for="type in types" :key="type" :value="type">{{ label(`scheduleTypes.${type}`) }}</option>
    </select>

    <template v-if="schedule.type === 'once'">
      <span>{{ label("dateTime") }}</span>
      <div class="flex gap-2">
        <Input v-model="schedule.startDate" type="date" :aria-label="t('sqlServerAgent.fields.startDate')" data-field="start-date" />
        <Input v-model="schedule.startTime" type="time" step="1" :aria-label="label('startTime')" data-field="start-time" />
      </div>
    </template>

    <template v-else-if="schedule.type === 'recurring'">
      <label :for="`schedule-frequency-${schedule.key}`">{{ label("frequency") }}</label>
      <select :id="`schedule-frequency-${schedule.key}`" v-model="schedule.frequency" :class="selectClass" data-field="frequency">
        <option v-for="frequency in frequencies" :key="frequency" :value="frequency">{{ label(`frequencies.${frequency}`) }}</option>
      </select>

      <label :for="`schedule-interval-${schedule.key}`">{{ label("interval") }}</label>
      <div class="flex items-center gap-2">
        <Input :id="`schedule-interval-${schedule.key}`" v-model="schedule.interval" type="number" min="1" class="w-20" data-field="interval" />
        <span>{{ label(`units.${intervalUnits[schedule.frequency]}`) }}</span>
      </div>

      <template v-if="schedule.frequency === 'weekly'">
        <span>{{ label("weekdays") }}</span>
        <div class="flex flex-wrap gap-x-3 gap-y-1">
          <label v-for="day in weekdays" :key="day" class="flex items-center gap-1.5"><input v-model="schedule.weekdays" type="checkbox" :value="day" class="accent-primary" data-field="weekday" />{{ sqlServerAgentWeekdayName(day, locale) }}</label>
        </div>
      </template>

      <template v-if="schedule.frequency === 'monthly'">
        <span>{{ label("monthlyOn") }}</span>
        <div class="space-y-2">
          <div class="flex items-center gap-2">
            <label class="flex items-center gap-1.5"><input v-model="schedule.monthlyMode" type="radio" value="day" class="accent-primary" />{{ label("dayOfMonth") }}</label>
            <Input v-model="schedule.monthDay" type="number" min="1" max="31" class="w-20" :disabled="schedule.monthlyMode !== 'day'" :aria-label="label('dayOfMonth')" />
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <label class="flex items-center gap-1.5"><input v-model="schedule.monthlyMode" type="radio" value="relative" class="accent-primary" data-field="relative" />{{ label("relativeDay") }}</label>
            <select v-model.number="schedule.relativeWeek" :class="selectClass" :disabled="schedule.monthlyMode !== 'relative'" :aria-label="label('relativeDay')">
              <option v-for="(name, value) in weeks" :key="value" :value="Number(value)">{{ t(`sqlServerAgent.schedule.weeks.${name}`) }}</option>
            </select>
            <select v-model.number="schedule.relativeDay" :class="selectClass" :disabled="schedule.monthlyMode !== 'relative'" :aria-label="label('weekdays')">
              <option v-for="day in weekdays" :key="day" :value="day + 1">{{ sqlServerAgentWeekdayName(day, locale) }}</option>
              <option v-for="(name, value) in dayGroups" :key="value" :value="Number(value)">{{ t(`sqlServerAgent.schedule.dayGroups.${name}`) }}</option>
            </select>
          </div>
        </div>
      </template>

      <span>{{ label("dailyFrequency") }}</span>
      <div class="space-y-2">
        <div class="flex items-center gap-2">
          <label class="flex shrink-0 items-center gap-1.5"><input type="radio" class="accent-primary" :checked="schedule.subday === 'once'" @change="setRepeats(false)" />{{ label("onceAt") }}</label>
          <Input v-if="schedule.subday === 'once'" v-model="schedule.startTime" type="time" step="1" class="w-36" :aria-label="label('startTime')" data-field="start-time" />
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <label class="flex shrink-0 items-center gap-1.5"><input type="radio" class="accent-primary" :checked="schedule.subday !== 'once'" data-field="repeats" @change="setRepeats(true)" />{{ label("interval") }}</label>
          <template v-if="schedule.subday !== 'once'">
            <Input v-model="schedule.subdayInterval" type="number" :min="schedule.subday === 'seconds' ? 10 : 1" class="w-20" :aria-label="label('interval')" data-field="subday-interval" />
            <select v-model="schedule.subday" :class="selectClass" :aria-label="label('dailyFrequency')" data-field="subday">
              <option v-for="unit in subdayUnits" :key="unit" :value="unit">{{ label(`units.${unit}`) }}</option>
            </select>
          </template>
        </div>
        <div v-if="schedule.subday !== 'once'" class="flex flex-wrap items-center gap-2">
          <label class="flex items-center gap-1.5">{{ label("startTime") }}<Input v-model="schedule.startTime" type="time" step="1" class="w-32" data-field="start-time" /></label>
          <label class="flex items-center gap-1.5">{{ label("endTime") }}<Input v-model="schedule.endTime" type="time" step="1" class="w-32" data-field="end-time" /></label>
        </div>
      </div>

      <label :for="`schedule-start-${schedule.key}`">{{ t("sqlServerAgent.fields.startDate") }}</label>
      <Input :id="`schedule-start-${schedule.key}`" v-model="schedule.startDate" type="date" class="w-40" data-field="start-date" />
      <span>{{ t("sqlServerAgent.fields.endDate") }}</span>
      <div class="flex items-center gap-3">
        <Input v-model="schedule.endDate" type="date" class="w-40" :disabled="!schedule.hasEndDate" :aria-label="t('sqlServerAgent.fields.endDate')" data-field="end-date" />
        <label class="flex items-center gap-1.5"><input type="checkbox" class="accent-primary" :checked="!schedule.hasEndDate" data-field="no-end-date" @change="schedule.hasEndDate = !schedule.hasEndDate" />{{ t("sqlServerAgent.noEndDate") }}</label>
      </div>
    </template>

    <span>{{ label("summary") }}</span>
    <p class="select-text rounded-md bg-muted/40 px-2 py-1.5" data-schedule-summary>{{ summary }}</p>
  </div>
</template>
