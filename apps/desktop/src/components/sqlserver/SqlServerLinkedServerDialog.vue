<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Plus, Trash2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import PasswordInput from "@/components/ui/PasswordInput.vue";
import { useToast } from "@/composables/useToast";
import { translateBackendError } from "@/i18n/backend-errors";
import * as api from "@/lib/backend/api";
import { executeSqlServerCreate } from "@/lib/sqlserver/executeSqlServerCreate";
import { formatSqlServerCreateScript } from "@/lib/sqlserver/sqlServerCreateScript";
import { buildLinkedServerBatch, buildLinkedServerScript, emptyLinkedServerForm, linkedServerFormProblem, linkedServerSecrets, type LinkedServerOtherLogins } from "@/lib/sqlserver/sqlServerLinkedServerScript";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import SqlServerCreateDialog from "./SqlServerCreateDialog.vue";
import SqlServerFormRow from "./SqlServerFormRow.vue";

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
const otherLoginChoices: LinkedServerOtherLogins[] = ["not_made", "no_context", "current_login", "specified"];
const optionFlags = ["dataAccess", "rpc", "rpcOut", "promoteRpcTransactions", "collationCompatible", "useRemoteCollation"] as const;
const optionFields = [
  ["collationName", "text"],
  ["connectTimeout", "number"],
  ["queryTimeout", "number"],
] as const;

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

function addMapping() {
  form.value.mappings.push({ localLogin: "", impersonate: false, remoteUser: "", remotePassword: "" });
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
      <div class="flex items-center justify-between gap-2">
        <p class="min-w-0 font-medium">{{ t("tree.linkedServer.mappings") }}</p>
        <Button type="button" variant="outline" size="sm" data-action="add-mapping" @click="addMapping"><Plus />{{ t("tree.linkedServer.addMapping") }}</Button>
      </div>
      <table v-if="form.mappings.length" class="w-full table-fixed text-xs">
        <thead class="text-left text-xs text-muted-foreground">
          <tr>
            <th class="pb-1 font-normal">{{ t("tree.linkedServer.localLogin") }}</th>
            <th class="w-20 pb-1 text-center font-normal">{{ t("tree.linkedServer.impersonate") }}</th>
            <th class="pb-1 font-normal">{{ t("tree.linkedServer.remoteUser") }}</th>
            <th class="pb-1 font-normal">{{ t("tree.linkedServer.remotePassword") }}</th>
            <th class="w-9" />
          </tr>
        </thead>
        <tbody>
          <tr v-for="(mapping, index) in form.mappings" :key="index" data-mapping>
            <td class="py-0.5 pr-1"><Input v-model="mapping.localLogin" class="w-full" :aria-label="t('tree.linkedServer.localLogin')" /></td>
            <td class="text-center"><input v-model="mapping.impersonate" type="checkbox" class="h-3.5 w-3.5 accent-primary" :aria-label="t('tree.linkedServer.impersonate')" /></td>
            <td class="pr-1"><Input v-model="mapping.remoteUser" class="w-full" :disabled="mapping.impersonate" :aria-label="t('tree.linkedServer.remoteUser')" /></td>
            <td class="pr-1"><PasswordInput v-model="mapping.remotePassword" input-class="w-full" autocomplete="new-password" :disabled="mapping.impersonate" :aria-label="t('tree.linkedServer.remotePassword')" /></td>
            <td>
              <Button type="button" variant="ghost" size="icon-sm" :aria-label="t('common.delete')" :title="t('common.delete')" @click="form.mappings.splice(index, 1)"><Trash2 /></Button>
            </td>
          </tr>
        </tbody>
      </table>
      <p v-if="problem === 'mappingIncomplete' || problem === 'mappingDuplicate'" class="text-xs text-destructive">{{ t(`tree.linkedServer.${problem}`) }}</p>

      <div class="space-y-2 border-t pt-3" role="radiogroup" :aria-label="t('tree.linkedServer.otherLogins')">
        <p class="font-medium">{{ t("tree.linkedServer.otherLogins") }}</p>
        <label v-for="choice in otherLoginChoices" :key="choice" class="flex items-center gap-2">
          <input v-model="form.otherLogins" type="radio" name="linked-server-other-logins" :value="choice" class="h-3.5 w-3.5 shrink-0 accent-primary" />
          {{ t(`tree.linkedServer.other.${choice}`) }}
        </label>
      </div>
      <SqlServerFormRow :label="t('tree.linkedServer.remoteLogin')" for="linked-server-remote-login">
        <Input id="linked-server-remote-login" v-model="form.remoteLogin" class="w-full" data-field="remoteLogin" :disabled="form.otherLogins !== 'specified'" />
      </SqlServerFormRow>
      <SqlServerFormRow :label="t('tree.linkedServer.withPassword')" for="linked-server-remote-password">
        <PasswordInput id="linked-server-remote-password" v-model="form.remotePassword" input-class="w-full" data-field="remotePassword" autocomplete="new-password" :disabled="form.otherLogins !== 'specified'" />
      </SqlServerFormRow>
    </template>

    <template #options>
      <div class="space-y-2.5">
        <label v-for="field in optionFlags" :key="field" class="flex items-center gap-2"><input v-model="form[field]" type="checkbox" :data-field="field" class="h-3.5 w-3.5 shrink-0 accent-primary" />{{ t(`tree.linkedServer.${field}`) }}</label>
      </div>
      <div class="space-y-3 border-t pt-3">
        <SqlServerFormRow v-for="[field, type] in optionFields" :key="field" :label="t(`tree.linkedServer.${field}`)" :for="`linked-server-${field}`">
          <Input :id="`linked-server-${field}`" v-model="form[field]" class="w-full" :type="type" :min="type === 'number' ? 0 : undefined" :disabled="field === 'collationName' && form.collationCompatible" :data-field="field" />
        </SqlServerFormRow>
        <SqlServerFormRow>
          <p v-if="problem === 'invalidTimeout'" class="text-xs text-destructive">{{ t("tree.linkedServer.invalidTimeout") }}</p>
          <p v-else class="text-xs text-muted-foreground">{{ t("tree.linkedServer.timeoutHint") }}</p>
        </SqlServerFormRow>
      </div>
    </template>
  </SqlServerCreateDialog>
</template>
