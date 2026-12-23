<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Check, Loader2 } from "@lucide/vue";
import SqlServerNameList from "./SqlServerNameList.vue";
import { Input } from "@/components/ui/input";
import { listSqlServerLoginMappings } from "@/lib/backend/api";
import { sortSqlServerLoginMappings } from "@/lib/sqlserver/sqlServerSecurityProperties";
import type { SqlServerLoginMappings } from "@/types/sqlServerSecurity";

const props = defineProps<{ connectionId: string; login: string }>();

const { t } = useI18n();
const loading = ref(true);
const error = ref("");
const result = ref<SqlServerLoginMappings | null>(null);
const filter = ref("");
const selectedDatabase = ref("");
let active = true;

const items = computed(() => sortSqlServerLoginMappings(result.value?.items ?? []));
const visible = computed(() => {
  const text = filter.value.trim().toLowerCase();
  return items.value.filter((item) => item.database.toLowerCase().includes(text) || item.user?.toLowerCase().includes(text));
});
const selected = computed(() => visible.value.find((item) => item.database === selectedDatabase.value) ?? visible.value[0]);

onMounted(async () => {
  try {
    const loaded = await listSqlServerLoginMappings(props.connectionId, props.login);
    if (active) result.value = loaded;
  } catch (cause) {
    if (active) error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (active) loading.value = false;
  }
});
onBeforeUnmount(() => {
  active = false;
});
</script>

<template>
  <div v-if="loading" class="flex min-h-40 items-center justify-center" role="status"><Loader2 class="h-5 w-5 animate-spin" :aria-label="t('common.loading')" /></div>
  <p v-else-if="error" role="alert" class="whitespace-pre-wrap break-words text-xs text-destructive">{{ error }}</p>
  <div v-else class="space-y-2">
    <Input v-model="filter" class="w-full" :placeholder="t('sqlServerSecurity.search')" :aria-label="t('sqlServerSecurity.search')" />
    <p v-if="result?.limited" role="status" class="text-xs text-muted-foreground">{{ t("sqlServerSecurity.notices.limited") }}</p>
    <div class="max-h-52 overflow-auto rounded-md border">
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
            <td class="px-3 py-2"><Check v-if="item.status === 'mapped'" class="mx-auto h-3.5 w-3.5" role="img" :aria-label="t('sqlServerSecurity.yes')" /></td>
            <td class="break-all px-3 py-2">
              <button type="button" class="text-left" :aria-pressed="item === selected">{{ item.database }}</button>
            </td>
            <template v-if="item.status === 'mapped' || item.status === 'unmapped'">
              <td class="break-all px-3 py-2">{{ item.user }}</td>
              <td class="break-all px-3 py-2">{{ item.default_schema }}</td>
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
    <template v-if="selected?.status === 'mapped'">
      <p class="break-all pt-1 font-medium">{{ t("sqlServerSecurity.create.databaseRoles", { database: selected.database }) }}</p>
      <SqlServerNameList :names="selected.roles" :label="t('sqlServerSecurity.kinds.database_roles')" compact data-mapping-roles />
    </template>
  </div>
</template>
