<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import SqlServerCreateDialog from "./SqlServerCreateDialog.vue";
import SqlServerNameChecklist from "./SqlServerNameChecklist.vue";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import PasswordInput from "@/components/ui/PasswordInput.vue";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { executeSqlServerCreate } from "@/lib/sqlserver/executeSqlServerCreate";
import { formatSqlServerCreateScript } from "@/lib/sqlserver/sqlServerCreateScript";
import { emptySqlServerSecurityCandidates, loadSqlServerDatabaseCandidates, loadSqlServerSecurityCandidates, type SqlServerDatabaseCandidates } from "@/lib/sqlserver/sqlServerSecurityCandidates";
import {
  applySqlServerPasswordPolicy,
  buildSqlServerSecurityScript,
  canCreateSqlServerSecurityObject,
  emptySqlServerSecurityForm,
  isServerSecurityObject,
  sqlServerPasswordMismatch,
  sqlServerPlatformSupports,
  sqlServerSecurityPages,
  sqlServerSecurityUsesPassword,
  sqlServerUserTypes,
  type SqlServerSecurityObject,
} from "@/lib/sqlserver/sqlServerSecurityCreate";
import type { ConnectionConfig } from "@/types/database";

const props = defineProps<{ connection: ConnectionConfig; database?: string; object: SqlServerSecurityObject }>();
const emit = defineEmits<{ created: [name: string]; script: [sql: string, database: string] }>();

const { t } = useI18n();
const open = ref(false);
const submitting = ref(false);
const error = ref("");
const form = reactive(emptySqlServerSecurityForm());
const candidates = ref(emptySqlServerSecurityCandidates());
const mappingCandidates = reactive<Record<string, SqlServerDatabaseCandidates>>({});
const mappedDatabase = ref("");
let serial = 0;

const serverLevel = computed(() => isServerSecurityObject(props.object));
// Server objects do not depend on a database; master is open to every login.
const database = computed(() => (serverLevel.value ? "master" : (props.database ?? "")));
const title = computed(() => t(`sqlServerSecurity.create.actions.${props.object}`));
const target = computed(() => (serverLevel.value ? props.connection.name : `${props.connection.name} / ${props.database}`));
const pages = computed(() => sqlServerSecurityPages(props.object).map((id) => ({ id, label: pageLabel(id) })));
const usesPassword = computed(() => sqlServerSecurityUsesPassword(props.object, form));
const showsPassword = computed(() => usesPassword.value || props.object === "credential");
const passwordMismatch = computed(() => sqlServerPasswordMismatch(props.object, form));
const supported = computed(() => sqlServerPlatformSupports(props.object, candidates.value.platform));
const canSubmit = computed(() => supported.value && canCreateSqlServerSecurityObject(props.object, form));
const userTypes = computed(() => sqlServerUserTypes(candidates.value.platform));
const activeMapping = computed(() => form.mappings.find((mapping) => mapping.database === mappedDatabase.value));
const incomplete = computed(() => candidates.value.incomplete || (!!activeMapping.value && !!mappingCandidates[mappedDatabase.value]?.incomplete));
const ownerOptions = computed(() => (props.object === "server_role" ? [...candidates.value.logins, ...candidates.value.serverRoles] : [...candidates.value.users, ...candidates.value.databaseRoles]));
const nameLabel = computed(() => t(props.object === "login" ? "sqlServerSecurity.properties.login" : props.object === "user" ? "sqlServerSecurity.create.userName" : "sqlServerSecurity.create.name"));
const userLoginOptions = computed(() => (form.userType === "windows" ? candidates.value.windowsLogins : candidates.value.logins));

watch(
  () => [form.enforcePolicy, form.enforceExpiration],
  () => applySqlServerPasswordPolicy(form),
);

function pageLabel(id: string): string {
  if (id === "members") return t("sqlServerSecurity.members");
  if (id !== "memberOf") return t(`sqlServerSecurity.create.pages.${id}`);
  return props.object === "login" ? t("sqlServerSecurity.kinds.server_roles") : t("sqlServerSecurity.memberOf");
}

function clearPasswords() {
  form.password = "";
  form.confirmPassword = "";
}

function updateOpen(value: boolean) {
  open.value = value;
  if (!value) {
    serial++;
    clearPasswords();
  }
}

async function show() {
  const request = ++serial;
  Object.assign(form, emptySqlServerSecurityForm());
  candidates.value = emptySqlServerSecurityCandidates();
  for (const key of Object.keys(mappingCandidates)) delete mappingCandidates[key];
  mappedDatabase.value = "";
  error.value = "";
  submitting.value = false;
  open.value = true;
  const loaded = await loadSqlServerSecurityCandidates(props.connection.id, props.object, database.value);
  if (request === serial) candidates.value = loaded;
}

function updateMappedDatabases(databases: string[]) {
  const added = databases.find((name) => !form.mappings.some((mapping) => mapping.database === name));
  form.mappings = databases.map((name) => form.mappings.find((mapping) => mapping.database === name) ?? { database: name, user: form.name.trim(), defaultSchema: "", roles: [] });
  if (added) void selectDatabase(added);
  else if (!databases.includes(mappedDatabase.value)) void selectDatabase(databases[0] ?? "");
}

async function selectDatabase(name: string) {
  mappedDatabase.value = name;
  if (mappingCandidates[name] || !form.mappings.some((mapping) => mapping.database === name)) return;
  const request = serial;
  const loaded = await loadSqlServerDatabaseCandidates(props.connection.id, name);
  if (request === serial) mappingCandidates[name] = loaded;
}

function buildScript(maskSecrets: boolean) {
  return buildSqlServerSecurityScript(props.object, form, candidates.value.platform, maskSecrets);
}

function openScript() {
  emit("script", formatSqlServerCreateScript(buildScript(true)), database.value);
  updateOpen(false);
}

async function submit() {
  if (submitting.value || !canSubmit.value) return;
  const request = serial;
  const name = form.name.trim();
  submitting.value = true;
  error.value = "";
  try {
    const created = await executeSqlServerCreate({
      connection: props.connection,
      database: database.value,
      buildScript,
      secrets: usesPassword.value ? [form.password] : [],
      source: title.value,
      scope: serverLevel.value ? "connection" : "database",
    });
    if (!created) return;
    emit("created", name);
    if (request === serial) updateOpen(false);
  } catch (cause) {
    if (request === serial) error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (request === serial || !open.value) submitting.value = false;
  }
}

onBeforeUnmount(() => {
  serial++;
  clearPasswords();
});

defineExpose({ show });

const selectText = computed(() => ({
  searchPlaceholder: t("sqlServerSecurity.create.filter"),
  emptyText: t("sqlServerSecurity.create.noNames"),
  allowCustom: true,
  triggerClass: "h-9 w-full justify-between font-normal",
}));
</script>

<template>
  <SqlServerCreateDialog :open="open" :title="title" :target="target" :pages="pages" :can-submit="canSubmit" :submitting="submitting" :error="error" :has-secrets="usesPassword" @update:open="updateOpen" @submit="submit" @script="openScript">
    <template #general>
      <p v-if="!supported" role="status" class="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">{{ t("sqlServerSecurity.notices.unsupported") }}</p>
      <p v-else-if="incomplete" role="status" class="text-xs text-muted-foreground">{{ t("sqlServerSecurity.create.incomplete") }}</p>

      <div v-if="object === 'user'" class="space-y-1.5">
        <Label for="sqlserver-security-user-type">{{ t("sqlServerSecurity.create.userType") }}</Label>
        <select id="sqlserver-security-user-type" v-model="form.userType" class="h-9 w-full rounded-md border bg-background px-3 text-sm">
          <option v-for="type in userTypes" :key="type" :value="type">{{ t(`sqlServerSecurity.create.userTypes.${type}`) }}</option>
        </select>
      </div>

      <div class="space-y-1.5">
        <Label for="sqlserver-security-name">{{ nameLabel }}</Label>
        <Input id="sqlserver-security-name" v-model="form.name" maxlength="128" autocomplete="off" />
      </div>

      <template v-if="object === 'login'">
        <div class="flex gap-6 text-sm" role="radiogroup" :aria-label="t('sqlServerSecurity.create.authentication')">
          <label class="flex items-center gap-2"><input v-model="form.authentication" type="radio" value="windows" class="accent-primary" />{{ t("sqlServerSecurity.create.windowsAuthentication") }}</label>
          <label class="flex items-center gap-2"><input v-model="form.authentication" type="radio" value="sql" class="accent-primary" />{{ t("sqlServerSecurity.create.sqlAuthentication") }}</label>
        </div>
      </template>

      <div v-if="object === 'user' && (form.userType === 'login' || form.userType === 'windows')" class="space-y-1.5">
        <Label>{{ t("sqlServerSecurity.properties.login") }}</Label>
        <SearchableSelect v-model="form.login" v-bind="selectText" :options="userLoginOptions" placeholder="" :clearable="form.userType === 'windows'" data-field="login" />
      </div>

      <div v-if="object === 'credential'" class="space-y-1.5">
        <Label for="sqlserver-security-identity">{{ t("sqlServerSecurity.properties.identity") }}</Label>
        <Input id="sqlserver-security-identity" v-model="form.identity" autocomplete="off" />
      </div>

      <template v-if="showsPassword">
        <div class="space-y-1.5">
          <Label for="sqlserver-security-password">{{ t("sqlServerSecurity.create.password") }}</Label>
          <PasswordInput id="sqlserver-security-password" v-model="form.password" autocomplete="new-password" />
        </div>
        <div class="space-y-1.5">
          <Label for="sqlserver-security-confirm">{{ t("sqlServerSecurity.create.confirmPassword") }}</Label>
          <PasswordInput id="sqlserver-security-confirm" v-model="form.confirmPassword" autocomplete="new-password" />
          <p v-if="passwordMismatch && form.confirmPassword" class="text-xs text-destructive">{{ t("sqlServerSecurity.create.passwordMismatch") }}</p>
        </div>
      </template>

      <template v-if="object === 'login'">
        <div v-if="form.authentication === 'sql'" class="space-y-1.5 text-sm">
          <label class="flex items-center gap-2"><input v-model="form.enforcePolicy" type="checkbox" class="accent-primary" data-field="policy" />{{ t("sqlServerSecurity.properties.password_policy") }}</label>
          <label class="flex items-center gap-2"><input v-model="form.enforceExpiration" type="checkbox" class="accent-primary" data-field="expiration" :disabled="!form.enforcePolicy" />{{ t("sqlServerSecurity.properties.password_expiration") }}</label>
          <label class="flex items-center gap-2"><input v-model="form.mustChange" type="checkbox" class="accent-primary" data-field="must-change" :disabled="!form.enforceExpiration" />{{ t("sqlServerSecurity.create.mustChange") }}</label>
        </div>
        <div class="space-y-1.5">
          <Label>{{ t("sqlServerSecurity.properties.default_database") }}</Label>
          <SearchableSelect v-model="form.defaultDatabase" v-bind="selectText" :options="candidates.databases" :placeholder="t('sqlServerSecurity.create.serverDefault')" clearable />
        </div>
        <div class="space-y-1.5">
          <Label>{{ t("sqlServerSecurity.properties.default_language") }}</Label>
          <SearchableSelect v-model="form.defaultLanguage" v-bind="selectText" :options="candidates.languages" :placeholder="t('sqlServerSecurity.create.serverDefault')" clearable />
        </div>
      </template>

      <div v-if="object === 'user' || object === 'application_role'" class="space-y-1.5">
        <Label>{{ t("sqlServerSecurity.properties.default_schema") }}</Label>
        <SearchableSelect v-model="form.defaultSchema" v-bind="selectText" :options="candidates.schemas" :placeholder="t('sqlServerSecurity.create.serverDefault')" clearable />
      </div>

      <div v-if="object === 'server_role' || object === 'database_role' || object === 'schema'" class="space-y-1.5">
        <Label>{{ t("sqlServerSecurity.properties.owner") }}</Label>
        <SearchableSelect v-model="form.owner" v-bind="selectText" :options="ownerOptions" :placeholder="t('sqlServerSecurity.create.serverDefault')" clearable />
      </div>
    </template>

    <template #ownedSchemas>
      <SqlServerNameChecklist v-model="form.ownedSchemas" :options="candidates.schemas" :label="t('sqlServerSecurity.create.pages.ownedSchemas')" />
    </template>

    <template #members>
      <SqlServerNameChecklist v-model="form.members" :options="ownerOptions" :label="t('sqlServerSecurity.members')" />
    </template>

    <template #memberOf>
      <SqlServerNameChecklist v-model="form.memberOf" :options="object === 'user' ? candidates.databaseRoles : candidates.serverRoles" :label="pageLabel('memberOf')" />
    </template>

    <template #mappings>
      <SqlServerNameChecklist :model-value="form.mappings.map((mapping) => mapping.database)" :options="candidates.databases" :label="t('sqlServerSecurity.create.pages.mappings')" @update:model-value="updateMappedDatabases" />
      <div v-if="form.mappings.length" class="flex flex-wrap gap-1">
        <button
          v-for="mapping in form.mappings"
          :key="mapping.database"
          type="button"
          class="rounded-md border px-2 py-1 text-xs"
          :class="mapping.database === mappedDatabase ? 'border-primary bg-accent font-medium' : 'text-muted-foreground'"
          :data-mapping="mapping.database"
          @click="selectDatabase(mapping.database)"
        >
          {{ mapping.database }}
        </button>
      </div>
      <template v-if="activeMapping">
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1.5">
            <Label for="sqlserver-security-mapped-user">{{ t("sqlServerSecurity.create.userName") }}</Label>
            <Input id="sqlserver-security-mapped-user" v-model="activeMapping.user" maxlength="128" autocomplete="off" />
          </div>
          <div class="space-y-1.5">
            <Label>{{ t("sqlServerSecurity.properties.default_schema") }}</Label>
            <SearchableSelect v-model="activeMapping.defaultSchema" v-bind="selectText" :options="mappingCandidates[mappedDatabase]?.schemas ?? []" :placeholder="t('sqlServerSecurity.create.serverDefault')" clearable />
          </div>
        </div>
        <Label>{{ t("sqlServerSecurity.create.databaseRoles", { database: mappedDatabase }) }}</Label>
        <SqlServerNameChecklist v-model="activeMapping.roles" :options="mappingCandidates[mappedDatabase]?.roles ?? []" :label="t('sqlServerSecurity.kinds.database_roles')" />
      </template>
    </template>

    <template #status>
      <div class="space-y-2 text-sm" role="radiogroup" :aria-label="t('sqlServerSecurity.create.pages.status')">
        <p class="font-medium">{{ t("sqlServerSecurity.properties.login") }}</p>
        <label class="flex items-center gap-2"><input v-model="form.disabled" type="radio" :value="false" class="accent-primary" />{{ t("sqlServerSecurity.create.enabled") }}</label>
        <label class="flex items-center gap-2"><input v-model="form.disabled" type="radio" :value="true" class="accent-primary" data-field="disabled" />{{ t("sqlServerSecurity.properties.disabled") }}</label>
      </div>
    </template>
  </SqlServerCreateDialog>
</template>
