<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { ArrowLeft, FolderPlus, Loader2, RefreshCw, SlidersHorizontal, Square, X } from "@lucide/vue";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { HelpTooltip } from "@/components/ui/tooltip";
import type { ConnectionConfig } from "@/types/database";
import { GLOBAL_SEARCH_INDEX_MAX_ITEMS_PRESETS, type GlobalSearchItemType, type GlobalSearchItemTypes, type GlobalSearchMatchMode } from "@/lib/globalSearch/globalSearchSettings";
import type { QuickOpenIndexStatus } from "@/lib/quickOpen/quickOpenIndex";

export type SearchSettingsTab = "general" | "indexes" | "files";
type IndexStatusFilter = "all" | "ready" | "not-built" | "attention";

const props = defineProps<{
  matchMode: GlobalSearchMatchMode;
  showQuickFilters: boolean;
  enabledSearchItemTypes: GlobalSearchItemTypes;
  indexableConnections: ConnectionConfig[];
  metadataIndexStatuses: Record<string, QuickOpenIndexStatus>;
  indexBusyConnection: string | null;
  indexColumns: boolean;
  indexMaxItems: number;
  searchRoots: string[];
  extensionsInput: string;
  savedExtensions: string;
}>();

const emit = defineEmits<{
  back: [];
  "update:matchMode": [value: GlobalSearchMatchMode];
  "update:showQuickFilters": [value: boolean];
  "update:itemType": [type: GlobalSearchItemType, enabled: boolean];
  enableAllItemTypes: [];
  "update:indexColumns": [value: boolean];
  "update:indexMaxItems": [value: number];
  buildIndex: [connectionId: string];
  buildAllIndexes: [];
  cancelIndexBuild: [];
  clearIndex: [connectionId: string];
  addSearchDirectory: [];
  removeSearchRoot: [root: string];
  "update:extensionsInput": [value: string];
  saveExtensions: [];
  resetDefaults: [scope: "general" | "indexes" | "files"];
}>();

const { t } = useI18n();

const activeTab = ref<SearchSettingsTab>("general");
const indexConnectionFilter = ref("");
const indexStatusFilter = ref<IndexStatusFilter>("all");

const settingsTabs: Array<{ id: SearchSettingsTab; label: string }> = [
  { id: "general", label: "quickOpen.settingsGeneral" },
  { id: "indexes", label: "quickOpen.settingsIndexes" },
  { id: "files", label: "quickOpen.settingsFiles" },
];

const searchItemTypeDefinitions: Array<{ id: GlobalSearchItemType; label: string; description: string }> = [
  { id: "connection", label: "quickOpen.itemTypeConnections", description: "quickOpen.itemTypeConnectionsHint" },
  { id: "database", label: "quickOpen.itemTypeDatabases", description: "quickOpen.itemTypeDatabasesHint" },
  { id: "schema", label: "quickOpen.itemTypeSchemas", description: "quickOpen.itemTypeSchemasHint" },
  { id: "table", label: "quickOpen.itemTypeTables", description: "quickOpen.itemTypeTablesHint" },
  { id: "view", label: "quickOpen.itemTypeViews", description: "quickOpen.itemTypeViewsHint" },
  { id: "routine", label: "quickOpen.itemTypeRoutines", description: "quickOpen.itemTypeRoutinesHint" },
  { id: "column", label: "quickOpen.itemTypeColumns", description: "quickOpen.itemTypeColumnsHint" },
  { id: "file", label: "quickOpen.itemTypeFiles", description: "quickOpen.itemTypeFilesHint" },
  { id: "content", label: "quickOpen.itemTypeContent", description: "quickOpen.itemTypeContentHint" },
  { id: "setting", label: "quickOpen.itemTypeSettings", description: "quickOpen.itemTypeSettingsHint" },
  { id: "command", label: "quickOpen.itemTypeCommands", description: "quickOpen.itemTypeCommandsHint" },
];

const indexStatusFilterOptions: Array<{ id: IndexStatusFilter; label: string }> = [
  { id: "all", label: "quickOpen.indexFilterAll" },
  { id: "ready", label: "quickOpen.indexFilterReady" },
  { id: "not-built", label: "quickOpen.indexFilterNotBuilt" },
  { id: "attention", label: "quickOpen.indexFilterAttention" },
];

const allItemTypesEnabled = computed(() => searchItemTypeDefinitions.every((item) => props.enabledSearchItemTypes[item.id] !== false));

const extensionsDirty = computed(() => props.extensionsInput.trim() !== props.savedExtensions.trim());

const filteredIndexableConnections = computed(() => {
  const query = indexConnectionFilter.value.trim().toLocaleLowerCase();
  return props.indexableConnections.filter((connection) => {
    if (query && !connection.name.toLocaleLowerCase().includes(query)) return false;
    const state = indexStatusState(connection.id);
    if (indexStatusFilter.value === "ready") return state === "ready";
    if (indexStatusFilter.value === "not-built") return state === "not-built";
    if (indexStatusFilter.value === "attention") return state === "failed" || state === "partial";
    return true;
  });
});

const indexProgressSummary = computed(() => {
  let ready = 0;
  let building = 0;
  let failed = 0;
  let itemCount = 0;
  const buildingNames: string[] = [];
  for (const connection of props.indexableConnections) {
    const status = props.metadataIndexStatuses[connection.id];
    if (status?.state === "ready") ready += 1;
    if (status?.state === "building") {
      building += 1;
      buildingNames.push(connection.name);
    }
    if (status?.state === "failed" || status?.state === "partial") failed += 1;
    itemCount += status?.itemCount ?? 0;
  }
  const total = props.indexableConnections.length;
  const processed = ready + failed;
  return {
    total,
    ready,
    building,
    failed,
    processed,
    itemCount,
    buildingNames,
    percent: total === 0 ? 0 : Math.round((processed / total) * 100),
  };
});

const isBuildingAnyIndex = computed(() => props.indexBusyConnection === "__all__" || indexProgressSummary.value.building > 0);

function indexStatusState(connectionId: string): QuickOpenIndexStatus["state"] {
  return props.metadataIndexStatuses[connectionId]?.state ?? "not-built";
}

function canClearIndex(connectionId: string): boolean {
  const status = props.metadataIndexStatuses[connectionId];
  const state = status?.state ?? "not-built";
  return state === "ready" || state === "partial" || (state === "failed" && (status?.itemCount ?? 0) > 0);
}

function indexStatusLabel(connectionId: string): string {
  const state = indexStatusState(connectionId);
  return t(`quickOpen.index${state === "not-built" ? "NotBuilt" : state === "building" ? "Building" : state === "ready" ? "Ready" : state === "partial" ? "Partial" : "Failed"}`);
}

function indexStatusTime(connectionId: string): string {
  const capturedAt = props.metadataIndexStatuses[connectionId]?.capturedAt;
  if (!capturedAt) return "";
  return new Date(capturedAt).toLocaleString();
}

function indexStatusError(connectionId: string): string {
  const status = props.metadataIndexStatuses[connectionId];
  if (!status || (status.state !== "failed" && status.state !== "partial")) return "";
  return status.error?.trim() ?? "";
}

function indexBadgeVariant(connectionId: string): "secondary" | "destructive" | "outline" {
  const state = indexStatusState(connectionId);
  if (state === "failed") return "destructive";
  if (state === "ready" || state === "building") return "secondary";
  return "outline";
}

function indexBadgeClass(connectionId: string): string {
  const state = indexStatusState(connectionId);
  if (state === "ready") return "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400";
  if (state === "partial") return "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400";
  if (state === "building") return "border-primary/30 bg-primary/10 text-primary";
  if (state === "not-built") return "text-muted-foreground";
  return "";
}

function indexBuildProgressText(connectionId: string): string {
  const status = props.metadataIndexStatuses[connectionId];
  if (status?.state !== "building" || !status.progress) return "";
  const { scannedTables, totalTables, collectedItems } = status.progress;
  if (totalTables > 0) {
    return t("quickOpen.indexBuildProgressTables", {
      scanned: scannedTables.toLocaleString(),
      total: totalTables.toLocaleString(),
      items: collectedItems.toLocaleString(),
    });
  }
  return t("quickOpen.indexBuildDiscovering");
}

function handleResetDefaults(): void {
  emit("resetDefaults", activeTab.value);
}
</script>

<template>
  <div class="flex h-full min-h-0 flex-1 flex-col bg-background">
    <!-- Header aligned with EditorSettingsDialog -->
    <div class="flex shrink-0 items-center justify-between gap-3 border-b px-4 py-3 pr-12">
      <div class="flex min-w-0 items-center gap-2">
        <Button type="button" variant="ghost" size="icon-sm" :aria-label="t('common.back')" :title="t('common.back')" @click="emit('back')">
          <ArrowLeft class="h-4 w-4" />
        </Button>
        <SlidersHorizontal class="h-4 w-4 shrink-0 text-muted-foreground" />
        <h2 class="truncate text-base leading-none font-medium cn-font-heading text-foreground">
          {{ t("quickOpen.searchSettings") }}
        </h2>
      </div>
    </div>

    <!-- Two-column body aligned with EditorSettingsDialog -->
    <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden px-4 py-3 lg:flex-row">
      <nav class="flex min-h-0 shrink-0 gap-1 overflow-x-auto border-b pb-3 lg:w-44 lg:flex-col lg:overflow-x-hidden lg:overflow-y-auto lg:border-b-0 lg:border-r lg:pb-0 lg:pr-3" :aria-label="t('quickOpen.settingsNavigation')">
        <button
          v-for="tab in settingsTabs"
          :key="tab.id"
          type="button"
          :aria-current="activeTab === tab.id ? 'page' : undefined"
          :class="['w-auto shrink-0 whitespace-nowrap rounded-md px-3 py-2 text-left text-sm transition-colors lg:w-full', activeTab === tab.id ? 'bg-primary text-primary-foreground shadow-sm' : 'text-muted-foreground hover:bg-muted hover:text-foreground']"
          @click="activeTab = tab.id"
        >
          {{ t(tab.label) }}
        </button>
      </nav>

      <div data-settings-content class="flex min-w-0 min-h-0 flex-1 flex-col overflow-hidden pl-1">
        <!-- Tab 1: General & Search Item Types -->
        <section v-if="activeTab === 'general'" class="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto py-1 pr-2">
          <div class="space-y-2">
            <div class="flex items-center gap-2">
              <Label>{{ t("quickOpen.matchMode") }}</Label>
              <HelpTooltip :label="t('quickOpen.matchMode')">
                {{ t("quickOpen.matchModeHint") }}
              </HelpTooltip>
            </div>
            <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <Button type="button" variant="outline" class="h-auto min-w-0 items-start justify-start overflow-hidden whitespace-normal border p-3" :class="props.matchMode === 'precise' ? 'dbx-choice-selected' : ''" @click="emit('update:matchMode', 'precise')">
                <div class="w-full min-w-0 text-left">
                  <div class="text-sm font-medium">{{ t("quickOpen.matchModePrecise") }}</div>
                  <p class="mt-1 text-xs font-normal leading-relaxed text-muted-foreground">{{ t("quickOpen.matchModePreciseHint") }}</p>
                </div>
              </Button>
              <Button type="button" variant="outline" class="h-auto min-w-0 items-start justify-start overflow-hidden whitespace-normal border p-3" :class="props.matchMode === 'enhanced' ? 'dbx-choice-selected' : ''" @click="emit('update:matchMode', 'enhanced')">
                <div class="w-full min-w-0 text-left">
                  <div class="text-sm font-medium">{{ t("quickOpen.matchModeEnhanced") }}</div>
                  <p class="mt-1 text-xs font-normal leading-relaxed text-muted-foreground">{{ t("quickOpen.matchModeEnhancedHint") }}</p>
                </div>
              </Button>
            </div>
          </div>

          <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
            <div class="min-w-0 space-y-0.5">
              <Label for="quick-open-show-quick-filters" class="cursor-pointer">{{ t("quickOpen.showQuickFilters") }}</Label>
              <p class="text-xs text-muted-foreground">{{ t("quickOpen.showQuickFiltersHint") }}</p>
            </div>
            <Switch id="quick-open-show-quick-filters" :model-value="props.showQuickFilters" @update:model-value="emit('update:showQuickFilters', Boolean($event))" />
          </div>

          <Separator />

          <div class="space-y-3">
            <div class="flex items-start justify-between gap-3">
              <div class="space-y-0.5">
                <Label>{{ t("quickOpen.searchItemTypes") }}</Label>
                <p class="text-xs text-muted-foreground">{{ t("quickOpen.searchItemTypesHint") }}</p>
              </div>
              <Button type="button" variant="outline" size="xs" :disabled="allItemTypesEnabled" @click="emit('enableAllItemTypes')">
                {{ t("quickOpen.itemTypesEnableAll") }}
              </Button>
            </div>
            <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div v-for="item in searchItemTypeDefinitions" :key="item.id" class="settings-item flex items-center justify-between gap-3 rounded-md border bg-muted/20 px-3 py-2">
                <div class="min-w-0 space-y-0.5">
                  <Label :for="`quick-open-item-type-${item.id}`" class="cursor-pointer text-xs font-medium">{{ t(item.label) }}</Label>
                  <p class="text-[11px] leading-4 text-muted-foreground">{{ t(item.description) }}</p>
                </div>
                <Switch :id="`quick-open-item-type-${item.id}`" :model-value="props.enabledSearchItemTypes[item.id] !== false" size="sm" @update:model-value="emit('update:itemType', item.id, Boolean($event))" />
              </div>
            </div>
          </div>
        </section>

        <!-- Tab 2: Database Search Indexes -->
        <section v-else-if="activeTab === 'indexes'" class="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden py-1 pr-1">
          <div class="flex shrink-0 flex-wrap items-start justify-between gap-3">
            <div class="min-w-0 space-y-0.5">
              <div class="flex items-center gap-1.5">
                <Label>{{ t("quickOpen.indexManagement") }}</Label>
                <HelpTooltip :label="t('quickOpen.indexBuildInfoTitle')">
                  {{ t("quickOpen.indexBuildInfoDescription") }}
                </HelpTooltip>
              </div>
              <p class="text-xs text-muted-foreground">{{ t("quickOpen.indexManagementHint") }}</p>
            </div>
            <Button v-if="isBuildingAnyIndex" type="button" size="sm" variant="outline" @click="emit('cancelIndexBuild')">
              <Square class="h-3 w-3" />
              {{ t("quickOpen.indexStopBuild") }}
            </Button>
            <Button v-else type="button" size="sm" :disabled="!!props.indexBusyConnection || props.indexableConnections.length === 0" @click="emit('buildAllIndexes')">
              <RefreshCw class="h-3.5 w-3.5" />
              {{ t("quickOpen.indexBuildAll") }}
            </Button>
          </div>

          <div class="shrink-0 grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div class="settings-item flex items-center justify-between gap-3 rounded-md border bg-muted/20 px-3 py-2">
              <div class="min-w-0 space-y-0.5">
                <Label for="quick-open-index-columns" class="cursor-pointer text-xs font-medium">{{ t("quickOpen.indexColumnsLabel") }}</Label>
                <p class="text-[11px] leading-4 text-muted-foreground">{{ t("quickOpen.indexColumnsHint") }}</p>
              </div>
              <Switch id="quick-open-index-columns" :model-value="props.indexColumns" size="sm" @update:model-value="emit('update:indexColumns', Boolean($event))" />
            </div>
            <div class="settings-item flex flex-col justify-between gap-1.5 rounded-md border bg-muted/20 px-3 py-2">
              <div class="flex items-center justify-between gap-2">
                <Label class="text-xs font-medium">{{ t("quickOpen.indexMaxItemsLabel") }}</Label>
                <HelpTooltip :label="t('quickOpen.indexMaxItemsLabel')">
                  {{ t("quickOpen.indexMaxItemsHint") }}
                </HelpTooltip>
              </div>
              <div class="flex flex-wrap items-center gap-1" role="group" :aria-label="t('quickOpen.indexMaxItemsLabel')">
                <Button v-for="preset in GLOBAL_SEARCH_INDEX_MAX_ITEMS_PRESETS" :key="preset" type="button" size="xs" :variant="props.indexMaxItems === preset ? 'default' : 'outline'" class="tabular-nums" @click="emit('update:indexMaxItems', preset)">
                  {{ preset.toLocaleString() }}
                </Button>
              </div>
            </div>
          </div>

          <div v-if="props.indexableConnections.length > 0" class="shrink-0 rounded-md border bg-muted/20 px-3 py-2.5">
            <div class="flex items-start justify-between gap-4">
              <div class="min-w-0">
                <div class="text-xs font-medium text-foreground">{{ t("quickOpen.indexProgressTitle") }}</div>
                <div class="mt-0.5 text-xs text-muted-foreground">
                  {{ t("quickOpen.indexProgressConnections", { completed: indexProgressSummary.processed, total: indexProgressSummary.total }) }}
                </div>
              </div>
              <div class="shrink-0 text-right">
                <div class="text-sm font-semibold tabular-nums text-foreground">{{ indexProgressSummary.itemCount.toLocaleString() }}</div>
                <div class="text-[11px] text-muted-foreground">{{ t("quickOpen.indexProgressItems") }}</div>
              </div>
            </div>
            <div class="mt-2.5 h-1.5 overflow-hidden rounded-full bg-muted">
              <div class="h-full rounded-full bg-primary transition-[width] duration-300" :style="{ width: `${indexProgressSummary.percent}%` }" />
            </div>
            <div class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              <span v-if="indexProgressSummary.buildingNames.length === 1" class="inline-flex items-center gap-1.5 text-primary">
                <Loader2 class="h-3 w-3 animate-spin" />
                {{ t("quickOpen.indexBuildingConnection", { name: indexProgressSummary.buildingNames[0] }) }}
              </span>
              <span v-else-if="indexProgressSummary.building > 1" class="inline-flex items-center gap-1.5 text-primary">
                <Loader2 class="h-3 w-3 animate-spin" />
                {{ t("quickOpen.indexProgressBuilding", { count: indexProgressSummary.building }) }}
              </span>
              <span v-if="indexProgressSummary.failed > 0" class="text-destructive">
                {{ t("quickOpen.indexProgressFailed", { count: indexProgressSummary.failed }) }}
              </span>
              <span v-if="indexProgressSummary.building === 0 && indexProgressSummary.failed === 0">
                {{ t("quickOpen.indexProgressReady", { count: indexProgressSummary.ready }) }}
              </span>
            </div>
          </div>

          <div v-if="props.indexableConnections.length === 0" class="rounded-md border border-dashed px-4 py-8 text-center text-xs text-muted-foreground">
            {{ t("quickOpen.indexUnsupported") }}
          </div>
          <template v-else>
            <div class="flex shrink-0 flex-wrap items-center gap-2">
              <Input v-model="indexConnectionFilter" type="search" class="h-8 min-w-[180px] flex-1" :placeholder="t('quickOpen.indexConnectionPlaceholder')" />
              <div class="flex items-center gap-1" role="group" :aria-label="t('quickOpen.indexManagement')">
                <Button v-for="option in indexStatusFilterOptions" :key="option.id" type="button" size="xs" :variant="indexStatusFilter === option.id ? 'default' : 'outline'" @click="indexStatusFilter = option.id">
                  {{ t(option.label) }}
                </Button>
              </div>
            </div>
            <div v-if="filteredIndexableConnections.length === 0" class="rounded-md border border-dashed px-4 py-8 text-center text-xs text-muted-foreground">
              {{ t("quickOpen.indexConnectionNoMatch") }}
            </div>
            <div v-else class="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1">
              <div v-for="connection in filteredIndexableConnections" :key="connection.id" class="settings-item flex flex-wrap items-start justify-between gap-3 rounded-md border bg-muted/20 px-3 py-2.5">
                <div class="min-w-[180px] flex-1 space-y-1">
                  <div class="flex min-w-0 items-center gap-2">
                    <span class="truncate text-sm font-medium text-foreground">{{ connection.name }}</span>
                    <Badge :variant="indexBadgeVariant(connection.id)" :class="indexBadgeClass(connection.id)">
                      <Loader2 v-if="indexStatusState(connection.id) === 'building'" class="h-3 w-3 animate-spin" />
                      {{ indexStatusLabel(connection.id) }}
                    </Badge>
                  </div>
                  <div class="text-xs text-muted-foreground">
                    <span v-if="indexStatusState(connection.id) === 'building' && indexBuildProgressText(connection.id)" class="text-primary">{{ indexBuildProgressText(connection.id) }}</span>
                    <template v-else>
                      <span v-if="props.metadataIndexStatuses[connection.id]?.itemCount">{{ t("quickOpen.indexItems", { count: props.metadataIndexStatuses[connection.id]!.itemCount.toLocaleString() }) }}</span>
                      <span v-if="props.metadataIndexStatuses[connection.id]?.itemCount && indexStatusTime(connection.id)"> · </span>
                      <span v-if="indexStatusTime(connection.id)">{{ t("quickOpen.indexLastBuilt", { time: indexStatusTime(connection.id) }) }}</span>
                    </template>
                  </div>
                  <p v-if="indexStatusError(connection.id)" class="truncate text-xs" :class="indexStatusState(connection.id) === 'failed' ? 'text-destructive' : 'text-amber-600 dark:text-amber-400'" :title="indexStatusError(connection.id)">
                    {{ indexStatusError(connection.id) }}
                  </p>
                </div>
                <div class="flex shrink-0 items-center gap-1.5">
                  <Button type="button" size="sm" variant="outline" :disabled="!!props.indexBusyConnection" @click="emit('buildIndex', connection.id)">
                    {{ indexStatusState(connection.id) === "ready" || indexStatusState(connection.id) === "partial" ? t("quickOpen.indexRebuild") : t("quickOpen.indexBuild") }}
                  </Button>
                  <Button v-if="canClearIndex(connection.id)" type="button" size="sm" variant="ghost" :disabled="!!props.indexBusyConnection" @click="emit('clearIndex', connection.id)">
                    {{ t("quickOpen.indexClear") }}
                  </Button>
                </div>
              </div>
            </div>
          </template>
        </section>

        <!-- Tab 3: File Search -->
        <section v-else class="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto py-1 pr-2">
          <div class="space-y-2.5">
            <div class="flex items-start justify-between gap-3">
              <div class="min-w-0 space-y-0.5">
                <Label>{{ t("quickOpen.searchRoots") }}</Label>
                <p class="text-xs text-muted-foreground">{{ t("quickOpen.fileSearchSettingsHint") }}</p>
              </div>
              <Button type="button" variant="outline" size="sm" @click="emit('addSearchDirectory')">
                <FolderPlus class="h-3.5 w-3.5" />
                {{ t("quickOpen.addDirectory") }}
              </Button>
            </div>
            <div v-if="props.searchRoots.length === 0" class="rounded-md border border-dashed px-4 py-6 text-center text-xs text-muted-foreground">
              {{ t("quickOpen.noRootsConfigured") }}
            </div>
            <div v-else class="space-y-1.5">
              <div v-for="root in props.searchRoots" :key="root" class="settings-item flex items-center justify-between gap-2 rounded-md border bg-muted/20 px-3 py-2">
                <span class="min-w-0 flex-1 truncate font-mono text-xs text-foreground" :title="root">{{ root }}</span>
                <Button type="button" variant="ghost" size="icon-xs" :title="t('quickOpen.removePath')" :aria-label="t('quickOpen.removePath')" @click="emit('removeSearchRoot', root)">
                  <X class="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          </div>

          <Separator />

          <div class="space-y-2">
            <Label for="quick-open-extensions-input">{{ t("quickOpen.searchExtensions") }}</Label>
            <div class="flex items-center gap-2">
              <Input
                id="quick-open-extensions-input"
                :model-value="props.extensionsInput"
                type="text"
                class="h-8 flex-1"
                :placeholder="t('quickOpen.extensionsPlaceholder')"
                @update:model-value="emit('update:extensionsInput', String($event))"
                @keydown.enter.prevent="extensionsDirty && emit('saveExtensions')"
              />
              <Button type="button" size="sm" :disabled="!extensionsDirty" @click="emit('saveExtensions')">
                {{ t("quickOpen.apply") }}
              </Button>
            </div>
            <p class="text-xs text-muted-foreground">{{ t("quickOpen.searchExtensionsHint") }}</p>
          </div>
        </section>
      </div>
    </div>

    <!-- Footer aligned with EditorSettingsDialog -->
    <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border/60 bg-background px-4 py-3">
      <div class="flex min-w-0 items-center gap-3">
        <Button type="button" variant="outline" size="sm" @click="handleResetDefaults">
          {{ t("settings.resetDefaults") }}
        </Button>
        <span class="text-xs text-muted-foreground">{{ t("quickOpen.settingsAutoSaveHint") }}</span>
      </div>
      <Button type="button" size="sm" @click="emit('back')">
        {{ t("quickOpen.backToSearch") }}
      </Button>
    </div>
  </div>
</template>
