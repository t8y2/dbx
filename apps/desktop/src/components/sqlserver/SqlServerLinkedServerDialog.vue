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
const optionFields = [
  ["collationCompatible", "checkbox"],
  ["dataAccess", "checkbox"],
  ["rpc", "checkbox"],
  ["rpcOut", "checkbox"],
  ["useRemoteCollation", "checkbox"],
  ["collationName", "text"],
  ["connectTimeout", "number"],
  ["queryTimeout", "number"],
  ["promoteRpcTransactions", "checkbox"],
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
  <SqlServerCreateDialog
    v-model:open="open"
    :title="t('tree.linkedServer.title')"
    :target="connection?.name ?? ''"
    :pages="pages"
    :can-submit="!problem && !unsupported"
    :submitting="submitting"
    :error="unsupported ? t('tree.linkedServer.unsupported') : error"
    :has-secrets="secrets.length > 0"
    @submit="submit"
    @script="openScript"
  >
    <template #general>
      <label class="grid grid-cols-[9rem_minmax(0,1fr)] items-center gap-2 text-sm">
        {{ t("tree.linkedServer.name") }}
        <Input v-model="form.name" data-field="name" maxlength="128" />
      </label>
      <div class="grid grid-cols-[9rem_minmax(0,1fr)] gap-2 text-sm" role="radiogroup" :aria-label="t('tree.linkedServer.serverType')">
        <span>{{ t("tree.linkedServer.serverType") }}</span>
        <div class="flex flex-wrap gap-4">
          <label class="flex items-center gap-2"><input v-model="form.type" type="radio" name="linked-server-type" value="sql_server" class="h-3.5 w-3.5 accent-primary" />SQL Server</label>
          <label class="flex items-center gap-2"><input v-model="form.type" type="radio" name="linked-server-type" value="other" class="h-3.5 w-3.5 accent-primary" />{{ t("tree.linkedServer.otherDataSource") }}</label>
        </div>
      </div>
      <label class="grid grid-cols-[9rem_minmax(0,1fr)] items-center gap-2 text-sm">
        {{ t("tree.linkedServer.provider") }}
        <Input v-model="form.provider" data-field="provider" list="linked-server-providers" :disabled="form.type !== 'other'" />
        <datalist id="linked-server-providers"><option v-for="provider in providers" :key="provider" :value="provider" /></datalist>
      </label>
      <label v-for="field in generalFields" :key="field" class="grid grid-cols-[9rem_minmax(0,1fr)] items-center gap-2 text-sm">
        {{ t(`tree.linkedServer.${field}`) }}
        <Input v-model="form[field]" :data-field="field" :disabled="form.type !== 'other'" />
      </label>
    </template>

    <template #security>
      <div class="flex items-center justify-between gap-2">
        <p class="text-sm">{{ t("tree.linkedServer.mappings") }}</p>
        <Button type="button" variant="outline" size="sm" data-action="add-mapping" @click="addMapping"><Plus class="h-4 w-4" />{{ t("tree.linkedServer.addMapping") }}</Button>
      </div>
      <table v-if="form.mappings.length" class="w-full table-fixed text-sm">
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
            <td class="py-0.5 pr-1"><Input v-model="mapping.localLogin" :aria-label="t('tree.linkedServer.localLogin')" /></td>
            <td class="text-center"><input v-model="mapping.impersonate" type="checkbox" class="h-3.5 w-3.5 accent-primary" :aria-label="t('tree.linkedServer.impersonate')" /></td>
            <td class="pr-1"><Input v-model="mapping.remoteUser" :disabled="mapping.impersonate" :aria-label="t('tree.linkedServer.remoteUser')" /></td>
            <td class="pr-1"><PasswordInput v-model="mapping.remotePassword" autocomplete="new-password" :disabled="mapping.impersonate" :aria-label="t('tree.linkedServer.remotePassword')" /></td>
            <td>
              <Button type="button" variant="ghost" size="icon-sm" :aria-label="t('common.delete')" :title="t('common.delete')" @click="form.mappings.splice(index, 1)"><Trash2 class="h-4 w-4" /></Button>
            </td>
          </tr>
        </tbody>
      </table>
      <p v-if="problem === 'mappingIncomplete' || problem === 'mappingDuplicate'" class="text-xs text-destructive">{{ t(`tree.linkedServer.${problem}`) }}</p>

      <div class="space-y-2 border-t pt-3 text-sm" role="radiogroup" :aria-label="t('tree.linkedServer.otherLogins')">
        <p>{{ t("tree.linkedServer.otherLogins") }}</p>
        <label v-for="choice in otherLoginChoices" :key="choice" class="flex items-center gap-2">
          <input v-model="form.otherLogins" type="radio" name="linked-server-other-logins" :value="choice" class="h-3.5 w-3.5 shrink-0 accent-primary" />
          {{ t(`tree.linkedServer.other.${choice}`) }}
        </label>
        <div class="grid grid-cols-[7rem_minmax(0,1fr)] items-center gap-2 pl-6">
          <span>{{ t("tree.linkedServer.remoteLogin") }}</span>
          <Input v-model="form.remoteLogin" data-field="remoteLogin" :disabled="form.otherLogins !== 'specified'" :aria-label="t('tree.linkedServer.remoteLogin')" />
          <span>{{ t("tree.linkedServer.withPassword") }}</span>
          <PasswordInput v-model="form.remotePassword" data-field="remotePassword" autocomplete="new-password" :disabled="form.otherLogins !== 'specified'" :aria-label="t('tree.linkedServer.withPassword')" />
        </div>
      </div>
    </template>

    <template #options>
      <label v-for="[field, type] in optionFields" :key="field" class="grid min-h-8 grid-cols-[minmax(0,1fr)_14rem] items-center gap-2 text-sm">
        {{ t(`tree.linkedServer.${field}`) }}
        <input v-if="type === 'checkbox'" v-model="form[field]" type="checkbox" :data-field="field" class="h-3.5 w-3.5 accent-primary" />
        <Input v-else v-model="form[field]" :type="type" :min="type === 'number' ? 0 : undefined" :disabled="field === 'collationName' && form.collationCompatible" :data-field="field" />
      </label>
      <p class="text-xs text-muted-foreground">{{ t("tree.linkedServer.timeoutHint") }}</p>
      <p v-if="problem === 'invalidTimeout'" class="text-xs text-destructive">{{ t("tree.linkedServer.invalidTimeout") }}</p>
    </template>
  </SqlServerCreateDialog>
</template>
