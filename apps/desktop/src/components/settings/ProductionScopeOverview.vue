<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Input } from "@/components/ui/input";
import { productionDatabases } from "@/lib/database/productionSafety";
import { buildConnectionGroupPathMap } from "@/lib/sidebar/sidebarLayout";
import { useConnectionStore } from "@/stores/connectionStore";

const { t } = useI18n();
const store = useConnectionStore();
const search = ref("");
const scopes = computed(() => {
  const groups = buildConnectionGroupPathMap(store.sidebarLayout);
  return store.connections.flatMap((connection) => {
    // 整个连接启用保护时，不重复统计此前保存的局部范围，也不探测远端库数量。
    const whole = !!connection.is_production;
    const names = whole ? [] : productionDatabases(connection);
    if (!whole && !names.length) return [];
    const path = [...(groups.get(connection.id) ?? []), connection.name].join(" / ");
    return [{ id: connection.id, path, names, whole, namespaces: connection.db_type === "nacos" }];
  });
});
const visible = computed(() => {
  const term = search.value.trim().toLowerCase();
  return term ? scopes.value.filter((row) => row.whole || row.path.toLowerCase().includes(term) || row.names.some((name) => name.toLowerCase().includes(term))) : scopes.value;
});
</script>

<template>
  <div class="settings-item min-w-0 space-y-2 rounded-md border bg-muted/20 p-3 md:col-span-2" data-settings-search-id="production-scope-overview">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h3 class="text-sm font-medium">{{ t("production.title") }} · {{ t("production.scope") }} ({{ scopes.length }})</h3>
      <Input v-if="scopes.length" v-model="search" class="h-7 w-52 text-xs" :placeholder="t('history.scope.search')" :aria-label="t('history.scope.search')" />
    </div>
    <p class="text-xs text-muted-foreground">{{ t("production.explanation") }}</p>
    <p v-if="search.trim() && visible.some((row) => row.whole)" class="text-xs text-muted-foreground" role="note">{{ t("production.wholeConnectionFilter") }}</p>
    <ul v-if="visible.length" class="max-h-48 divide-y overflow-y-auto rounded-md border bg-background text-xs">
      <li v-for="row in visible" :key="row.id" class="grid grid-cols-2 gap-3 break-words px-3 py-2">
        <span class="font-medium">{{ row.path }}</span>
        <span v-if="row.whole">{{ t(row.namespaces ? "production.allNamespaces" : "production.allDatabases") }}</span>
        <span v-else>{{ t(row.namespaces ? "production.namespaces" : "production.databases") }} ({{ row.names.length }}) · {{ row.names.join(", ") }}</span>
      </li>
    </ul>
    <p v-else class="text-xs text-muted-foreground">{{ t(search.trim() ? "history.scope.noOptions" : "production.noDatabasesSelected") }}</p>
  </div>
</template>
