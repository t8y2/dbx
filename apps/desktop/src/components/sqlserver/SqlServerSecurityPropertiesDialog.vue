<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Key, ShieldCheck, UsersRound } from "@lucide/vue";
import SqlServerCreateDialog from "./SqlServerCreateDialog.vue";
import SqlServerLoginMappingsPanel from "./SqlServerLoginMappingsPanel.vue";
import SqlServerNameList from "./SqlServerNameList.vue";
import SqlServerPropertyList, { type SqlServerProperty } from "./SqlServerPropertyList.vue";
import SqlServerSecurablesPanel from "./SqlServerSecurablesPanel.vue";
import { getSqlServerSecurityDetail } from "@/lib/backend/api";
import { sqlServerSecurityGeneralProperties, sqlServerSecurityObjectOfKind, sqlServerSecurityPropertiesPages, sqlServerSecurityPropertiesScript, type SqlServerSecurityPropertiesPage } from "@/lib/sqlserver/sqlServerSecurityProperties";
import type { TreeNode } from "@/types/database";
import type { SqlServerSecurables, SqlServerSecurityDetail } from "@/types/sqlServerSecurity";

const props = defineProps<{ node: TreeNode }>();
const emit = defineEmits<{ script: [sql: string, title: string] }>();
const { t } = useI18n();

const open = ref(false);
const loading = ref(false);
const error = ref("");
const detail = ref<SqlServerSecurityDetail | null>(null);
/** Undefined while the permissions are still being read. */
const permissions = ref<SqlServerSecurables | null>();
let serial = 0;

const kind = computed(() => props.node.sqlServerSecurityKind);
const pageIds = computed(() => (kind.value ? sqlServerSecurityPropertiesPages(kind.value) : []));
const pages = computed(() => pageIds.value.map((id) => ({ id, label: pageLabel(id) })));
const title = computed(() => (kind.value ? t("sqlServerSecurity.propertiesTitle", { type: t(`sqlServerSecurity.create.objects.${sqlServerSecurityObjectOfKind(kind.value)}`), name: props.node.label }) : props.node.label));
const icon = computed(() => (kind.value === "logins" || kind.value === "users" ? UsersRound : kind.value === "credentials" ? Key : ShieldCheck));
const canScript = computed(() => !!detail.value && (!pageIds.value.includes("securables") || permissions.value !== undefined));
const nameLabel = computed(() => t(kind.value === "logins" ? "sqlServerSecurity.properties.login" : kind.value === "users" ? "sqlServerSecurity.create.userName" : "sqlServerSecurity.create.name"));
const general = computed<SqlServerProperty[]>(() => {
  if (!detail.value) return [];
  const properties = sqlServerSecurityGeneralProperties(detail.value).map(({ key, value }) => ({ key, label: t(`sqlServerSecurity.properties.${key}`), value: displayValue(value) }));
  return [{ key: "name", label: nameLabel.value, value: detail.value.name }, ...properties];
});
const status = computed<SqlServerProperty[]>(() => {
  const denied = flag("connect_denied");
  const login = { key: "disabled", label: t("sqlServerSecurity.properties.login"), value: t(flag("disabled") ? "sqlServerSecurity.properties.disabled" : "sqlServerSecurity.create.enabled") };
  if (denied === undefined) return [login];
  return [{ key: "connect_denied", label: t("sqlServerSecurity.properties.connect_denied"), value: t(denied ? "sqlServerSecurity.securables.deny" : "sqlServerSecurity.securables.grant") }, login];
});
// Everyone belongs to public, but the catalog lists no member rows for it.
const membersEmptyText = computed(() => (detail.value?.name === "public" ? t("sqlServerSecurity.publicMembers") : undefined));

function pageLabel(id: SqlServerSecurityPropertiesPage): string {
  if (id === "securables") return t("sqlServerSecurity.securables.title");
  if (id === "members") return t("sqlServerSecurity.members");
  if (id !== "memberOf") return t(`sqlServerSecurity.create.pages.${id}`);
  return kind.value === "logins" ? t("sqlServerSecurity.kinds.server_roles") : t("sqlServerSecurity.memberOf");
}

function flag(key: string): boolean | undefined {
  const value = detail.value?.properties.find((property) => property.key === key)?.value;
  return typeof value === "boolean" ? value : undefined;
}

function displayValue(value: string | boolean): string {
  if (typeof value === "string") return value;
  return t(value ? "sqlServerSecurity.yes" : "sqlServerSecurity.no");
}

function updateOpen(value: boolean) {
  open.value = value;
  if (!value) serial++;
}

async function show() {
  const { connectionId, database, label } = props.node;
  if (!connectionId || !kind.value) return;
  const request = ++serial;
  open.value = true;
  loading.value = true;
  error.value = "";
  detail.value = null;
  permissions.value = undefined;
  try {
    const result = await getSqlServerSecurityDetail(connectionId, kind.value, label, database);
    if (request === serial) detail.value = result;
  } catch (cause) {
    if (request === serial) error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (request === serial) loading.value = false;
  }
}

function openScript() {
  if (!detail.value) return;
  emit("script", sqlServerSecurityPropertiesScript(detail.value, permissions.value ?? null), title.value);
  updateOpen(false);
}

onBeforeUnmount(() => {
  serial++;
});

defineExpose({ show });
</script>

<template>
  <SqlServerCreateDialog :open="open" :title="title" :icon="icon" :icon-class="kind === 'credentials' ? 'text-amber-500' : 'text-teal-500'" :pages="pages" :can-submit="canScript" :loading="loading" :error="error" read-only @update:open="updateOpen" @script="openScript">
    <template #general>
      <SqlServerPropertyList v-if="detail" :items="general" />
    </template>

    <template #ownedSchemas>
      <SqlServerNameList v-if="detail" :names="detail.owned_schemas ?? []" :label="pageLabel('ownedSchemas')" data-list="ownedSchemas" />
    </template>

    <template #members>
      <SqlServerNameList v-if="detail" :names="detail.members ?? []" :label="pageLabel('members')" :empty-text="membersEmptyText" data-list="members" />
    </template>

    <template #memberOf>
      <SqlServerNameList v-if="detail" :names="detail.member_of ?? []" :label="pageLabel('memberOf')" data-list="memberOf" />
    </template>

    <!-- These wait for the details, because all three share one metadata connection. -->
    <template #securables>
      <SqlServerSecurablesPanel v-if="detail && node.connectionId" :connection-id="node.connectionId" :database="node.database" :kind="detail.kind" :name="detail.name" @loaded="permissions = $event" />
    </template>

    <template #mappings>
      <SqlServerLoginMappingsPanel v-if="detail && node.connectionId" :connection-id="node.connectionId" :login="detail.name" />
    </template>

    <template #status>
      <SqlServerPropertyList v-if="detail" :items="status" />
    </template>
  </SqlServerCreateDialog>
</template>
