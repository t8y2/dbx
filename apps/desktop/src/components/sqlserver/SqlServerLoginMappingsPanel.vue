<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Check, Loader2 } from "@lucide/vue";
import SqlServerFormRow from "./SqlServerFormRow.vue";
import SqlServerNameChecklist from "./SqlServerNameChecklist.vue";
import SqlServerNameList from "./SqlServerNameList.vue";
import { Input } from "@/components/ui/input";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { listSqlServerLoginMappings } from "@/lib/backend/api";
import { loadSqlServerDatabaseCandidates, type SqlServerDatabaseCandidates } from "@/lib/sqlserver/sqlServerSecurityCandidates";
import type { SqlServerMappedUser, SqlServerMappingChange } from "@/lib/sqlserver/sqlServerSecurityEdit";
import { sortSqlServerLoginMappings } from "@/lib/sqlserver/sqlServerSecurityProperties";
import type { SqlServerLoginMapping, SqlServerLoginMappings } from "@/types/sqlServerSecurity";

const props = defineProps<{ connectionId: string; login: string; editable?: boolean; sysadmin?: boolean }>();
const emit = defineEmits<{
  /** Whether the current login may change the mapping of any database. */
  loaded: [editable: boolean];
  change: [changes: SqlServerMappingChange[]];
}>();

const { t } = useI18n();
const loading = ref(true);
const error = ref("");
const result = ref<SqlServerLoginMappings | null>(null);
const filter = ref("");
const selectedDatabase = ref("");
/** What the user wants, by database. Null removes the user; databases without an entry stay as they are. */
const edits = reactive<Record<string, SqlServerMappedUser | null>>({});
const candidates = reactive<Record<string, SqlServerDatabaseCandidates>>({});
let active = true;

const items = computed(() => sortSqlServerLoginMappings(result.value?.items ?? []));
const visible = computed(() => {
  const text = filter.value.trim().toLowerCase();
  return items.value.filter((item) => item.database.toLowerCase().includes(text) || item.user?.toLowerCase().includes(text));
});
const selected = computed(() => visible.value.find((item) => item.database === selectedDatabase.value) ?? visible.value[0]);

const current = computed(() => (selected.value ? mappedUser(selected.value) : null));
const changes = computed(() =>
  items.value.flatMap((item): SqlServerMappingChange[] => {
    const before = serverUser(item);
    const after = mappedUser(item);
    return sameUser(before, after) ? [] : [{ database: item.database, before, after: after && { ...after, roles: [...after.roles] } }];
  }),
);
const canMap = (item: SqlServerLoginMapping) => !!props.editable && !!item.user_editable;
const canChangeRoles = (item: SqlServerLoginMapping) => !!props.editable && !!item.roles_editable;

function serverUser(item: SqlServerLoginMapping): SqlServerMappedUser | null {
  return item.status === "mapped" ? { user: item.user ?? "", defaultSchema: item.default_schema ?? "", roles: item.roles } : null;
}

function mappedUser(item: SqlServerLoginMapping): SqlServerMappedUser | null {
  const edit = edits[item.database];
  return edit === undefined ? serverUser(item) : edit;
}

function sameUser(left: SqlServerMappedUser | null, right: SqlServerMappedUser | null): boolean {
  if (!left || !right) return left === right;
  return left.user === right.user && left.defaultSchema === right.defaultSchema && left.roles.length === right.roles.length && left.roles.every((role) => right.roles.includes(role));
}

function toggleMapping(item: SqlServerLoginMapping) {
  selectedDatabase.value = item.database;
  if (mappedUser(item)) edits[item.database] = null;
  else edits[item.database] = serverUser(item) ?? { user: props.login, defaultSchema: "", roles: [] };
}

function update(item: SqlServerLoginMapping, values: Partial<SqlServerMappedUser>) {
  const user = mappedUser(item);
  if (user) edits[item.database] = { ...user, ...values };
}

/** Existing roles first, so the membership is visible without scrolling. */
function roleOptions(item: SqlServerLoginMapping): string[] {
  return [...new Set([...item.roles, ...(candidates[item.database]?.roles ?? [])])];
}

async function loadCandidates(database: string) {
  if (candidates[database]) return;
  candidates[database] = { schemas: [], roles: [], incomplete: false };
  const loaded = await loadSqlServerDatabaseCandidates(props.connectionId, database);
  if (active) candidates[database] = loaded;
}

async function load() {
  loading.value = true;
  error.value = "";
  try {
    const loaded = await listSqlServerLoginMappings(props.connectionId, props.login);
    if (!active) return;
    result.value = loaded;
    emit(
      "loaded",
      loaded.items.some((item) => canMap(item) || canChangeRoles(item)),
    );
  } catch (cause) {
    if (active) error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (active) loading.value = false;
  }
}

watch(changes, (value) => emit("change", value));
watch(
  () => (selected.value && current.value && (canMap(selected.value) || canChangeRoles(selected.value)) ? selected.value.database : ""),
  (database) => {
    if (database) void loadCandidates(database);
  },
);
onMounted(() => void load());
onBeforeUnmount(() => {
  active = false;
});

/** Reads the mappings again and keeps what the user entered. */
defineExpose({ reload: load });
</script>

<template>
  <div v-if="loading" class="flex min-h-40 items-center justify-center" role="status"><Loader2 class="h-5 w-5 animate-spin" :aria-label="t('common.loading')" /></div>
  <p v-else-if="error" role="alert" class="whitespace-pre-wrap break-words text-xs text-destructive">{{ error }}</p>
  <div v-else class="flex h-full flex-col gap-2 *:shrink-0">
    <Input v-model="filter" class="w-full" :placeholder="t('sqlServerSecurity.search')" :aria-label="t('sqlServerSecurity.search')" data-field="filter" @keydown.enter.prevent />
    <p v-if="result?.limited" role="status" class="text-xs text-muted-foreground">{{ t("sqlServerSecurity.notices.limited") }}</p>
    <p v-if="sysadmin" role="status" class="text-xs text-muted-foreground" data-sysadmin>{{ t("sqlServerSecurity.mappings.sysadmin") }}</p>
    <div class="min-h-28 flex-1 shrink! overflow-auto rounded-md border">
      <table class="w-full text-left text-xs" data-table="mappings">
        <thead class="sticky top-0 bg-muted text-muted-foreground">
          <tr>
            <th class="whitespace-nowrap px-3 py-2 text-center font-medium">{{ t("sqlServerSecurity.mappings.mapped") }}</th>
            <th class="whitespace-nowrap px-3 py-2 font-medium">{{ t("sqlServerSecurity.mappings.database") }}</th>
            <th class="whitespace-nowrap px-3 py-2 font-medium">{{ t("sqlServerSecurity.create.objects.user") }}</th>
            <th class="whitespace-nowrap px-3 py-2 font-medium">{{ t("sqlServerSecurity.properties.default_schema") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in visible" :key="item.database" class="cursor-pointer border-t hover:bg-muted/50" :class="{ 'bg-primary/10 text-primary hover:bg-primary/10': item === selected }" :data-status="item.status" @click="selectedDatabase = item.database">
            <td class="px-3 py-2 text-center">
              <input v-if="canMap(item)" type="checkbox" class="h-3.5 w-3.5 accent-primary" :checked="!!mappedUser(item)" :aria-label="`${t('sqlServerSecurity.mappings.mapped')}: ${item.database}`" :data-map="item.database" @click.stop @change="toggleMapping(item)" />
              <Check v-else-if="item.status === 'mapped'" class="mx-auto h-3.5 w-3.5" role="img" :aria-label="t('sqlServerSecurity.yes')" />
            </td>
            <td class="break-all px-3 py-2">
              <button type="button" class="text-left" :aria-pressed="item === selected">{{ item.database }}</button>
            </td>
            <template v-if="item.status === 'mapped' || item.status === 'unmapped'">
              <td class="break-all px-3 py-2">{{ mappedUser(item)?.user }}</td>
              <td class="break-all px-3 py-2">{{ mappedUser(item)?.defaultSchema }}</td>
            </template>
            <td v-else colspan="2" class="break-words px-3 py-2 text-muted-foreground">
              {{ t(`sqlServerSecurity.mappings.status.${item.status}`) }}<template v-if="item.error">: {{ item.error }}</template>
            </td>
          </tr>
          <tr v-if="!visible.length">
            <td colspan="4" class="border-t px-3 py-2 text-muted-foreground">{{ t("sqlServerSecurity.create.noNames") }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <template v-if="selected && current">
      <div v-if="canMap(selected)" class="space-y-3 pt-1">
        <p v-if="candidates[selected.database]?.incomplete" role="status" class="text-xs text-muted-foreground">{{ t("sqlServerSecurity.create.incomplete") }}</p>
        <SqlServerFormRow v-if="selected.status !== 'mapped'" :label="t('sqlServerSecurity.create.userName')" for="sqlserver-security-mapped-user">
          <Input id="sqlserver-security-mapped-user" :model-value="current.user" class="w-full" maxlength="128" autocomplete="off" @update:model-value="update(selected, { user: String($event) })" />
        </SqlServerFormRow>
        <SqlServerFormRow :label="t('sqlServerSecurity.properties.default_schema')">
          <SearchableSelect
            :model-value="current.defaultSchema"
            :options="candidates[selected.database]?.schemas ?? []"
            :placeholder="t('sqlServerSecurity.create.serverDefault')"
            :search-placeholder="t('sqlServerSecurity.create.filter')"
            :empty-text="t('sqlServerSecurity.create.noNames')"
            allow-custom
            :clearable="!selected.default_schema"
            trigger-class="h-8 w-full justify-between text-xs font-normal"
            item-class="text-xs"
            data-field="mapping-schema"
            @update:model-value="update(selected, { defaultSchema: $event })"
          />
        </SqlServerFormRow>
      </div>
      <p class="break-all pt-1 font-medium">{{ t("sqlServerSecurity.create.databaseRoles", { database: selected.database }) }}</p>
      <SqlServerNameChecklist
        v-if="canChangeRoles(selected)"
        :key="selected.database"
        :model-value="current.roles"
        :options="roleOptions(selected)"
        :label="t('sqlServerSecurity.kinds.database_roles')"
        compact
        class="min-h-28 flex-1 shrink!"
        data-mapping-roles
        @update:model-value="update(selected, { roles: $event })"
      />
      <SqlServerNameList v-else :names="current.roles" :label="t('sqlServerSecurity.kinds.database_roles')" compact class="min-h-28 flex-1 shrink!" data-mapping-roles />
    </template>
  </div>
</template>
