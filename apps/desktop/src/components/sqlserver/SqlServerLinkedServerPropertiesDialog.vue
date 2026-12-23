<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Check, Server } from "@lucide/vue";
import { translateBackendError } from "@/i18n/backend-errors";
import * as api from "@/lib/backend/api";
import { formatSqlServerCreateScript } from "@/lib/sqlserver/sqlServerCreateScript";
import { buildLinkedServerScript, linkedServerPropertiesForm, linkedServerSecrets, type LinkedServerProperties } from "@/lib/sqlserver/sqlServerLinkedServerScript";
import { useQueryStore } from "@/stores/queryStore";
import SqlServerCreateDialog from "./SqlServerCreateDialog.vue";
import SqlServerPropertyList, { type SqlServerProperty } from "./SqlServerPropertyList.vue";

const props = defineProps<{ connectionId: string; server: string }>();
const open = defineModel<boolean>("open", { required: true });

const { t } = useI18n();
const queryStore = useQueryStore();

const properties = ref<LinkedServerProperties | null>(null);
const loading = ref(false);
const error = ref("");
let session = 0;

const title = computed(() => `${t("tree.linkedServer.propertiesTitle")} - ${props.server}`);
const pages = computed(() => (["general", "security", "options"] as const).map((id) => ({ id, label: t(`tree.linkedServer.${id}`) })));
const form = computed(() => properties.value?.form);
const unreadable = computed(() => properties.value?.unreadable);
// A script would silently leave out what cannot be read.
const incomplete = computed(() => !!unreadable.value && Object.values(unreadable.value).some(Boolean));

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
  const flags = (["dataAccess", "rpc", "rpcOut", "promoteRpcTransactions", "collationCompatible", "useRemoteCollation"] as const).map((key) => ({ key, value: t(current[key] ? "oracleSecurity.yes" : "oracleSecurity.no") }));
  const values = (["collationName", "connectTimeout", "queryTimeout"] as const).map((key) => ({ key, value: String(current[key]) }));
  return [...flags, ...values].map((item) => ({ ...item, label: t(`tree.linkedServer.${item.key}`) }));
});

watch(
  () => [open.value, props.connectionId, props.server] as const,
  ([isOpen, connectionId, server]) => {
    session++;
    properties.value = null;
    error.value = "";
    loading.value = false;
    if (isOpen) void load(session, connectionId, server);
  },
  { immediate: true },
);

async function load(current: number, connectionId: string, server: string) {
  loading.value = true;
  try {
    const result = await api.getSqlServerLinkedServerProperties(connectionId, server);
    if (current !== session) return;
    if (result) properties.value = linkedServerPropertiesForm(result);
    else error.value = t("tree.linkedServer.notFound");
  } catch (cause) {
    if (current === session) error.value = translateBackendError(t, cause);
  } finally {
    if (current === session) loading.value = false;
  }
}

function openScript() {
  if (!form.value) return;
  queryStore.createTab(props.connectionId, "master", title.value, "query", undefined, formatSqlServerCreateScript(buildLinkedServerScript(form.value, true)), undefined, { forceNew: true });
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
    :can-submit="!!form && !incomplete"
    :loading="loading"
    :error="error"
    :hint="incomplete ? t('tree.linkedServer.scriptIncomplete') : undefined"
    :has-secrets="!!form && linkedServerSecrets(form).length > 0"
    read-only
    @script="openScript"
  >
    <template #general>
      <SqlServerPropertyList v-if="form" :items="general" />
    </template>

    <template #security>
      <template v-if="form">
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

        <p class="pt-2 font-medium">{{ t("tree.linkedServer.otherLogins") }}</p>
        <p v-if="unreadable?.otherLogins" class="rounded-md border px-3 py-2 text-xs text-amber-700 dark:text-amber-300" data-notice="other-logins">{{ t("tree.linkedServer.otherLoginsUnreadable") }}</p>
        <p v-else class="rounded-md border px-3 py-2 text-xs" :data-other-logins="form.otherLogins">{{ t(`tree.linkedServer.other.${form.otherLogins}`) }}</p>
        <SqlServerPropertyList v-if="specifiedLogin.length" :items="specifiedLogin" />
      </template>
    </template>

    <template #options>
      <template v-if="form">
        <SqlServerPropertyList :items="options" />
        <p class="text-xs text-muted-foreground">{{ t("tree.linkedServer.timeoutHint") }}</p>
      </template>
    </template>
  </SqlServerCreateDialog>
</template>
