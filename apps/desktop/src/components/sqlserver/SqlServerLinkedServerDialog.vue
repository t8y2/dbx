<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Input } from "@/components/ui/input";
import { useToast } from "@/composables/useToast";
import { translateBackendError } from "@/i18n/backend-errors";
import * as api from "@/lib/backend/api";
import { executeSqlServerCreate } from "@/lib/sqlserver/executeSqlServerCreate";
import { formatSqlServerCreateScript } from "@/lib/sqlserver/sqlServerCreateScript";
import { buildLinkedServerBatch, buildLinkedServerScript, emptyLinkedServerForm, linkedServerFormProblem, linkedServerSecrets } from "@/lib/sqlserver/sqlServerLinkedServerScript";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import SqlServerCreateDialog from "./SqlServerCreateDialog.vue";
import SqlServerFormRow from "./SqlServerFormRow.vue";
import SqlServerLinkedServerMappings from "./SqlServerLinkedServerMappings.vue";
import SqlServerLinkedServerOptions from "./SqlServerLinkedServerOptions.vue";
import SqlServerLinkedServerOtherLogins from "./SqlServerLinkedServerOtherLogins.vue";

const props = defineProps<{ connectionId: string }>();
const open = defineModel<boolean>("open", { required: true });

// The procedures live in master, which every login can use.
const DATABASE = "master";

const { t } = useI18n();
const { toast } = useToast();
const connectionStore = useConnectionStore();
const queryStore = useQueryStore();

const form = ref(emptyLinkedServerForm());
const providers = ref<string[]>([]);
const submitting = ref(false);
const error = ref("");
const unsupported = ref(false);
let session = 0;

const connection = computed(() => connectionStore.getConfig(props.connectionId));
const problem = computed(() => linkedServerFormProblem(form.value));
const secrets = computed(() => linkedServerSecrets(form.value));
const pages = computed(() => (["general", "security", "options"] as const).map((id) => ({ id, label: t(`tree.linkedServer.${id}`) })));

const generalFields = ["productName", "dataSource", "providerString", "location", "catalog"] as const;

watch(
  open,
  (isOpen) => {
    // Runs on closing too, so no password outlives the dialog.
    session++;
    form.value = emptyLinkedServerForm();
    error.value = "";
    unsupported.value = false;
    providers.value = [];
    if (isOpen) void checkSupport(session);
  },
  { immediate: true },
);

watch(
  () => form.value.type,
  (type) => {
    if (type === "other" && !providers.value.length) void loadProviders(session);
  },
);

/** Simple mode does not ask the server what it supports, so the menu alone cannot rule out Azure SQL Database. */
async function checkSupport(current: number) {
  const support = await api.getSqlServerServerObjectSupport(props.connectionId).catch(() => null);
  if (current === session && support?.linked_servers === false) unsupported.value = true;
}

async function loadProviders(current: number) {
  // Only suggestions: without permission the name can still be typed.
  const result = await api.executeQuery(props.connectionId, DATABASE, "EXEC master.dbo.sp_enum_oledb_providers").catch(() => null);
  if (current !== session || !result) return;
  const column = Math.max(
    result.columns.findIndex((name) => name.toLowerCase() === "provider name"),
    0,
  );
  providers.value = [...new Set(result.rows.map((row) => String(row[column] ?? "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

function openScript() {
  queryStore.createTab(props.connectionId, DATABASE, t("tree.linkedServer.title"), "query", undefined, formatSqlServerCreateScript(buildLinkedServerScript(form.value, true)), undefined, { forceNew: true });
  open.value = false;
}

async function submit() {
  if (!connection.value || submitting.value) return;
  const { connectionId } = props;
  const name = form.value.name.trim();
  submitting.value = true;
  error.value = "";
  try {
    const created = await executeSqlServerCreate({
      connection: connection.value,
      database: DATABASE,
      buildScript: (mask) => buildLinkedServerBatch(form.value, mask),
      secrets: secrets.value,
      source: t("tree.linkedServer.title"),
      scope: "connection",
    });
    if (!created) return;
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
    return;
  } finally {
    submitting.value = false;
  }
  open.value = false;
  toast(t("tree.linkedServer.created", { name }), 3000);
  try {
    await connectionStore.loadSqlServerLinkedServers(connectionId, { force: true });
  } catch (e) {
    // The server exists; only the list is out of date.
    toast(translateBackendError(t, e), 5000);
  }
}
</script>

<template>
  <SqlServerCreateDialog v-model:open="open" :title="t('tree.linkedServer.title')" :pages="pages" :can-submit="!problem && !unsupported" :submitting="submitting" :error="unsupported ? t('tree.linkedServer.unsupported') : error" :has-secrets="secrets.length > 0" @submit="submit" @script="openScript">
    <template #general>
      <SqlServerFormRow :label="t('tree.linkedServer.name')" for="linked-server-name">
        <Input id="linked-server-name" v-model="form.name" class="w-full" data-field="name" maxlength="128" />
      </SqlServerFormRow>
      <SqlServerFormRow :label="t('tree.linkedServer.serverType')">
        <div class="flex min-h-8 flex-wrap items-center gap-x-5 gap-y-1" role="radiogroup" :aria-label="t('tree.linkedServer.serverType')">
          <label class="flex items-center gap-2"><input v-model="form.type" type="radio" name="linked-server-type" value="sql_server" class="h-3.5 w-3.5 shrink-0 accent-primary" />SQL Server</label>
          <label class="flex items-center gap-2"><input v-model="form.type" type="radio" name="linked-server-type" value="other" class="h-3.5 w-3.5 shrink-0 accent-primary" />{{ t("tree.linkedServer.otherDataSource") }}</label>
        </div>
      </SqlServerFormRow>
      <SqlServerFormRow :label="t('tree.linkedServer.provider')" for="linked-server-provider">
        <Input id="linked-server-provider" v-model="form.provider" class="w-full" data-field="provider" list="linked-server-providers" :disabled="form.type !== 'other'" />
        <datalist id="linked-server-providers"><option v-for="provider in providers" :key="provider" :value="provider" /></datalist>
      </SqlServerFormRow>
      <SqlServerFormRow v-for="field in generalFields" :key="field" :label="t(`tree.linkedServer.${field}`)" :for="`linked-server-${field}`">
        <Input :id="`linked-server-${field}`" v-model="form[field]" class="w-full" :data-field="field" :disabled="form.type !== 'other'" />
      </SqlServerFormRow>
    </template>

    <template #security>
      <SqlServerLinkedServerMappings v-model="form.mappings" />
      <p v-if="problem === 'mappingIncomplete' || problem === 'mappingDuplicate'" class="text-xs text-destructive">{{ t(`tree.linkedServer.${problem}`) }}</p>
      <SqlServerLinkedServerOtherLogins v-model="form" />
    </template>

    <template #options>
      <SqlServerLinkedServerOptions v-model="form" :invalid-timeout="problem === 'invalidTimeout'" />
    </template>
  </SqlServerCreateDialog>
</template>
