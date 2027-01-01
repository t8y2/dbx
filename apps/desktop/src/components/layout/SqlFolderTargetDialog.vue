<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Database, Layers, X } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SearchableSelect } from "@/components/ui/searchable-select";
import ConnectionTreeSelect from "@/components/connection/ConnectionTreeSelect.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useToast } from "@/composables/useToast";
import { catalogDatabaseOptionsKey, normalizedQueryTabCatalog, queryCatalogSelectorVisible, useDatabaseOptions } from "@/composables/useDatabaseOptions";
import { useSchemaOptions } from "@/composables/useSchemaOptions";
import { isSingleDatabase, usesTreeSchemaMode } from "@/lib/database/databaseCapabilities";
import { formatDatabaseLabel, resolveDefaultDatabase } from "@/lib/database/defaultDatabase";
import { sqlExecutionTargetCapabilities, targetDefaultDatabase, targetUsesConnectionOnlyScope } from "@/lib/database/sqlExecutionTargetCapabilities";
import { translateBackendError } from "@/i18n/backend-errors";
import type { ExternalSqlFileTarget } from "@/lib/sql/externalSqlFileTarget";
import type { ConnectionConfig } from "@/types/database";

const props = defineProps<{
  open: boolean;
  folderPath: string;
  folderLabel: string;
  connections: ConnectionConfig[];
  initialTarget?: ExternalSqlFileTarget;
  inheritedFrom?: { folderLabel: string; label: string } | null;
  hasDirectBinding: boolean;
}>();

const emit = defineEmits<{
  "update:open": [value: boolean];
  save: [target: ExternalSqlFileTarget];
  clear: [];
  closeAutoFocus: [event: Event];
}>();

const { t } = useI18n();
const { toast } = useToast();
const connectionStore = useConnectionStore();
const { databaseOptions, loadingDatabaseOptions, loadDatabaseOptions, catalogOptions, loadingCatalogOptions, loadCatalogOptions, catalogDatabaseOptions, loadingCatalogDatabaseOptions, loadCatalogDatabaseOptions } = useDatabaseOptions({ activate: false });
const { loadSchemaOptions, getSchemaOptionsForDb, isLoadingSchemas, isSchemaAware } = useSchemaOptions();

const selectedConnectionId = ref("");
const selectedCatalog = ref("");
const selectedDatabase = ref("");
const selectedSchema = ref("");

const selectedConnection = computed(() => props.connections.find((connection) => connection.id === selectedConnectionId.value));
const targetCapabilities = computed(() => sqlExecutionTargetCapabilities(selectedConnection.value));

const catalogs = computed(() => catalogOptions.value[selectedConnectionId.value] ?? []);
const normalizedCatalog = computed(() => normalizedQueryTabCatalog(catalogs.value, selectedCatalog.value));
const showCatalog = computed(() => {
  if (!targetCapabilities.value?.supportsCatalog) return false;
  return catalogs.value.length === 0 || queryCatalogSelectorVisible(catalogs.value);
});
const catalogNames = computed(() => {
  const names = catalogs.value.map((catalog) => catalog.name);
  return selectedCatalog.value && !names.includes(selectedCatalog.value) ? [selectedCatalog.value, ...names] : names;
});

const databaseCacheKey = computed(() => (normalizedCatalog.value ? catalogDatabaseOptionsKey(selectedConnectionId.value, normalizedCatalog.value) : selectedConnectionId.value));
const databaseNames = computed(() => {
  const names = normalizedCatalog.value ? (catalogDatabaseOptions.value[databaseCacheKey.value] ?? []) : (databaseOptions.value[selectedConnectionId.value] ?? []);
  return selectedDatabase.value && !names.includes(selectedDatabase.value) ? [selectedDatabase.value, ...names] : names;
});
const databaseLoading = computed(() => (normalizedCatalog.value ? (loadingCatalogDatabaseOptions.value[databaseCacheKey.value] ?? false) : (loadingDatabaseOptions.value[selectedConnectionId.value] ?? false)));
const showDatabase = computed(() => !!targetCapabilities.value?.supportsDatabase && !targetUsesConnectionOnlyScope(selectedConnection.value));

const showSchema = computed(() => {
  const connection = selectedConnection.value;
  if (!connection || !isSchemaAware(connection.id)) return false;
  return !!selectedDatabase.value || isSingleDatabase(connection.db_type) || usesTreeSchemaMode(connection.db_type);
});
const schemaNames = computed(() => {
  const connection = selectedConnection.value;
  if (!connection) return [];
  const names = getSchemaOptionsForDb(connection.id, selectedDatabase.value);
  return selectedSchema.value && !names.includes(selectedSchema.value) ? [selectedSchema.value, ...names] : names;
});
const schemaLoading = computed(() => (selectedConnection.value ? isLoadingSchemas(selectedConnection.value.id, selectedDatabase.value) : false));

const canConfirm = computed(() => !!selectedConnection.value && !!targetCapabilities.value);

function resetConnection(connectionId: string) {
  const connection = props.connections.find((candidate) => candidate.id === connectionId);
  selectedConnectionId.value = connection?.id ?? "";
  selectedCatalog.value = "";
  selectedDatabase.value = connection && !targetUsesConnectionOnlyScope(connection) ? targetDefaultDatabase(connection) || resolveDefaultDatabase(connection, []) : "";
  selectedSchema.value = connection?.default_schema || "";
}

watch(
  () => [props.open, props.folderPath] as const,
  ([isOpen]) => {
    if (!isOpen) return;
    const initial = props.initialTarget;
    const validInitialConnectionId = initial?.connectionId && props.connections.some((connection) => connection.id === initial.connectionId) ? initial.connectionId : "";
    if (validInitialConnectionId && initial) {
      selectedConnectionId.value = validInitialConnectionId;
      selectedCatalog.value = initial.catalog ?? "";
      selectedDatabase.value = initial.database ?? "";
      selectedSchema.value = initial.schema ?? "";
      return;
    }
    const fallbackConnectionId = [connectionStore.activeConnectionId, props.connections[0]?.id].find((id) => !!id && props.connections.some((connection) => connection.id === id)) ?? "";
    resetConnection(fallbackConnectionId);
  },
  { immediate: true },
);

async function loadCatalogs() {
  if (!selectedConnection.value || !targetCapabilities.value?.supportsCatalog) return;
  try {
    await loadCatalogOptions(selectedConnection.value.id);
  } catch (error) {
    toast(t("sqlLibrary.changeTargetLoadFailed", { message: translateBackendError(t, error) }), 5000);
  }
}

async function loadDatabases() {
  const connection = selectedConnection.value;
  if (!connection || targetUsesConnectionOnlyScope(connection)) return;
  try {
    if (normalizedCatalog.value) await loadCatalogDatabaseOptions(connection.id, normalizedCatalog.value);
    else await loadDatabaseOptions(connection.id);
  } catch (error) {
    toast(t("sqlLibrary.changeTargetLoadFailed", { message: translateBackendError(t, error) }), 5000);
  }
}

async function loadSchemas() {
  const connection = selectedConnection.value;
  if (!connection || !showSchema.value) return;
  try {
    await loadSchemaOptions(connection.id, selectedDatabase.value);
  } catch (error) {
    toast(t("sqlLibrary.changeTargetLoadFailed", { message: translateBackendError(t, error) }), 5000);
  }
}

function selectCatalog(catalog: string) {
  if (selectedCatalog.value === catalog) return;
  selectedCatalog.value = catalog;
  selectedDatabase.value = "";
  selectedSchema.value = "";
}

function selectDatabase(database: string) {
  if (selectedDatabase.value === database) return;
  selectedDatabase.value = database;
  selectedSchema.value = "";
}

function formatSelectedDatabaseLabel(database: string) {
  return formatDatabaseLabel(selectedConnection.value, database, {
    defaultDatabase: t("editor.defaultDatabase"),
    noDatabase: t("editor.noDatabase"),
  });
}

function confirm() {
  const connection = selectedConnection.value;
  if (!connection || !targetCapabilities.value) return;
  emit("save", {
    connectionId: connection.id,
    database: targetUsesConnectionOnlyScope(connection) ? "" : selectedDatabase.value.trim(),
    catalog: targetCapabilities.value.supportsCatalog ? normalizedCatalog.value?.trim() || undefined : undefined,
    schema: showSchema.value ? selectedSchema.value.trim() || undefined : undefined,
  });
}
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent data-sql-folder-target-dialog class="sm:max-w-[460px]" @close-auto-focus="emit('closeAutoFocus', $event)">
      <DialogHeader>
        <DialogTitle>{{ t("sqlFileTree.folderDefaultTargetTitle") }}</DialogTitle>
        <DialogDescription>{{ t("sqlFileTree.folderDefaultTargetDescription", { name: folderLabel }) }}</DialogDescription>
      </DialogHeader>
      <p v-if="!hasDirectBinding && inheritedFrom" data-sql-folder-target-inherited class="rounded-md bg-muted/50 px-2.5 py-1.5 text-xs text-muted-foreground">
        {{ t("sqlFileTree.folderDefaultTargetInherited", { folder: inheritedFrom.folderLabel, target: inheritedFrom.label }) }}
      </p>
      <div v-if="connections.length" class="space-y-4 py-2">
        <div class="space-y-1.5">
          <label class="text-sm font-medium">{{ t("sqlLibrary.targetConnection") }}</label>
          <ConnectionTreeSelect
            :model-value="selectedConnectionId"
            :connections="connections"
            :layout="connectionStore.sidebarLayout"
            :placeholder="t('editor.selectConnection')"
            :search-placeholder="t('editor.searchConnection')"
            :empty-text="t('grid.noSearchResults')"
            trigger-class="h-8 w-full max-w-none justify-between border border-input bg-background px-2.5 text-sm"
            list-class="w-[410px] max-w-[calc(100vw-2rem)]"
            @update:model-value="resetConnection"
          />
        </div>
        <div v-if="showCatalog" class="space-y-1.5">
          <label class="text-sm font-medium">{{ t("sqlLibrary.targetCatalog") }}</label>
          <SearchableSelect
            :model-value="selectedCatalog"
            :options="catalogNames"
            :placeholder="t('editor.selectCatalog')"
            :search-placeholder="t('editor.searchCatalog')"
            :empty-text="t('grid.noSearchResults')"
            :loading-text="t('common.loading')"
            :loading="loadingCatalogOptions[selectedConnectionId] || false"
            allow-custom
            clearable
            trigger-class="h-8 w-full justify-between text-sm"
            content-class="w-[var(--reka-popover-trigger-width)]"
            @update:model-value="selectCatalog"
            @update:open="(isOpen: boolean) => isOpen && loadCatalogs()"
          >
            <template #trigger-label="{ label, loading }">
              <span class="flex min-w-0 flex-1 items-center gap-1.5 text-left">
                <Layers class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span class="truncate">{{ loading ? t("common.loading") : label }}</span>
              </span>
            </template>
          </SearchableSelect>
        </div>
        <div v-if="showDatabase" class="space-y-1.5">
          <label class="text-sm font-medium">{{ t("sqlLibrary.targetDatabase") }}</label>
          <SearchableSelect
            :model-value="selectedDatabase"
            :options="databaseNames"
            :placeholder="t('editor.selectDatabase')"
            :search-placeholder="t('editor.searchDatabase')"
            :empty-text="t('grid.noSearchResults')"
            :loading-text="t('common.loading')"
            :loading="databaseLoading"
            :disabled="!selectedConnection"
            :display-name="formatSelectedDatabaseLabel"
            allow-custom
            clearable
            trigger-class="h-8 w-full justify-between text-sm"
            content-class="w-[var(--reka-popover-trigger-width)]"
            @update:model-value="selectDatabase"
            @update:open="(isOpen: boolean) => isOpen && loadDatabases()"
          >
            <template #trigger-label="{ label, loading }">
              <span class="flex min-w-0 flex-1 items-center gap-1.5 text-left">
                <Database class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span class="truncate">{{ loading ? t("common.loading") : label }}</span>
              </span>
            </template>
          </SearchableSelect>
        </div>
        <div v-if="showSchema" class="space-y-1.5">
          <label class="text-sm font-medium">{{ t("sqlFile.schema") }}</label>
          <SearchableSelect
            :model-value="selectedSchema"
            :options="schemaNames"
            :placeholder="t('editor.selectSchema')"
            :search-placeholder="t('editor.searchSchema')"
            :empty-text="t('grid.noSearchResults')"
            :loading-text="t('common.loading')"
            :loading="schemaLoading"
            :disabled="!selectedConnection"
            allow-custom
            clearable
            trigger-class="h-8 w-full justify-between text-sm"
            content-class="w-[var(--reka-popover-trigger-width)]"
            @update:model-value="(schema) => (selectedSchema = schema)"
            @update:open="(isOpen: boolean) => isOpen && loadSchemas()"
          >
            <template #trigger-label="{ label, loading }">
              <span class="flex min-w-0 flex-1 items-center gap-1.5 text-left">
                <Layers class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span class="truncate">{{ loading ? t("common.loading") : label }}</span>
              </span>
            </template>
          </SearchableSelect>
        </div>
      </div>
      <p v-else class="py-4 text-sm text-muted-foreground">{{ t("sqlLibrary.noTargetConnection") }}</p>
      <DialogFooter class="sm:justify-between">
        <Button v-if="hasDirectBinding" data-sql-folder-target-clear variant="ghost" size="sm" class="text-muted-foreground hover:text-destructive" @click="emit('clear')">
          <X class="mr-1 h-3.5 w-3.5" />
          {{ t("sqlFileTree.clearFolderDefaultTarget") }}
        </Button>
        <span v-else />
        <div class="flex items-center justify-end gap-2">
          <Button variant="outline" size="sm" @click="emit('update:open', false)">{{ t("common.cancel") }}</Button>
          <Button data-sql-folder-target-confirm size="sm" :disabled="!canConfirm" @click="confirm">{{ t("common.save") }}</Button>
        </div>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
