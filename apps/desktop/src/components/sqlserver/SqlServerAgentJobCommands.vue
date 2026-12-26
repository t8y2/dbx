<script setup lang="ts">
import { defineAsyncComponent, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { translateBackendError } from "@/i18n/backend-errors";
import { useToast } from "@/composables/useToast";
import { executeSqlServerCreate } from "@/lib/sqlserver/executeSqlServerCreate";
import { buildSqlServerAgentJobActionScript, type SqlServerAgentJobAction, type SqlServerAgentJobCommand } from "@/lib/sqlserver/sqlServerAgentJobActions";
import { useConnectionStore } from "@/stores/connectionStore";
import type { ConnectionConfig } from "@/types/database";

/** Runs the commands of one job for the sidebar and the job page, and owns their dialogs. */
const SqlServerAgentJobActionDialog = defineAsyncComponent(() => import("./SqlServerAgentJobActionDialog.vue"));
const SqlServerAgentJobCreateDialog = defineAsyncComponent(() => import("./SqlServerAgentJobCreateDialog.vue"));

interface Request extends SqlServerAgentJobCommand {
  connection: ConnectionConfig;
}

/** Every new object runs once. */
const props = defineProps<{ request?: Request }>();
const emit = defineEmits<{ started: [connectionId: string, jobId: string] }>();
const { t } = useI18n();
const { toast } = useToast();
const connectionStore = useConnectionStore();
const active = shallowRef<Request>();
const DONE_MESSAGES: Record<SqlServerAgentJobAction, string> = { start: "started", stop: "stopped", enable: "enabledDone", disable: "disabledDone", delete: "deleted" };

function finish({ connection, job, command }: Request) {
  if (command === "properties") return;
  toast(t(`sqlServerAgent.manage.${DONE_MESSAGES[command]}`, { name: job.name }), 3000);
  void connectionStore.refreshSqlServerAgentJobs(connection.id);
  if (command === "start") emit("started", connection.id, job.id);
}

async function run(request: Request) {
  const { connection, job, command } = request;
  if (command !== "enable" && command !== "disable") {
    active.value = request;
    return;
  }
  try {
    await connectionStore.ensureConnected(connection.id);
    const executed = await executeSqlServerCreate({ connection, database: "master", buildScript: () => buildSqlServerAgentJobActionScript(job.id, command), source: t(`sqlServerAgent.manage.${command}`), scope: "connection" });
    if (executed) finish(request);
  } catch (error) {
    toast(translateBackendError(t, error), 5000);
  }
}

watch(
  () => props.request,
  (request) => request && void run(request),
  { immediate: true },
);
</script>

<template>
  <SqlServerAgentJobCreateDialog v-if="active?.command === 'properties'" :connection="active.connection" :job-id="active.job.id" @close="active = undefined" />
  <SqlServerAgentJobActionDialog v-else-if="active && (active.command === 'start' || active.command === 'stop' || active.command === 'delete')" :connection="active.connection" :job="active.job" :action="active.command" @done="finish(active)" @close="active = undefined" />
</template>
