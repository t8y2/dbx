<script setup lang="ts">
import { useI18n } from "vue-i18n";
import { Badge } from "@/components/ui/badge";
import type { SqlServerAgentRunStatus } from "@/lib/sqlserver/sqlServerAgentJobs";

/** Result of a job, step or run; without one it has never run. */
defineProps<{ status: SqlServerAgentRunStatus | null }>();
const { t } = useI18n();

const classes: Partial<Record<SqlServerAgentRunStatus, string>> = {
  succeeded: "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  failed: "border-destructive/35 bg-destructive/10 text-destructive",
  in_progress: "border-blue-500/35 bg-blue-500/10 text-blue-700 dark:text-blue-300",
  retry: "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  canceled: "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300",
};
</script>

<template>
  <Badge variant="outline" class="h-5 shrink-0 rounded-full px-1.5 text-[10px] font-normal" :class="(status && classes[status]) || 'text-muted-foreground'">{{ t(status ? `sqlServerAgent.runStatus.${status}` : "sqlServerAgent.neverRun") }}</Badge>
</template>
