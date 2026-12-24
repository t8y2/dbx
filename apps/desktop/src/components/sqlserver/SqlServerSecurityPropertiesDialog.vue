<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Key, ShieldCheck, UsersRound } from "@lucide/vue";
import SqlServerCreateDialog from "./SqlServerCreateDialog.vue";
import SqlServerFormRow from "./SqlServerFormRow.vue";
import SqlServerLoginMappingsPanel from "./SqlServerLoginMappingsPanel.vue";
import SqlServerNameChecklist from "./SqlServerNameChecklist.vue";
import SqlServerNameList from "./SqlServerNameList.vue";
import SqlServerPropertyList, { type SqlServerProperty } from "./SqlServerPropertyList.vue";
import SqlServerSecurablesPanel from "./SqlServerSecurablesPanel.vue";
import DangerConfirmDialog from "@/components/editor/DangerConfirmDialog.vue";
import PasswordInput from "@/components/ui/PasswordInput.vue";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { getSqlServerSecurityDetail } from "@/lib/backend/api";
import { sqlServerSecurityGeneralProperties, sqlServerSecurityObjectOfKind, sqlServerSecurityPropertiesPages, sqlServerSecurityPropertiesScript, type SqlServerSecurityPropertiesPage } from "@/lib/sqlserver/sqlServerSecurityProperties";
import { executeSqlServerCreate } from "@/lib/sqlserver/executeSqlServerCreate";
import { formatSqlServerCreateScript } from "@/lib/sqlserver/sqlServerCreateScript";
import { emptySqlServerSecurityCandidates, loadSqlServerSecurityCandidates } from "@/lib/sqlserver/sqlServerSecurityCandidates";
import { applySqlServerPasswordPolicy, isBeforeSqlServer2012, isServerSecurityObject, sqlServerPlatformSupports } from "@/lib/sqlserver/sqlServerSecurityCreate";
import {
  buildSqlServerSecurityChanges,
  parseSqlServerStepError,
  sqlServerSecurityChangedFolders,
  sqlServerSecurityChangeRisks,
  sqlServerSecurityChangeScript,
  sqlServerSecurityEditForm,
  type SqlServerMappingChange,
  type SqlServerPermissionChange,
  type SqlServerSecurityChanges,
} from "@/lib/sqlserver/sqlServerSecurityEdit";
import type { ConnectionConfig, TreeNode } from "@/types/database";
import type { SqlServerSecurables, SqlServerSecurityDetail, SqlServerSecurityEdit } from "@/types/sqlServerSecurity";

const props = defineProps<{ node: TreeNode; connection: ConnectionConfig }>();
const emit = defineEmits<{ script: [sql: string, title: string]; saved: [name: string, folders: string[]] }>();
const { t } = useI18n();

const open = ref(false);
const loading = ref(false);
const error = ref("");
const detail = ref<SqlServerSecurityDetail | null>(null);
/** Undefined while the permissions are still being read. */
const permissions = ref<SqlServerSecurables | null>();
const EMPTY_FORM = sqlServerSecurityEditForm({ kind: "logins", name: "", properties: [], ddl: "" });
/** The state on the server and what the user makes of it. */
const before = ref(EMPTY_FORM);
const form = reactive({ ...EMPTY_FORM });
const candidates = ref(emptySqlServerSecurityCandidates());
/** False until the lists and the server version are known. */
const ready = ref(false);
const mappingsEditable = ref(false);
const mappingChanges = ref<SqlServerMappingChange[]>([]);
const permissionChanges = ref<SqlServerPermissionChange[]>([]);
const mappingsPanel = ref<InstanceType<typeof SqlServerLoginMappingsPanel> | null>(null);
const submitting = ref(false);
const confirming = ref(false);
let serial = 0;

const kind = computed(() => props.node.sqlServerSecurityKind);
const pageIds = computed(() => (kind.value ? sqlServerSecurityPropertiesPages(kind.value) : []));
const pages = computed(() => pageIds.value.map((id) => ({ id, label: pageLabel(id), fill: id === "mappings" || id === "securables" })));
const title = computed(() => (kind.value ? t("sqlServerSecurity.propertiesTitle", { type: t(`sqlServerSecurity.create.objects.${sqlServerSecurityObjectOfKind(kind.value)}`), name: props.node.label }) : props.node.label));
const icon = computed(() => (kind.value === "logins" || kind.value === "users" ? UsersRound : kind.value === "credentials" ? Key : ShieldCheck));
const object = computed(() => (kind.value ? sqlServerSecurityObjectOfKind(kind.value) : null));
const serverLevel = computed(() => !!object.value && isServerSecurityObject(object.value));
const database = computed(() => (serverLevel.value ? "master" : (props.node.database ?? "")));
const editable = computed(() => new Set<SqlServerSecurityEdit>(object.value && sqlServerPlatformSupports(object.value, candidates.value.platform) ? (detail.value?.editable ?? []) : []));
const readOnly = computed(() => ![...editable.value].some((edit) => edit !== "mappings" || mappingsEditable.value));
const legacy = computed(() => isBeforeSqlServer2012(candidates.value.platform));
const changes = computed<SqlServerSecurityChanges | null>(() => (detail.value ? { kind: detail.value.kind, name: detail.value.name, before: before.value, after: { ...form }, mappings: mappingChanges.value, permissions: permissionChanges.value } : null));
const maskedStatements = computed(() => (changes.value ? buildSqlServerSecurityChanges(changes.value, legacy.value, true) : []));
const risks = computed(() => (changes.value ? sqlServerSecurityChangeRisks(changes.value) : { removal: false, ownership: false }));
const passwordMismatch = computed(() => form.password !== form.confirmPassword);
const canSubmit = computed(() => ready.value && !loading.value && maskedStatements.value.length > 0 && !passwordMismatch.value && mappingChanges.value.every((change) => !change.after || !!change.after.user.trim()));
const confirmMessage = computed(() => [risks.value.removal && t("sqlServerSecurity.edit.confirmRemoval"), risks.value.ownership && t("sqlServerSecurity.edit.confirmOwnership")].filter(Boolean).join("\n"));
const canScript = computed(() => !!detail.value && (!pageIds.value.includes("securables") || permissions.value !== undefined));
const nameLabel = computed(() => t(kind.value === "logins" ? "sqlServerSecurity.properties.login" : kind.value === "users" ? "sqlServerSecurity.create.userName" : "sqlServerSecurity.create.name"));
const general = computed<SqlServerProperty[]>(() => {
  if (!detail.value) return [];
  const editedHere = new Set<string>(["default_database", "default_language", "default_schema", "login", "owner"].filter((key) => editable.value.has(key as SqlServerSecurityEdit)));
  if (editable.value.has("password")) ["password_policy", "password_expiration"].forEach((key) => editedHere.add(key));
  const properties = sqlServerSecurityGeneralProperties(detail.value)
    .filter(({ key }) => !editedHere.has(key))
    .map(({ key, value }) => ({ key, label: t(`sqlServerSecurity.properties.${key}`), value: displayValue(value) }));
  return [{ key: "name", label: nameLabel.value, value: detail.value.name }, ...properties];
});
const status = computed<SqlServerProperty[]>(() => {
  const denied = flag("connect_denied");
  const login = { key: "disabled", label: t("sqlServerSecurity.properties.login"), value: t(flag("disabled") ? "sqlServerSecurity.properties.disabled" : "sqlServerSecurity.create.enabled") };
  const rows = editable.value.has("disabled") ? [] : [login];
  if (denied === undefined || editable.value.has("connect")) return rows;
  return [{ key: "connect_denied", label: t("sqlServerSecurity.properties.connect_denied"), value: t(denied ? "sqlServerSecurity.securables.deny" : "sqlServerSecurity.securables.grant") }, ...rows];
});
// Everyone belongs to public, but the catalog lists no member rows for it.
const membersEmptyText = computed(() => (detail.value?.name === "public" ? t("sqlServerSecurity.publicMembers") : undefined));

const principals = computed(() => (serverLevel.value ? [...candidates.value.logins, ...candidates.value.serverRoles] : [...candidates.value.users, ...candidates.value.databaseRoles]));
/** What is set comes first, so it is visible without scrolling. */
const options = computed(() => {
  const list = (current: string[], all: string[]) => [...new Set([...current, ...all.filter((name) => name !== detail.value?.name)])];
  return {
    members: list(before.value.members, principals.value),
    memberOf: list(before.value.memberOf, serverLevel.value ? candidates.value.serverRoles : candidates.value.databaseRoles),
    ownedSchemas: list(before.value.ownedSchemas, candidates.value.schemas),
    owners: principals.value.filter((name) => name !== detail.value?.name),
  };
});
const selectText = computed(() => ({ searchPlaceholder: t("sqlServerSecurity.create.filter"), emptyText: t("sqlServerSecurity.create.noNames"), placeholder: "", allowCustom: true, triggerClass: "h-8 w-full justify-between text-xs font-normal", itemClass: "text-xs" }));

watch(
  () => [form.enforcePolicy, form.enforceExpiration, form.password],
  () => {
    applySqlServerPasswordPolicy(form);
    if (!form.password) form.mustChange = false;
  },
);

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

function clearPasswords() {
  form.password = "";
  form.confirmPassword = "";
}

function updateOpen(value: boolean) {
  open.value = value;
  if (!value) {
    serial++;
    confirming.value = false;
    clearPasswords();
  }
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

async function show() {
  const { connectionId, label } = props.node;
  if (!connectionId || !kind.value || !object.value) return;
  const request = ++serial;
  open.value = true;
  loading.value = true;
  submitting.value = false;
  error.value = "";
  detail.value = null;
  permissions.value = undefined;
  ready.value = false;
  mappingsEditable.value = false;
  mappingChanges.value = [];
  permissionChanges.value = [];
  candidates.value = emptySqlServerSecurityCandidates();
  try {
    const result = await getSqlServerSecurityDetail(connectionId, kind.value, label, props.node.database);
    if (request !== serial) return;
    before.value = sqlServerSecurityEditForm(result);
    Object.assign(form, sqlServerSecurityEditForm(result));
    detail.value = result;
  } catch (cause) {
    if (request === serial) error.value = messageOf(cause);
  } finally {
    if (request === serial) loading.value = false;
  }
  if (request !== serial || !detail.value?.editable?.length) return;
  const loaded = await loadSqlServerSecurityCandidates(connectionId, object.value, database.value);
  if (request !== serial) return;
  candidates.value = loaded;
  ready.value = true;
}

function openScript() {
  if (!detail.value) return;
  // While something can be changed the script holds the changes, otherwise the object as it is.
  const sql = readOnly.value ? sqlServerSecurityPropertiesScript(detail.value, permissions.value ?? null) : formatSqlServerCreateScript({ statements: maskedStatements.value });
  emit("script", sql, title.value);
  updateOpen(false);
}

function submit() {
  if (submitting.value || !canSubmit.value) return;
  if (risks.value.removal || risks.value.ownership) confirming.value = true;
  else void execute();
}

async function execute() {
  const applied = changes.value;
  if (submitting.value || !canSubmit.value || !applied) return;
  const request = serial;
  const masked = [...maskedStatements.value];
  submitting.value = true;
  error.value = "";
  try {
    const done = await executeSqlServerCreate({
      connection: props.connection,
      database: database.value,
      buildScript: (maskSecrets) => sqlServerSecurityChangeScript(buildSqlServerSecurityChanges(applied, legacy.value, maskSecrets), legacy.value, maskSecrets),
      secrets: applied.after.password ? [applied.after.password] : [],
      source: title.value,
      scope: serverLevel.value ? "connection" : "database",
    });
    if (!done) return;
    emit("saved", applied.name, sqlServerSecurityChangedFolders(props.connection.id, props.node.database, applied));
    if (request === serial) await show();
  } catch (cause) {
    if (request === serial) await keepAfterFailure(messageOf(cause), masked, applied);
  } finally {
    if (request === serial || !open.value) submitting.value = false;
  }
}

/** Without a transaction the first statements may be in effect. They are listed, and only the rest stays to be done. */
async function keepAfterFailure(text: string, masked: string[], applied: SqlServerSecurityChanges) {
  const failure = parseSqlServerStepError(text);
  error.value = failure.message;
  if (!failure.completed) return;
  error.value = `${failure.message}\n\n${t("sqlServerSecurity.edit.partial")}\n${masked.slice(0, failure.completed).join("\n")}`;
  // The password belongs to the first statement.
  clearPasswords();
  emit("saved", "", sqlServerSecurityChangedFolders(props.connection.id, props.node.database, applied));
  const request = serial;
  try {
    const current = await getSqlServerSecurityDetail(props.connection.id, applied.kind, applied.name, props.node.database);
    if (request === serial) before.value = sqlServerSecurityEditForm(current);
  } catch {
    // The list of finished statements above still tells what happened.
  }
  await mappingsPanel.value?.reload();
}

onBeforeUnmount(() => {
  serial++;
  clearPasswords();
});

defineExpose({ show });
</script>

<template>
  <SqlServerCreateDialog
    :open="open"
    :title="title"
    :icon="icon"
    :icon-class="kind === 'credentials' ? 'text-amber-500' : 'text-teal-500'"
    :pages="pages"
    :can-submit="readOnly ? canScript : canSubmit"
    :submitting="submitting"
    :loading="loading"
    :error="error"
    :has-secrets="!!form.password"
    :read-only="readOnly"
    @update:open="updateOpen"
    @submit="submit"
    @script="openScript"
  >
    <template #general>
      <template v-if="detail">
        <p v-if="candidates.incomplete" role="status" class="text-xs text-muted-foreground">{{ t("sqlServerSecurity.create.incomplete") }}</p>
        <SqlServerPropertyList :items="general" :plain="!!editable.size" />

        <template v-if="editable.has('password')">
          <p v-if="detail.current" role="status" class="text-xs text-muted-foreground" data-current-login>{{ t("sqlServerSecurity.edit.currentLogin") }}</p>
          <SqlServerFormRow :label="t('sqlServerSecurity.edit.newPassword')" for="sqlserver-security-new-password">
            <PasswordInput id="sqlserver-security-new-password" v-model="form.password" input-class="w-full" autocomplete="new-password" />
          </SqlServerFormRow>
          <SqlServerFormRow :label="t('sqlServerSecurity.create.confirmPassword')" for="sqlserver-security-confirm-new" top>
            <PasswordInput id="sqlserver-security-confirm-new" v-model="form.confirmPassword" input-class="w-full" autocomplete="new-password" />
            <p v-if="passwordMismatch && form.confirmPassword" class="mt-1 text-xs text-destructive">{{ t("sqlServerSecurity.create.passwordMismatch") }}</p>
          </SqlServerFormRow>
          <SqlServerFormRow>
            <div class="space-y-2">
              <label class="flex items-center gap-2"><input v-model="form.enforcePolicy" type="checkbox" class="h-3.5 w-3.5 shrink-0 accent-primary" data-field="policy" />{{ t("sqlServerSecurity.properties.password_policy") }}</label>
              <label class="flex items-center gap-2 has-disabled:opacity-50"
                ><input v-model="form.enforceExpiration" type="checkbox" class="h-3.5 w-3.5 shrink-0 accent-primary" data-field="expiration" :disabled="!form.enforcePolicy" />{{ t("sqlServerSecurity.properties.password_expiration") }}</label
              >
              <label class="flex items-center gap-2 has-disabled:opacity-50"
                ><input v-model="form.mustChange" type="checkbox" class="h-3.5 w-3.5 shrink-0 accent-primary" data-field="must-change" :disabled="!form.enforceExpiration || !form.password" />{{ t("sqlServerSecurity.create.mustChange") }}</label
              >
            </div>
          </SqlServerFormRow>
        </template>
        <SqlServerFormRow v-if="editable.has('default_database')" :label="t('sqlServerSecurity.properties.default_database')">
          <SearchableSelect v-model="form.defaultDatabase" v-bind="selectText" :options="candidates.databases" data-field="default-database" />
        </SqlServerFormRow>
        <SqlServerFormRow v-if="editable.has('default_language')" :label="t('sqlServerSecurity.properties.default_language')">
          <SearchableSelect v-model="form.defaultLanguage" v-bind="selectText" :options="candidates.languages" data-field="default-language" />
        </SqlServerFormRow>
        <SqlServerFormRow v-if="editable.has('login')" :label="t('sqlServerSecurity.properties.login')">
          <SearchableSelect v-model="form.login" v-bind="selectText" :options="candidates.sqlLogins" data-field="login" />
        </SqlServerFormRow>
        <SqlServerFormRow v-if="editable.has('default_schema')" :label="t('sqlServerSecurity.properties.default_schema')">
          <SearchableSelect v-model="form.defaultSchema" v-bind="selectText" :options="candidates.schemas" :clearable="!before.defaultSchema" data-field="default-schema" />
        </SqlServerFormRow>
        <SqlServerFormRow v-if="editable.has('owner')" :label="t('sqlServerSecurity.properties.owner')">
          <SearchableSelect v-model="form.owner" v-bind="selectText" :options="options.owners" data-field="owner" />
        </SqlServerFormRow>
      </template>
    </template>

    <template #ownedSchemas>
      <template v-if="detail && editable.has('owned_schemas')">
        <p class="text-xs text-muted-foreground">{{ t("sqlServerSecurity.edit.ownedSchemas") }}</p>
        <SqlServerNameChecklist v-model="form.ownedSchemas" :options="options.ownedSchemas" :locked="before.ownedSchemas" :label="pageLabel('ownedSchemas')" data-list="ownedSchemas" />
      </template>
      <SqlServerNameList v-else-if="detail" :names="detail.owned_schemas ?? []" :label="pageLabel('ownedSchemas')" data-list="ownedSchemas" />
    </template>

    <template #members>
      <SqlServerNameChecklist v-if="detail && editable.has('members')" v-model="form.members" :options="options.members" :label="pageLabel('members')" data-list="members" />
      <SqlServerNameList v-else-if="detail" :names="detail.members ?? []" :label="pageLabel('members')" :empty-text="membersEmptyText" data-list="members" />
    </template>

    <template #memberOf>
      <SqlServerNameChecklist v-if="detail && editable.has('member_of')" v-model="form.memberOf" :options="options.memberOf" :label="pageLabel('memberOf')" data-list="memberOf" />
      <SqlServerNameList v-else-if="detail" :names="detail.member_of ?? []" :label="pageLabel('memberOf')" data-list="memberOf" />
    </template>

    <!-- These wait for the details, because all three share one metadata connection. -->
    <template #securables>
      <SqlServerSecurablesPanel v-if="detail && node.connectionId" :connection-id="node.connectionId" :database="node.database" :kind="detail.kind" :name="detail.name" :editable="editable.has('permissions')" @loaded="permissions = $event" @change="permissionChanges = $event" />
    </template>

    <template #mappings>
      <SqlServerLoginMappingsPanel
        v-if="detail && node.connectionId"
        ref="mappingsPanel"
        :connection-id="node.connectionId"
        :login="detail.name"
        :editable="editable.has('mappings')"
        :sysadmin="before.memberOf.includes('sysadmin')"
        @loaded="mappingsEditable = $event"
        @change="mappingChanges = $event"
      />
    </template>

    <template #status>
      <template v-if="detail">
        <SqlServerPropertyList v-if="status.length" :items="status" />
        <!-- The titles are above the choices, because they are too long for the label column. -->
        <div v-if="editable.has('connect')" class="space-y-1">
          <p class="font-medium">{{ t("sqlServerSecurity.properties.connect_denied") }}</p>
          <div class="flex min-h-8 items-center gap-5" role="radiogroup" :aria-label="t('sqlServerSecurity.properties.connect_denied')">
            <label v-for="value in ['grant', 'deny'] as const" :key="value" class="flex items-center gap-2"><input v-model="form.connect" type="radio" :value="value" class="h-3.5 w-3.5 shrink-0 accent-primary" :data-connect="value" />{{ t(`sqlServerSecurity.securables.${value}`) }}</label>
          </div>
        </div>
        <div v-if="editable.has('disabled')" class="space-y-1">
          <p class="font-medium">{{ t("sqlServerSecurity.properties.login") }}</p>
          <div class="flex min-h-8 items-center gap-5" role="radiogroup" :aria-label="t('sqlServerSecurity.properties.login')">
            <label class="flex items-center gap-2"><input v-model="form.disabled" type="radio" :value="false" class="h-3.5 w-3.5 shrink-0 accent-primary" data-disabled="false" />{{ t("sqlServerSecurity.create.enabled") }}</label>
            <label class="flex items-center gap-2"><input v-model="form.disabled" type="radio" :value="true" class="h-3.5 w-3.5 shrink-0 accent-primary" data-disabled="true" />{{ t("sqlServerSecurity.properties.disabled") }}</label>
          </div>
        </div>
      </template>
    </template>
  </SqlServerCreateDialog>
  <DangerConfirmDialog v-model:open="confirming" :title="t('sqlServerSecurity.edit.confirmTitle')" :message="confirmMessage" :sql="formatSqlServerCreateScript({ statements: maskedStatements })" :confirm-label="t('common.confirm')" initial-focus="cancel" @confirm="execute" />
</template>
