<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from "vue";
import { useI18n } from "vue-i18n";
import { AlertTriangle } from "@lucide/vue";
import * as api from "@/lib/backend/api";
import { translateBackendError } from "@/i18n/backend-errors";
import { executeSqlServerCreate } from "@/lib/sqlserver/executeSqlServerCreate";
import { buildSqlServerAgentJobActionScript, sqlServerAgentJobActionBlocker } from "@/lib/sqlserver/sqlServerAgentJobActions";
import type { SqlServerAgentJobDetail } from "@/lib/sqlserver/sqlServerAgentJobs";
import { formatSqlServerCreateScript } from "@/lib/sqlserver/sqlServerCreateScript";
import { noteSqlServerAgentJobStarted } from "@/stores/connection/sqlServerAgent";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import type { ConnectionConfig } from "@/types/database";
import SqlServerCreateDialog from "./SqlServerCreateDialog.vue";
import SqlServerFormRow from "./SqlServerFormRow.vue";
import SqlServerSelect from "./SqlServerSelect.vue";

const props = defineProps<{ connection: ConnectionConfig; job: { id: string; name: string }; action: "start" | "stop" | "delete" }>();
const emit = defineEmits<{ close: []; done: [] }>();

const DATABASE = "master";
const { t } = useI18n();
const connectionStore = useConnectionStore();
const queryStore = useQueryStore();
const detail = shallowRef<SqlServerAgentJobDetail>();
const loading = ref(true);
const submitting = ref(false);
const error = ref("");
const stepId = ref(0);
const deleteUnusedSchedules = ref(true);

const title = computed(() => t(`sqlServerAgent.manage.${props.action}`));
const name = computed(() => detail.value?.job.name ?? props.job.name);
const steps = computed(() => detail.value?.steps ?? []);
const stepOptions = computed(() => steps.value.map((step) => ({ value: step.step_id, label: `${step.step_id}. ${step.name}` })));
const blocker = computed(() => detail.value && sqlServerAgentJobActionBlocker(detail.value.job, props.action, detail.value.info.service_status));

function buildScript() {
  const step = steps.value.find((item) => item.step_id === stepId.value);
  // Without a step the server uses the start step, which may have been changed meanwhile.
  const stepName = step && step.step_id !== detail.value?.job.start_step_id ? step.name : undefined;
  return buildSqlServerAgentJobActionScript(props.job.id, props.action, { stepName, deleteUnusedSchedules: deleteUnusedSchedules.value });
}

function errorText(cause: unknown): string {
  const message = translateBackendError(t, cause);
  return message.includes("no longer exists or is not visible") ? t("sqlServerAgent.jobMissing") : message;
}

/** The list the action was chosen from can be old, so the state is read again. */
async function load() {
  loading.value = true;
  try {
    await connectionStore.ensureConnected(props.connection.id);
    detail.value = await api.getSqlServerAgentJob(props.connection.id, props.job.id, 1);
    stepId.value = detail.value.job.start_step_id ?? 0;
    if (!steps.value.some((step) => step.step_id === stepId.value)) stepId.value = steps.value[0]?.step_id ?? 0;
  } catch (cause) {
    error.value = errorText(cause);
  } finally {
    loading.value = false;
  }
}

function openScript() {
  queryStore.createTab(props.connection.id, DATABASE, title.value, "query", undefined, formatSqlServerCreateScript(buildScript()), undefined, { forceNew: true });
  emit("close");
}

async function submit() {
  submitting.value = true;
  error.value = "";
  try {
    await connectionStore.ensureConnected(props.connection.id);
    const executed = await executeSqlServerCreate({ connection: props.connection, database: DATABASE, buildScript, source: title.value, scope: "connection" });
    if (!executed) return;
    if (props.action === "start") noteSqlServerAgentJobStarted(props.connection.id, props.job.id, detail.value?.job.last_run_at ?? null);
    emit("done");
    emit("close");
  } catch (cause) {
    error.value = errorText(cause);
  } finally {
    submitting.value = false;
  }
}

onMounted(() => void load());
</script>

<template>
  <SqlServerCreateDialog open :title="title" :pages="[{ id: 'action', label: title }]" :can-submit="!!detail && !blocker" :loading="loading" :submitting="submitting" :error="error" :hint="blocker && t(blocker)" @update:open="(open) => !open && emit('close')" @submit="submit" @script="openScript">
    <template #action>
      <p v-if="blocker" role="status" data-agent-notice="blocked" class="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"><AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0" />{{ t(blocker) }}</p>
      <template v-if="action === 'start'">
        <SqlServerFormRow :label="t('sqlServerAgent.create.name')"
          ><span class="select-text break-words">{{ name }}</span></SqlServerFormRow
        >
        <SqlServerFormRow v-if="stepOptions.length" :label="t('sqlServerAgent.startStep')" for="agent-action-step">
          <SqlServerSelect id="agent-action-step" v-model="stepId" :options="stepOptions" :disabled="submitting" data-field="step" />
        </SqlServerFormRow>
        <p v-else-if="detail" class="text-xs text-muted-foreground">{{ t("sqlServerAgent.noSteps") }}</p>
      </template>
      <p v-else class="select-text break-words leading-5">{{ t(`sqlServerAgent.manage.${action}Message`, { name }) }}</p>
      <label v-if="action === 'delete'" class="flex items-center gap-2"><input v-model="deleteUnusedSchedules" type="checkbox" class="h-3.5 w-3.5 shrink-0 accent-primary" :disabled="submitting" data-field="delete-schedules" />{{ t("sqlServerAgent.manage.deleteSchedules") }}</label>
    </template>
  </SqlServerCreateDialog>
</template>
