<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Check, Loader2 } from "@lucide/vue";
import { Input } from "@/components/ui/input";
import { listSqlServerSecurityPermissions } from "@/lib/backend/api";
import { sqlServerPermissionLabel, sqlServerSecurableTypeLabel } from "@/lib/sqlserver/sqlServerPermissionLabels";
import type { SqlServerPermission, SqlServerSecurable, SqlServerSecurables, SqlServerSecurityKind } from "@/types/sqlServerSecurity";

const props = defineProps<{ connectionId: string; database?: string; kind: SqlServerSecurityKind; name: string }>();
/** The unfiltered list, or null when it could not be read. Searches are not reported. */
const emit = defineEmits<{ loaded: [result: SqlServerSecurables | null] }>();

const SEARCH_DELAY_MS = 300;

const { t, locale } = useI18n();
const search = ref("");
const loading = ref(false);
const error = ref("");
const result = ref<SqlServerSecurables | null>(null);
const selectedKey = ref("");
let serial = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

const items = computed(() => result.value?.items ?? []);
const selected = computed(() => items.value.find((item) => keyOf(item) === selectedKey.value) ?? items.value[0]);
const showsColumns = computed(() => !!selected.value?.permissions.some((permission) => permission.column));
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

function states(permission: SqlServerPermission) {
  return [
    { key: "grant", set: permission.state === "grant" || permission.state === "grant_with_grant_option" },
    { key: "withGrant", set: permission.state === "grant_with_grant_option" },
    { key: "deny", set: permission.state === "deny" },
  ];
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

onMounted(() => void load(true));
onBeforeUnmount(() => {
  serial++;
  clearTimeout(timer);
});
</script>

<template>
  <div class="space-y-2">
    <div class="relative">
      <Input v-model="search" class="w-full pr-8" :placeholder="t('sqlServerSecurity.securables.search')" :aria-label="t('sqlServerSecurity.securables.search')" data-field="securable-search" @keydown.enter.prevent="load()" />
      <Loader2 v-if="loading" class="absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 animate-spin text-muted-foreground" :aria-label="t('common.loading')" />
    </div>
    <p v-if="notice" role="status" class="text-xs text-muted-foreground" data-notice>{{ notice }}</p>
    <p v-if="result?.truncated" role="status" class="text-xs text-muted-foreground" data-truncated>{{ t("sqlServerSecurity.securables.truncated", { count: items.length }) }}</p>
    <p v-if="error" role="alert" class="whitespace-pre-wrap break-words text-xs text-destructive">{{ error }}</p>

    <div class="max-h-44 overflow-auto rounded-md border">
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
      <div class="max-h-44 overflow-auto rounded-md border">
        <table class="w-full text-left text-xs" data-table="permissions">
          <thead class="sticky top-0 bg-muted text-muted-foreground">
            <tr>
              <th class="px-3 py-2 font-medium">{{ t("sqlServerSecurity.securables.permission") }}</th>
              <th v-if="showsColumns" class="px-3 py-2 font-medium">{{ t("sqlServerSecurity.securables.column") }}</th>
              <th class="px-3 py-2 font-medium">{{ t("sqlServerSecurity.securables.grantor") }}</th>
              <th v-for="key in ['grant', 'withGrant', 'deny']" :key="key" class="px-3 py-2 text-center font-medium">{{ t(`sqlServerSecurity.securables.${key}`) }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(permission, index) in selected.permissions" :key="index" class="border-t">
              <td class="px-3 py-2" :title="permission.permission">{{ sqlServerPermissionLabel(permission.permission, locale) }}</td>
              <td v-if="showsColumns" class="break-all px-3 py-2">{{ permission.column }}</td>
              <td class="break-all px-3 py-2">{{ permission.grantor }}</td>
              <td v-if="permission.state === 'revoke'" colspan="3" class="px-3 py-2 text-center text-muted-foreground">{{ t("sqlServerSecurity.securables.revoked") }}</td>
              <template v-else>
                <td v-for="state in states(permission)" :key="state.key" class="px-3 py-2 text-center" :data-state="state.key" :data-set="state.set">
                  <Check v-if="state.set" class="mx-auto h-3.5 w-3.5" role="img" :aria-label="t('sqlServerSecurity.yes')" />
                </td>
              </template>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </div>
</template>
