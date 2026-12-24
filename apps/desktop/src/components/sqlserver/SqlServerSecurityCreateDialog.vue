<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import SqlServerCreateDialog from "./SqlServerCreateDialog.vue";
import SqlServerFormRow from "./SqlServerFormRow.vue";
import SqlServerNameChecklist from "./SqlServerNameChecklist.vue";
import SqlServerSelect from "./SqlServerSelect.vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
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
import { parseSqlServerStepError, sqlServerSecurityChangeScript } from "@/lib/sqlserver/sqlServerSecurityEdit";
import type { ConnectionConfig } from "@/types/database";

const props = defineProps<{ connection: ConnectionConfig; database?: string; object: SqlServerSecurityObject }>();
/** `created` comes without a name when only a part took effect. */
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
/** Statements that took effect before an old server stopped halfway. They can hold a password, so they go with it. */
const applied = shallowRef<string[]>([]);

const serverLevel = computed(() => isServerSecurityObject(props.object));
// Server objects do not depend on a database; master is open to every login.
const database = computed(() => (serverLevel.value ? "master" : (props.database ?? "")));
const title = computed(() => t(`sqlServerSecurity.create.actions.${props.object}`));
const pages = computed(() => sqlServerSecurityPages(props.object).map((id) => ({ id, label: pageLabel(id), fill: id === "mappings" })));
const usesPassword = computed(() => sqlServerSecurityUsesPassword(props.object, form));
const showsPassword = computed(() => usesPassword.value || props.object === "credential");
const passwordMismatch = computed(() => sqlServerPasswordMismatch(props.object, form));
const supported = computed(() => sqlServerPlatformSupports(props.object, candidates.value.platform));
// What took effect can neither run again nor be taken back here, so the form has to keep it.
const appliedChanged = computed(() => {
  if (!applied.value.length) return false;
  const { statements } = createScript(false);
  return applied.value.some((statement) => !statements.includes(statement));
});
const canSubmit = computed(() => supported.value && !appliedChanged.value && canCreateSqlServerSecurityObject(props.object, form));
const userTypes = computed(() => sqlServerUserTypes(candidates.value.platform).map((value) => ({ value, label: t(`sqlServerSecurity.create.userTypes.${value}`) })));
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
  applied.value = [];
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
  applied.value = [];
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

function createScript(maskSecrets: boolean) {
  return buildSqlServerSecurityScript(props.object, form, candidates.value.platform, maskSecrets);
}

/** The statements that still have to run. */
function pendingScript(maskSecrets: boolean) {
  const { statements, transactional } = createScript(maskSecrets);
  if (!applied.value.length) return { statements, transactional };
  const actual = createScript(false).statements;
  return { statements: statements.filter((_, index) => !applied.value.includes(actual[index])), transactional };
}

function buildScript(maskSecrets: boolean) {
  const { statements, transactional } = pendingScript(maskSecrets);
  return sqlServerSecurityChangeScript(statements, transactional === false, maskSecrets);
}

function openScript() {
  emit("script", formatSqlServerCreateScript(buildScript(true)), database.value);
  updateOpen(false);
}

async function submit() {
  if (submitting.value || !canSubmit.value) return;
  const request = serial;
  const name = form.name.trim();
  const pending = pendingScript(false).statements;
  const masked = pendingScript(true).statements;
  submitting.value = true;
  error.value = "";
  try {
    // Nothing is left when the statement that failed was taken out of the form.
    const created =
      !pending.length ||
      (await executeSqlServerCreate({
        connection: props.connection,
        database: database.value,
        buildScript,
        secrets: usesPassword.value ? [form.password] : [],
        source: title.value,
        scope: serverLevel.value ? "connection" : "database",
      }));
    if (!created) return;
    emit("created", name);
    if (request === serial) updateOpen(false);
  } catch (cause) {
    const failure = parseSqlServerStepError(cause instanceof Error ? cause.message : String(cause));
    if (request === serial) error.value = failure.message;
    if (!failure.completed) return;
    // Without a transaction the first statements are in effect. They are listed and not run again.
    if (request === serial) {
      applied.value = [...applied.value, ...pending.slice(0, failure.completed)];
      error.value = `${failure.message}\n\n${t("sqlServerSecurity.edit.partial")}\n${masked.slice(0, failure.completed).join("\n")}`;
    }
    emit("created", "");
  } finally {
    if (request === serial || !open.value) submitting.value = false;
  }
}

onBeforeUnmount(() => {
  serial++;
  clearPasswords();
});

defineExpose({ show });

const selectText = computed(() => ({ searchPlaceholder: t("sqlServerSecurity.create.filter"), emptyText: t("sqlServerSecurity.create.noNames"), allowCustom: true, triggerClass: "h-8 w-full justify-between text-xs font-normal", itemClass: "text-xs" }));
</script>

<template>
  <SqlServerCreateDialog
    :open="open"
    :title="title"
    :pages="pages"
    :can-submit="canSubmit"
    :submitting="submitting"
    :error="error"
    :hint="appliedChanged ? t('sqlServerSecurity.create.appliedLocked') : undefined"
    :has-secrets="usesPassword"
    @update:open="updateOpen"
    @submit="submit"
    @script="openScript"
  >
    <template #general>
      <p v-if="!supported" role="status" class="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">{{ t("sqlServerSecurity.notices.unsupported") }}</p>
      <p v-else-if="incomplete" role="status" class="text-xs text-muted-foreground">{{ t("sqlServerSecurity.create.incomplete") }}</p>

      <SqlServerFormRow v-if="object === 'user'" :label="t('sqlServerSecurity.create.userType')" for="sqlserver-security-user-type">
        <SqlServerSelect id="sqlserver-security-user-type" v-model="form.userType" :options="userTypes" />
      </SqlServerFormRow>

      <SqlServerFormRow :label="nameLabel" for="sqlserver-security-name">
        <Input id="sqlserver-security-name" v-model="form.name" class="w-full" maxlength="128" autocomplete="off" />
      </SqlServerFormRow>

      <SqlServerFormRow v-if="object === 'login'" :label="t('sqlServerSecurity.create.authentication')">
        <div class="flex min-h-8 flex-wrap items-center gap-x-5 gap-y-1" role="radiogroup" :aria-label="t('sqlServerSecurity.create.authentication')">
          <label class="flex items-center gap-2"><input v-model="form.authentication" type="radio" value="windows" class="h-3.5 w-3.5 shrink-0 accent-primary" />{{ t("sqlServerSecurity.create.windowsAuthentication") }}</label>
          <label class="flex items-center gap-2"><input v-model="form.authentication" type="radio" value="sql" class="h-3.5 w-3.5 shrink-0 accent-primary" />{{ t("sqlServerSecurity.create.sqlAuthentication") }}</label>
        </div>
      </SqlServerFormRow>

      <SqlServerFormRow v-if="object === 'user' && (form.userType === 'login' || form.userType === 'windows')" :label="t('sqlServerSecurity.properties.login')">
        <SearchableSelect v-model="form.login" v-bind="selectText" :options="userLoginOptions" placeholder="" :clearable="form.userType === 'windows'" data-field="login" />
      </SqlServerFormRow>

      <SqlServerFormRow v-if="object === 'credential'" :label="t('sqlServerSecurity.properties.identity')" for="sqlserver-security-identity">
        <Input id="sqlserver-security-identity" v-model="form.identity" class="w-full" autocomplete="off" />
      </SqlServerFormRow>

      <template v-if="showsPassword">
        <SqlServerFormRow :label="t('sqlServerSecurity.create.password')" for="sqlserver-security-password">
          <PasswordInput id="sqlserver-security-password" v-model="form.password" input-class="w-full" autocomplete="new-password" />
        </SqlServerFormRow>
        <SqlServerFormRow :label="t('sqlServerSecurity.create.confirmPassword')" for="sqlserver-security-confirm" top>
          <PasswordInput id="sqlserver-security-confirm" v-model="form.confirmPassword" input-class="w-full" autocomplete="new-password" />
          <p v-if="passwordMismatch && form.confirmPassword" class="mt-1 text-xs text-destructive">{{ t("sqlServerSecurity.create.passwordMismatch") }}</p>
        </SqlServerFormRow>
      </template>

      <template v-if="object === 'login'">
        <SqlServerFormRow v-if="form.authentication === 'sql'">
          <div class="space-y-2">
            <label class="flex items-center gap-2"><input v-model="form.enforcePolicy" type="checkbox" class="h-3.5 w-3.5 shrink-0 accent-primary" data-field="policy" />{{ t("sqlServerSecurity.properties.password_policy") }}</label>
            <label class="flex items-center gap-2 has-disabled:opacity-50"><input v-model="form.enforceExpiration" type="checkbox" class="h-3.5 w-3.5 shrink-0 accent-primary" data-field="expiration" :disabled="!form.enforcePolicy" />{{ t("sqlServerSecurity.properties.password_expiration") }}</label>
            <label class="flex items-center gap-2 has-disabled:opacity-50"><input v-model="form.mustChange" type="checkbox" class="h-3.5 w-3.5 shrink-0 accent-primary" data-field="must-change" :disabled="!form.enforceExpiration" />{{ t("sqlServerSecurity.create.mustChange") }}</label>
          </div>
        </SqlServerFormRow>
        <SqlServerFormRow :label="t('sqlServerSecurity.properties.default_database')">
          <SearchableSelect v-model="form.defaultDatabase" v-bind="selectText" :options="candidates.databases" :placeholder="t('sqlServerSecurity.create.serverDefault')" clearable />
        </SqlServerFormRow>
        <SqlServerFormRow :label="t('sqlServerSecurity.properties.default_language')">
          <SearchableSelect v-model="form.defaultLanguage" v-bind="selectText" :options="candidates.languages" :placeholder="t('sqlServerSecurity.create.serverDefault')" clearable />
        </SqlServerFormRow>
      </template>

      <SqlServerFormRow v-if="object === 'user' || object === 'application_role'" :label="t('sqlServerSecurity.properties.default_schema')">
        <SearchableSelect v-model="form.defaultSchema" v-bind="selectText" :options="candidates.schemas" :placeholder="t('sqlServerSecurity.create.serverDefault')" clearable />
      </SqlServerFormRow>

      <SqlServerFormRow v-if="object === 'server_role' || object === 'database_role' || object === 'schema'" :label="t('sqlServerSecurity.properties.owner')">
        <SearchableSelect v-model="form.owner" v-bind="selectText" :options="ownerOptions" :placeholder="t('sqlServerSecurity.create.serverDefault')" clearable />
      </SqlServerFormRow>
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
      <div class="flex h-full flex-col gap-3 *:shrink-0">
        <SqlServerNameChecklist :model-value="form.mappings.map((mapping) => mapping.database)" :options="candidates.databases" :label="t('sqlServerSecurity.create.pages.mappings')" compact class="min-h-28 flex-1 shrink!" @update:model-value="updateMappedDatabases" />
        <div v-if="form.mappings.length > 1" class="flex flex-wrap gap-1.5">
          <Button v-for="mapping in form.mappings" :key="mapping.database" type="button" size="sm" :variant="mapping.database === mappedDatabase ? 'secondary' : 'ghost'" :data-mapping="mapping.database" @click="selectDatabase(mapping.database)">
            {{ mapping.database }}
          </Button>
        </div>
        <template v-if="activeMapping">
          <SqlServerFormRow :label="t('sqlServerSecurity.create.userName')" for="sqlserver-security-mapped-user">
            <Input id="sqlserver-security-mapped-user" v-model="activeMapping.user" class="w-full" maxlength="128" autocomplete="off" />
          </SqlServerFormRow>
          <SqlServerFormRow :label="t('sqlServerSecurity.properties.default_schema')">
            <SearchableSelect v-model="activeMapping.defaultSchema" v-bind="selectText" :options="mappingCandidates[mappedDatabase]?.schemas ?? []" :placeholder="t('sqlServerSecurity.create.serverDefault')" clearable />
          </SqlServerFormRow>
          <p class="font-medium">{{ t("sqlServerSecurity.create.databaseRoles", { database: mappedDatabase }) }}</p>
          <SqlServerNameChecklist v-model="activeMapping.roles" :options="mappingCandidates[mappedDatabase]?.roles ?? []" :label="t('sqlServerSecurity.kinds.database_roles')" compact class="min-h-28 flex-1 shrink!" />
        </template>
      </div>
    </template>

    <template #status>
      <SqlServerFormRow :label="t('sqlServerSecurity.properties.login')">
        <div class="flex min-h-8 items-center gap-5" role="radiogroup" :aria-label="t('sqlServerSecurity.create.pages.status')">
          <label class="flex items-center gap-2"><input v-model="form.disabled" type="radio" :value="false" class="h-3.5 w-3.5 shrink-0 accent-primary" />{{ t("sqlServerSecurity.create.enabled") }}</label>
          <label class="flex items-center gap-2"><input v-model="form.disabled" type="radio" :value="true" class="h-3.5 w-3.5 shrink-0 accent-primary" data-field="disabled" />{{ t("sqlServerSecurity.properties.disabled") }}</label>
        </div>
      </SqlServerFormRow>
    </template>
  </SqlServerCreateDialog>
</template>
