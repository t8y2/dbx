<script setup lang="ts">
import { useI18n } from "vue-i18n";
import { formatSqlServerAgentDuration, type SqlServerAgentStepRun } from "@/lib/sqlserver/sqlServerAgentJobs";
import SqlServerAgentStatusBadge from "./SqlServerAgentStatusBadge.vue";

/** Message and steps of one run, shown when it is expanded. */
defineProps<{ message: string | null; steps: SqlServerAgentStepRun[] }>();
const { t } = useI18n();
</script>

<template>
  <div class="space-y-3 border-t px-3 py-3">
    <p v-if="message" class="select-text whitespace-pre-wrap break-words">{{ message }}</p>
    <div v-for="step in steps" :key="step.instance_id" data-agent-step-run class="border-l-2 pl-3">
      <div class="flex flex-wrap items-center gap-2">
        <span class="font-medium">{{ step.step_id }}. {{ step.step_name }}</span>
        <SqlServerAgentStatusBadge :status="step.status" />
        <span class="tabular-nums text-muted-foreground">{{ step.started_at ?? "—" }} · {{ formatSqlServerAgentDuration(step.duration_seconds) }}</span>
        <span v-if="step.retries_attempted > 0" class="text-muted-foreground">{{ t("sqlServerAgent.fields.retries") }}: {{ step.retries_attempted }}</span>
      </div>
      <p v-if="step.message" class="mt-1 select-text whitespace-pre-wrap break-words text-muted-foreground">{{ step.message }}</p>
    </div>
    <slot />
  </div>
</template>
