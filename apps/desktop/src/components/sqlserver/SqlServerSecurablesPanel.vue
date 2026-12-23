<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Check, Loader2, Plus } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { listSqlServerSecurityPermissions } from "@/lib/backend/api";
import { loadSqlServerColumnNames, loadSqlServerPermissionNames, searchSqlServerSecurables, sqlServerApplicablePermissions, sqlServerPermissionAllowsColumns, sqlServerSecurableClass } from "@/lib/sqlserver/sqlServerSecurables";
import type { SqlServerPermissionChange, SqlServerPermissionChoice } from "@/lib/sqlserver/sqlServerSecurityEdit";
import { sqlServerPermissionLabel, sqlServerSecurableTypeLabel } from "@/lib/sqlserver/sqlServerPermissionLabels";
import type { SqlServerPermissionState, SqlServerSecurable, SqlServerSecurables, SqlServerSecurityKind } from "@/types/sqlServerSecurity";

const props = defineProps<{ connectionId: string; database?: string; kind: SqlServerSecurityKind; name: string; editable?: boolean }>();
const emit = defineEmits<{
  /** The unfiltered list, or null when it could not be read. Searches are not reported. */
  loaded: [result: SqlServerSecurables | null];
  change: [changes: SqlServerPermissionChange[]];
}>();

interface PermissionRow {
  key: string;
  permission: string;
  column?: string | null;
  grantor?: string | null;
  /** Missing when nothing is set yet. */
  state?: SqlServerPermissionState;
}

const SEARCH_DELAY_MS = 300;

const { t, locale } = useI18n();
const search = ref("");
const loading = ref(false);
const error = ref("");
const result = ref<SqlServerSecurables | null>(null);
const selectedKey = ref("");
/** Securables the user added, which the server does not list for this principal yet. */
const added = ref<SqlServerSecurable[]>([]);
/** Changed permissions by securable. The securable is kept, because a search may hide it. */
const edits = reactive<Record<string, { securable: SqlServerSecurable; rows: Record<string, { row: PermissionRow; after: SqlServerPermissionChoice }> }>>({});
const permissionNames = reactive<Record<string, string[]>>({});
const columnNames = reactive<Record<string, string[]>>({});
const expanded = reactive(new Set<string>());
const editError = ref("");
const adding = ref(false);
const addSearch = ref("");
const addLoading = ref(false);
const addResult = ref<{ items: SqlServerSecurable[]; truncated: boolean } | null>(null);
let addSerial = 0;
let addTimer: ReturnType<typeof setTimeout> | undefined;
let serial = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

const items = computed(() => {
  const listed = result.value?.items ?? [];
  const text = search.value.trim().toLowerCase();
  const own = added.value.filter((item) => !listed.some((other) => keyOf(other) === keyOf(item)) && `${item.schema ? `${item.schema}.` : ""}${item.name}`.toLowerCase().includes(text));
  return [...own, ...listed];
});
const selected = computed(() => items.value.find((item) => keyOf(item) === selectedKey.value) ?? items.value[0]);
const canEditSelected = computed(() => !!props.editable && !!props.database && !!selected.value && typeof selected.value.target === "string");
const rows = computed(() => (selected.value ? permissionRows(selected.value) : []));
const showsColumns = computed(() => rows.value.some((row) => row.column));
const notice = computed(() => {
  if (result.value?.unavailable) return t(`sqlServerSecurity.notices.${result.value.unavailable}`);
  return result.value?.limited ? t("sqlServerSecurity.notices.limited") : "";
});

function keyOf(item: SqlServerSecurable): string {
  return `${item.class}:${item.id}`;
}

function nameOf(item: SqlServerSecurable): string {
  return item.name ?? `#${item.id}`;
}

function typeOf(item: SqlServerSecurable): string {
  return sqlServerSecurableTypeLabel(item.type_desc ?? item.class_desc, locale.value);
}

const PERMISSION_STATES = ["grant", "withGrant", "deny"] as const;

function rowKey(permission: string, column?: string | null, grantor?: string | null): string {
  return JSON.stringify([permission, column ?? null, grantor ?? null]);
}

/** What is set on the securable, then for editing everything else that could be. */
function permissionRows(item: SqlServerSecurable): PermissionRow[] {
  const set = item.permissions.map((permission): PermissionRow => ({ ...permission, key: rowKey(permission.permission, permission.column, permission.grantor) }));
  if (!canEditSelected.value) return set;
  const free = sqlServerApplicablePermissions(permissionNames[sqlServerSecurableClass(item)] ?? [], item);
  const names = [...new Set([...set.map((row) => row.permission), ...free])];
  return names.flatMap((permission) => {
    const own = set.filter((row) => row.permission === permission);
    if (!own.some((row) => !row.column) && free.includes(permission)) own.unshift({ key: rowKey(permission), permission });
    if (expanded.has(`${keyOf(item)} ${permission}`)) {
      const columns = (columnNames[keyOf(item)] ?? []).filter((column) => !own.some((row) => row.column === column));
      own.push(...columns.map((column) => ({ key: rowKey(permission, column), permission, column })));
    }
    return own;
  });
}

function serverChoice(row: PermissionRow): SqlServerPermissionChoice {
  return !row.state || row.state === "revoke" ? "none" : row.state;
}

function choice(row: PermissionRow): SqlServerPermissionChoice {
  return (selected.value && edits[keyOf(selected.value)]?.rows[row.key]?.after) ?? serverChoice(row);
}

function isSet(row: PermissionRow, key: (typeof PERMISSION_STATES)[number]): boolean {
  const value = choice(row);
  if (key === "deny") return value === "deny";
  return value === "grant_with_grant_option" || (key === "grant" && value === "grant");
}

function toggle(row: PermissionRow, key: (typeof PERMISSION_STATES)[number]) {
  const securable = selected.value;
  if (!securable) return;
  const on = !isSet(row, key);
  const after: SqlServerPermissionChoice = key === "deny" ? (on ? "deny" : "none") : key === "withGrant" ? (on ? "grant_with_grant_option" : "grant") : on ? "grant" : "none";
  const edit = (edits[keyOf(securable)] ??= { securable, rows: {} });
  if (after === serverChoice(row)) delete edit.rows[row.key];
  else edit.rows[row.key] = { row, after };
}

/** A column the login cannot see is listed by its number and cannot be named in a statement. */
function canEditRow(row: PermissionRow): boolean {
  return canEditSelected.value && !row.column?.startsWith("#");
}

const changes = computed(() =>
  Object.values(edits).flatMap(({ securable, rows: changed }) =>
    Object.values(changed).map(({ row, after }): SqlServerPermissionChange => {
      const change: SqlServerPermissionChange = { target: securable.target ?? "", permission: row.permission, column: row.column, grantor: row.grantor, before: serverChoice(row), after };
      if (row.column) return change;
      const keptColumns = securable.permissions.flatMap((permission) =>
        permission.column && !permission.column.startsWith("#") && permission.permission === row.permission && !changed[rowKey(permission.permission, permission.column, permission.grantor)] ? [{ column: permission.column, grantor: permission.grantor, state: permission.state }] : [],
      );
      return keptColumns.length ? { ...change, keptColumns } : change;
    }),
  ),
);

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

async function loadPermissionNames(item: SqlServerSecurable) {
  const className = sqlServerSecurableClass(item);
  if (permissionNames[className] || !props.database) return;
  try {
    permissionNames[className] = await loadSqlServerPermissionNames(props.connectionId, props.database, className);
  } catch (cause) {
    editError.value = messageOf(cause);
  }
}

async function toggleColumns(permission: string) {
  const item = selected.value;
  if (!item || !props.database) return;
  const key = `${keyOf(item)} ${permission}`;
  if (expanded.delete(key)) return;
  expanded.add(key);
  if (columnNames[keyOf(item)]) return;
  try {
    columnNames[keyOf(item)] = await loadSqlServerColumnNames(props.connectionId, props.database, item.id);
  } catch (cause) {
    editError.value = messageOf(cause);
  }
}

async function findSecurables() {
  clearTimeout(addTimer);
  if (!props.database) return;
  const request = ++addSerial;
  addLoading.value = true;
  editError.value = "";
  try {
    const found = await searchSqlServerSecurables(props.connectionId, props.database, addSearch.value.trim());
    if (request === addSerial) addResult.value = found;
  } catch (cause) {
    if (request === addSerial) editError.value = messageOf(cause);
  } finally {
    if (request === addSerial) addLoading.value = false;
  }
}

function toggleAdding() {
  adding.value = !adding.value;
  if (adding.value && !addResult.value) void findSecurables();
}

async function addSecurable(item: SqlServerSecurable) {
  const key = keyOf(item);
  editError.value = "";
  if (!items.value.some((other) => keyOf(other) === key)) {
    // The list may be filtered or cut off, so what is already set on this one has to be read first.
    addLoading.value = true;
    try {
      const existing = await listSqlServerSecurityPermissions(props.connectionId, props.kind, props.name, props.database, `${item.schema ? `${item.schema}.` : ""}${item.name}`);
      if (existing.unavailable) throw new Error(t(`sqlServerSecurity.notices.${existing.unavailable}`));
      if (!added.value.some((other) => keyOf(other) === key)) added.value = [existing.items.find((other) => keyOf(other) === key) ?? item, ...added.value];
    } catch (cause) {
      editError.value = messageOf(cause);
      return;
    } finally {
      addLoading.value = false;
    }
    search.value = "";
  }
  selectedKey.value = key;
  adding.value = false;
}

async function load(initial = false) {
  clearTimeout(timer);
  const request = ++serial;
  loading.value = true;
  error.value = "";
  let loaded: SqlServerSecurables | null = null;
  try {
    loaded = await listSqlServerSecurityPermissions(props.connectionId, props.kind, props.name, props.database, search.value.trim() || undefined);
    if (request === serial) result.value = loaded;
  } catch (cause) {
    if (request === serial) {
      result.value = null;
      error.value = cause instanceof Error ? cause.message : String(cause);
    }
  } finally {
    if (request === serial) loading.value = false;
  }
  if (initial) emit("loaded", loaded);
}

watch(search, () => {
  clearTimeout(timer);
  timer = setTimeout(() => void load(), SEARCH_DELAY_MS);
});

watch(addSearch, () => {
  clearTimeout(addTimer);
  addTimer = setTimeout(() => void findSecurables(), SEARCH_DELAY_MS);
});
watch(changes, (value) => emit("change", value));
watch(
  () => (canEditSelected.value ? selected.value : undefined),
  (item) => {
    if (item) void loadPermissionNames(item);
  },
);

onMounted(() => void load(true));
onBeforeUnmount(() => {
  serial++;
  addSerial++;
  clearTimeout(timer);
  clearTimeout(addTimer);
});
</script>

<template>
  <div class="flex h-full flex-col gap-2 *:shrink-0">
    <div class="flex items-center gap-2">
      <div class="relative min-w-0 flex-1">
        <Input v-model="search" class="w-full pr-8" :placeholder="t('sqlServerSecurity.securables.search')" :aria-label="t('sqlServerSecurity.securables.search')" data-field="securable-search" @keydown.enter.prevent="load()" />
        <Loader2 v-if="loading" class="absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 animate-spin text-muted-foreground" :aria-label="t('common.loading')" />
      </div>
      <Button v-if="editable" type="button" variant="outline" :aria-expanded="adding" data-action="add-securable" @click="toggleAdding"><Plus class="h-3.5 w-3.5" />{{ t("sqlServerSecurity.edit.addSecurable") }}</Button>
    </div>
    <div v-if="adding" class="space-y-2 rounded-md border bg-muted/30 p-2" data-add-securable>
      <div class="relative">
        <Input v-model="addSearch" class="w-full pr-8" :placeholder="t('sqlServerSecurity.edit.findSecurable')" :aria-label="t('sqlServerSecurity.edit.findSecurable')" data-field="add-search" @keydown.enter.prevent="findSecurables" />
        <Loader2 v-if="addLoading" class="absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 animate-spin text-muted-foreground" :aria-label="t('common.loading')" />
      </div>
      <p v-if="addResult?.truncated" role="status" class="text-xs text-muted-foreground">{{ t("sqlServerSecurity.securables.truncated", { count: addResult.items.length }) }}</p>
      <div class="max-h-32 overflow-y-auto rounded-md border bg-background p-1">
        <button v-for="item in addResult?.items" :key="keyOf(item)" type="button" class="flex w-full items-center justify-between gap-3 rounded px-2 py-1 text-left text-xs hover:bg-accent" :disabled="addLoading" :data-candidate="keyOf(item)" @click="addSecurable(item)">
          <span class="min-w-0 break-all">{{ item.schema ? `${item.schema}.` : "" }}{{ item.name }}</span>
          <span class="shrink-0 text-muted-foreground">{{ typeOf(item) }}</span>
        </button>
        <p v-if="addResult && !addResult.items.length" class="px-2 py-1 text-xs text-muted-foreground">{{ t("sqlServerSecurity.create.noNames") }}</p>
      </div>
    </div>
    <p v-if="editError" role="alert" class="whitespace-pre-wrap break-words text-xs text-destructive">{{ editError }}</p>
    <p v-if="notice" role="status" class="text-xs text-muted-foreground" data-notice>{{ notice }}</p>
    <p v-if="result?.truncated" role="status" class="text-xs text-muted-foreground" data-truncated>{{ t("sqlServerSecurity.securables.truncated", { count: items.length }) }}</p>
    <p v-if="error" role="alert" class="whitespace-pre-wrap break-words text-xs text-destructive">{{ error }}</p>

    <div class="min-h-24 shrink! overflow-auto rounded-md border">
      <table class="w-full text-left text-xs" data-table="securables">
        <thead class="sticky top-0 bg-muted text-muted-foreground">
          <tr>
            <th class="whitespace-nowrap px-3 py-2 font-medium">{{ t("sqlServerSecurity.create.objects.schema") }}</th>
            <th class="whitespace-nowrap px-3 py-2 font-medium">{{ t("sqlServerSecurity.create.name") }}</th>
            <th class="whitespace-nowrap px-3 py-2 font-medium">{{ t("sqlServerSecurity.properties.type") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in items" :key="keyOf(item)" class="cursor-pointer border-t hover:bg-muted/50" :class="{ 'bg-primary/10 text-primary hover:bg-primary/10': item === selected }" @click="selectedKey = keyOf(item)">
            <td class="break-all px-3 py-2">{{ item.schema }}</td>
            <td class="break-all px-3 py-2">
              <button type="button" class="text-left" :aria-pressed="item === selected">{{ nameOf(item) }}</button>
            </td>
            <td class="px-3 py-2">{{ typeOf(item) }}</td>
          </tr>
          <tr v-if="!items.length && !loading && !error && !result?.unavailable">
            <td colspan="3" class="border-t px-3 py-2 text-muted-foreground">{{ t(search.trim() ? "sqlServerSecurity.create.noNames" : "sqlServerSecurity.securables.empty") }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <template v-if="selected">
      <p class="break-all pt-1 font-medium">{{ t("sqlServerSecurity.securables.permissionsOf", { name: nameOf(selected) }) }}</p>
      <div class="min-h-28 flex-1 shrink! overflow-auto rounded-md border">
        <table class="w-full text-left text-xs" data-table="permissions">
          <thead class="sticky top-0 bg-muted text-muted-foreground">
            <tr>
              <th class="px-3 py-2 font-medium">{{ t("sqlServerSecurity.securables.permission") }}</th>
              <th v-if="showsColumns" class="px-3 py-2 font-medium">{{ t("sqlServerSecurity.securables.column") }}</th>
              <th class="px-3 py-2 font-medium">{{ t("sqlServerSecurity.securables.grantor") }}</th>
              <th v-for="key in PERMISSION_STATES" :key="key" class="px-3 py-2 text-center font-medium">{{ t(`sqlServerSecurity.securables.${key}`) }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="permission in rows" :key="permission.key" class="border-t" :data-permission="permission.permission" :data-column="permission.column ?? undefined">
              <td class="px-3 py-2" :title="permission.permission">
                {{ sqlServerPermissionLabel(permission.permission, locale) }}
                <button
                  v-if="canEditSelected && !permission.column && sqlServerPermissionAllowsColumns(selected, permission.permission)"
                  type="button"
                  class="ml-2 text-primary hover:underline"
                  :aria-expanded="expanded.has(`${keyOf(selected)} ${permission.permission}`)"
                  data-action="columns"
                  @click="toggleColumns(permission.permission)"
                >
                  {{ t("sqlServerSecurity.edit.columns") }}
                </button>
              </td>
              <td v-if="showsColumns" class="break-all px-3 py-2">{{ permission.column }}</td>
              <td class="break-all px-3 py-2">
                {{ permission.grantor }}<span v-if="permission.state === 'revoke' && canEditRow(permission)" class="text-muted-foreground"> ({{ t("sqlServerSecurity.securables.revoked") }})</span>
              </td>
              <td v-if="permission.state === 'revoke' && !canEditRow(permission)" colspan="3" class="px-3 py-2 text-center text-muted-foreground">{{ t("sqlServerSecurity.securables.revoked") }}</td>
              <template v-else>
                <td v-for="key in PERMISSION_STATES" :key="key" class="px-3 py-2 text-center" :data-state="key" :data-set="isSet(permission, key)">
                  <input
                    v-if="canEditRow(permission)"
                    type="checkbox"
                    class="h-3.5 w-3.5 accent-primary"
                    :checked="isSet(permission, key)"
                    :aria-label="`${sqlServerPermissionLabel(permission.permission, locale)}${permission.column ? ` (${permission.column})` : ''}: ${t(`sqlServerSecurity.securables.${key}`)}`"
                    @change="toggle(permission, key)"
                  />
                  <Check v-else-if="isSet(permission, key)" class="mx-auto h-3.5 w-3.5" role="img" :aria-label="t('sqlServerSecurity.yes')" />
                </td>
              </template>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </div>
</template>
