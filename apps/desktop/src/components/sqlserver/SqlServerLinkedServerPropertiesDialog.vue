<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Check, Loader2, PlugZap, Server } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { useToast } from "@/composables/useToast";
import { translateBackendError } from "@/i18n/backend-errors";
import * as api from "@/lib/backend/api";
import { executeSqlServerCreate } from "@/lib/sqlserver/executeSqlServerCreate";
import { formatSqlServerCreateScript } from "@/lib/sqlserver/sqlServerCreateScript";
import {
  buildLinkedServerChangeBatch,
  buildLinkedServerChangeScript,
  clearAppliedPasswords,
  linkedServerChanges,
  linkedServerChangeSecrets,
  linkedServerEditForm,
  linkedServerEditProblem,
  linkedServerMappingPassword,
  linkedServerOtherLoginsPassword,
  parseLinkedServerChangeFailure,
  rebaseLinkedServerForm,
  type LinkedServerChange,
  type LinkedServerEditProblem,
} from "@/lib/sqlserver/sqlServerLinkedServerChanges";
import { buildLinkedServerScript, linkedServerPropertiesForm, linkedServerSecrets, type LinkedServerForm, type LinkedServerProperties } from "@/lib/sqlserver/sqlServerLinkedServerScript";
import { testLinkedServer, type LinkedServerTestResult } from "@/lib/sqlserver/testLinkedServer";
import type { SqlServerLinkedServerProperties } from "@/types/sqlServerServerObjects";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import SqlServerCreateDialog from "./SqlServerCreateDialog.vue";
import SqlServerLinkedServerMappings from "./SqlServerLinkedServerMappings.vue";
import SqlServerLinkedServerOptions from "./SqlServerLinkedServerOptions.vue";
import SqlServerLinkedServerOtherLogins from "./SqlServerLinkedServerOtherLogins.vue";
import SqlServerPropertyList, { type SqlServerProperty } from "./SqlServerPropertyList.vue";

const props = defineProps<{ connectionId: string; server: string }>();
const open = defineModel<boolean>("open", { required: true });
const emit = defineEmits<{ changed: [] }>();

const DATABASE = "master";

const { t } = useI18n();
const { toast } = useToast();
const connectionStore = useConnectionStore();
const queryStore = useQueryStore();

const properties = ref<LinkedServerProperties | null>(null);
/** What the server has and what the user made of it, both without passwords that were not typed here. */
const base = ref<LinkedServerForm | null>(null);
const edited = ref<LinkedServerForm | null>(null);
/** The server may differ from `base`, because reading it after a failure did not work. */
const stale = ref(false);
const submitting = ref(false);
const testing = ref(false);
const testResult = ref<LinkedServerTestResult | null>(null);
const loading = ref(false);
const error = ref("");
let session = 0;

const title = computed(() => `${t("tree.linkedServer.propertiesTitle")} - ${props.server}`);
const pages = computed(() => (["general", "security", "options"] as const).map((id) => ({ id, label: t(`tree.linkedServer.${id}`) })));
const form = computed(() => properties.value?.form);
const unreadable = computed(() => properties.value?.unreadable);
const editable = computed(() => properties.value?.editable);
const readOnly = computed(() => !!editable.value && !Object.values(editable.value).some(Boolean));
// A script would silently leave out what cannot be read.
const incomplete = computed(() => !!unreadable.value && Object.values(unreadable.value).some(Boolean));

const changes = computed(() => (base.value && edited.value ? linkedServerChanges(base.value, edited.value) : []));
const problem = computed(() => (base.value && edited.value ? linkedServerEditProblem(base.value, edited.value) : null));
const secrets = computed(() => (base.value && edited.value ? linkedServerChangeSecrets(base.value, edited.value) : []));
const canSubmit = computed(() => {
  if (readOnly.value) return !incomplete.value;
  return stale.value || (changes.value.length > 0 && !problem.value);
});
const PROBLEM_KEYS: Record<LinkedServerEditProblem, string> = {
  required: "remoteLoginRequired",
  mappingIncomplete: "mappingIncomplete",
  mappingDuplicate: "mappingDuplicate",
  passwordRequired: "passwordRequired",
  invalidTimeout: "invalidTimeout",
};
const hint = computed(() => {
  if (readOnly.value) return incomplete.value ? t("tree.linkedServer.scriptIncomplete") : undefined;
  return problem.value ? t(`tree.linkedServer.${PROBLEM_KEYS[problem.value]}`) : undefined;
});

const general = computed<SqlServerProperty[]>(() => {
  if (!form.value) return [];
  const { type, name, provider, productName, dataSource, providerString, location, catalog } = form.value;
  const hidden = !!unreadable.value?.providerString;
  return [
    { key: "name", label: t("tree.linkedServer.name"), value: name },
    { key: "serverType", label: t("tree.linkedServer.serverType"), value: type === "sql_server" ? "SQL Server" : t("tree.linkedServer.otherDataSource") },
    { key: "provider", label: t("tree.linkedServer.provider"), value: provider },
    { key: "productName", label: t("tree.linkedServer.productName"), value: productName },
    { key: "dataSource", label: t("tree.linkedServer.dataSource"), value: dataSource },
    { key: "providerString", label: t("tree.linkedServer.providerString"), value: hidden ? t("tree.linkedServer.providerStringUnreadable") : providerString, note: hidden },
    { key: "location", label: t("tree.linkedServer.location"), value: location },
    { key: "catalog", label: t("tree.linkedServer.catalog"), value: catalog },
  ];
});

const specifiedLogin = computed<SqlServerProperty[]>(() => {
  if (unreadable.value?.otherLogins || form.value?.otherLogins !== "specified") return [];
  return [
    { key: "remoteLogin", label: t("tree.linkedServer.remoteLogin"), value: form.value.remoteLogin },
    { key: "remotePassword", label: t("tree.linkedServer.withPassword"), value: t("tree.linkedServer.passwordUnreadable"), note: true },
  ];
});

const options = computed<SqlServerProperty[]>(() => {
  const current = form.value;
  if (!current) return [];
  const flags = (["dataAccess", "rpc", "rpcOut", "promoteRpcTransactions", "collationCompatible", "useRemoteCollation", "lazySchemaValidation"] as const).map((key) => ({ key, value: t(current[key] ? "oracleSecurity.yes" : "oracleSecurity.no") }));
  const values = (["collationName", "connectTimeout", "queryTimeout"] as const).map((key) => ({ key, value: String(current[key]) }));
  return [...flags, ...values].map((item) => ({ ...item, label: t(`tree.linkedServer.${item.key}`) }));
});

watch(
  () => [open.value, props.connectionId, props.server] as const,
  ([isOpen, connectionId, server]) => {
    session++;
    // Runs on closing too, so no password outlives the dialog.
    properties.value = null;
    base.value = null;
    edited.value = null;
    stale.value = false;
    error.value = "";
    loading.value = false;
    testing.value = false;
    testResult.value = null;
    if (isOpen) void load(session, connectionId, server);
  },
  { immediate: true },
);

async function load(current: number, connectionId: string, server: string) {
  loading.value = true;
  try {
    const result = await api.getSqlServerLinkedServerProperties(connectionId, server);
    if (current !== session) return;
    if (result) show(result);
    else error.value = t("tree.linkedServer.notFound");
  } catch (cause) {
    if (current === session) error.value = translateBackendError(t, cause);
  } finally {
    if (current === session) loading.value = false;
  }
}

function show(result: SqlServerLinkedServerProperties) {
  const read = linkedServerPropertiesForm(result);
  const current = linkedServerEditForm(read.form);
  // Mappings that cannot all be told apart must not take part in the comparison.
  if (!read.editable.mappings) current.mappings = [];
  edited.value = base.value && edited.value ? rebaseLinkedServerForm(edited.value, base.value, current) : linkedServerEditForm(current);
  base.value = current;
  properties.value = read;
  stale.value = false;
}

/** Returns why the settings could not be read again, if so. */
async function reread(): Promise<string | null> {
  const current = session;
  stale.value = true;
  try {
    const result = await api.getSqlServerLinkedServerProperties(props.connectionId, props.server);
    if (!result) return t("tree.linkedServer.notFound");
    if (current === session) show(result);
    return null;
  } catch (cause) {
    return translateBackendError(t, cause);
  }
}

/** The changes were computed from outdated settings, so the user gets to see them again before anything runs. */
async function refreshStale() {
  submitting.value = true;
  const failure = await reread();
  submitting.value = false;
  error.value = t(failure ? "tree.linkedServer.rereadFailed" : "tree.linkedServer.rereadReview", { error: failure ?? "" });
}

function changeLabel({ target }: LinkedServerChange): string {
  switch (target.type) {
    case "mapping":
      return t("tree.linkedServer.changeMapping", { login: target.login });
    case "dropMapping":
      return t("tree.linkedServer.changeDropMapping", { login: target.login });
    case "otherLogins":
      return t("tree.linkedServer.changeOtherLogins");
    case "option":
      return t(`tree.linkedServer.${target.option}`);
  }
}

async function handleFailure(message: string, attempted: LinkedServerChange[]) {
  const failure = parseLinkedServerChangeFailure(message);
  const applied = attempted.slice(0, failure.applied ?? 0);
  const failed = failure.applied === null ? undefined : attempted[failure.applied];
  const skipped = failed ? attempted.slice(applied.length + 1) : [];
  const items = (list: LinkedServerChange[]) => list.map(changeLabel).join(", ");
  if (edited.value) edited.value = clearAppliedPasswords(edited.value, applied);
  const rereadFailure = await reread();
  error.value = [
    failed ? t("tree.linkedServer.changeFailed", { item: changeLabel(failed), error: failure.message }) : failure.message,
    ...(failed ? [] : [t("tree.linkedServer.outcomeUnknown")]),
    ...(applied.length ? [t("tree.linkedServer.changesApplied", { items: items(applied) })] : []),
    ...(skipped.length ? [t("tree.linkedServer.changesSkipped", { items: items(skipped) })] : []),
    rereadFailure ? t("tree.linkedServer.rereadFailed", { error: rereadFailure }) : t("tree.linkedServer.reread"),
  ].join("\n");
  if (applied.length || !failed) emit("changed");
}

async function submit() {
  const connection = connectionStore.getConfig(props.connectionId);
  if (!connection || !base.value || !edited.value || submitting.value) return;
  if (stale.value) return refreshStale();
  // A copy, so that what is confirmed is what is executed.
  const attempted = linkedServerChanges(base.value, { ...edited.value, mappings: edited.value.mappings.map((mapping) => ({ ...mapping })) });
  submitting.value = true;
  error.value = "";
  try {
    const saved = await executeSqlServerCreate({
      connection,
      database: DATABASE,
      buildScript: (mask) => buildLinkedServerChangeBatch(attempted, mask),
      secrets: secrets.value,
      source: title.value,
      scope: "connection",
    });
    if (!saved) return;
  } catch (cause) {
    await handleFailure(cause instanceof Error ? cause.message : String(cause), attempted);
    return;
  } finally {
    submitting.value = false;
  }
  open.value = false;
  toast(t("tree.linkedServer.saved", { name: props.server }), 3000);
  emit("changed");
}

async function runTest() {
  const current = session;
  testing.value = true;
  testResult.value = null;
  const result = await testLinkedServer(t, props.connectionId, props.server);
  if (current !== session) return;
  testing.value = false;
  testResult.value = result;
}

function passwordPlaceholder(state: "kept" | "required" | null): string | undefined {
  return state ? t(state === "kept" ? "tree.linkedServer.passwordKept" : "tree.linkedServer.passwordAgain") : undefined;
}

function openScript() {
  if (!form.value) return;
  if (!readOnly.value && stale.value) return void refreshStale();
  const script = readOnly.value ? buildLinkedServerScript(form.value, true) : buildLinkedServerChangeScript(changes.value, true);
  queryStore.createTab(props.connectionId, DATABASE, title.value, "query", undefined, formatSqlServerCreateScript(script), undefined, { forceNew: true });
  open.value = false;
}
</script>

<template>
  <SqlServerCreateDialog
    v-model:open="open"
    :title="title"
    :icon="Server"
    icon-class="text-blue-400"
    :pages="pages"
    :can-submit="!!form && canSubmit"
    :submitting="submitting"
    :loading="loading"
    :error="error"
    :hint="hint"
    :has-secrets="readOnly ? !!form && linkedServerSecrets(form).length > 0 : secrets.length > 0"
    :read-only="readOnly"
    @submit="submit"
    @script="openScript"
  >
    <template #general>
      <template v-if="form">
        <SqlServerPropertyList :items="general" />
        <div class="flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" :disabled="testing || submitting" data-action="test" @click="runTest"><Loader2 v-if="testing" class="animate-spin" /><PlugZap v-else />{{ t("tree.linkedServer.test") }}</Button>
          <span v-if="changes.length" class="min-w-0 text-xs text-muted-foreground">{{ t("tree.linkedServer.testSavedOnly") }}</span>
        </div>
        <p v-if="testResult" :role="testResult.ok ? 'status' : 'alert'" class="select-text whitespace-pre-wrap break-words text-xs" :class="testResult.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-destructive'" data-test-result>{{ testResult.message }}</p>
      </template>
    </template>

    <template #security>
      <template v-if="form && edited && base">
        <p v-if="editable?.mappings || editable?.otherLogins" class="text-xs text-muted-foreground">{{ t("tree.linkedServer.passwordsHint") }}</p>
        <p v-else class="text-xs text-muted-foreground" data-notice="logins-read-only">{{ properties?.canAlterLogins ? t("tree.linkedServer.incompleteReadOnly") : t("tree.linkedServer.needsPermission", { permission: "ALTER ANY LOGIN" }) }}</p>
        <SqlServerLinkedServerMappings v-if="editable?.mappings" v-model="edited.mappings" :password-placeholder="(mapping) => passwordPlaceholder(linkedServerMappingPassword(base!, mapping))" />
        <template v-else>
          <p class="font-medium">{{ t("tree.linkedServer.mappings") }}</p>
          <div class="overflow-hidden rounded-md border">
            <table v-if="form.mappings.length" class="w-full table-fixed text-left text-xs">
              <thead class="bg-muted text-muted-foreground">
                <tr>
                  <th class="px-3 py-2 font-medium">{{ t("tree.linkedServer.localLogin") }}</th>
                  <th class="w-20 px-3 py-2 text-center font-medium">{{ t("tree.linkedServer.impersonate") }}</th>
                  <th class="px-3 py-2 font-medium">{{ t("tree.linkedServer.remoteUser") }}</th>
                  <th class="px-3 py-2 font-medium">{{ t("tree.linkedServer.remotePassword") }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(mapping, index) in form.mappings" :key="index" class="border-t" data-mapping>
                  <td class="break-words px-3 py-2" :class="{ 'text-muted-foreground': !mapping.localLogin }">{{ mapping.localLogin || t("tree.linkedServer.loginUnreadable") }}</td>
                  <td class="px-3 py-2"><Check v-if="mapping.impersonate" class="mx-auto h-3.5 w-3.5" role="img" :aria-label="t('oracleSecurity.yes')" /></td>
                  <td class="break-words px-3 py-2">{{ mapping.remoteUser || "-" }}</td>
                  <td class="px-3 py-2 text-muted-foreground">{{ mapping.remoteUser ? t("tree.linkedServer.passwordUnreadable") : "-" }}</td>
                </tr>
              </tbody>
            </table>
            <p v-else-if="!unreadable?.mappings" class="px-3 py-2 text-xs text-muted-foreground" data-notice="no-mappings">{{ t("tree.linkedServer.noMappings") }}</p>
            <p v-if="unreadable?.mappings" class="px-3 py-2 text-xs text-amber-700 dark:text-amber-300" :class="{ 'border-t': form.mappings.length }" data-notice="mappings">{{ t("tree.linkedServer.mappingsUnreadable") }}</p>
          </div>
        </template>

        <SqlServerLinkedServerOtherLogins v-if="editable?.otherLogins" v-model="edited" :password-placeholder="passwordPlaceholder(linkedServerOtherLoginsPassword(base, edited))" />
        <template v-else>
          <p class="pt-2 font-medium">{{ t("tree.linkedServer.otherLogins") }}</p>
          <p v-if="unreadable?.otherLogins" class="rounded-md border px-3 py-2 text-xs text-amber-700 dark:text-amber-300" data-notice="other-logins">{{ t("tree.linkedServer.otherLoginsUnreadable") }}</p>
          <p v-else class="rounded-md border px-3 py-2 text-xs" :data-other-logins="form.otherLogins">{{ t(`tree.linkedServer.other.${form.otherLogins}`) }}</p>
          <SqlServerPropertyList v-if="specifiedLogin.length" :items="specifiedLogin" />
        </template>
      </template>
    </template>

    <template #options>
      <SqlServerLinkedServerOptions v-if="editable?.options && edited" v-model="edited" :invalid-timeout="problem === 'invalidTimeout'" />
      <template v-else-if="form">
        <p class="text-xs text-muted-foreground" data-notice="options-permission">{{ t("tree.linkedServer.needsPermission", { permission: "ALTER ANY LINKED SERVER" }) }}</p>
        <SqlServerPropertyList :items="options" />
        <p class="text-xs text-muted-foreground">{{ t("tree.linkedServer.timeoutHint") }}</p>
      </template>
    </template>
  </SqlServerCreateDialog>
</template>
