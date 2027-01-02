<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ChevronDown, ChevronUp, Database, Loader2, RefreshCw, Search, Server, X } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ConnectionConfig } from "@/types/database";
import { isScopeTargetCoveredByMcp, normalizeMaskingScopeTargets, type MaskingVisibleConnectionItem, type McpMaskingDatabaseMode, type McpMaskingScopeTarget } from "@/lib/mcp/mcpMasking";

const BATCH_SIZE = 100;
const COLLAPSED_GROUP_ROWS = 2;
const COLLAPSED_DB_PREVIEW_LIMIT = 4;

const props = withDefaults(
  defineProps<{
    modelValue: readonly McpMaskingScopeTarget[];
    visibleConnections: readonly MaskingVisibleConnectionItem[];
    onlyMcpChannelActive?: boolean;
    defaultOnlyShowMcpOpen?: boolean;
    disabled?: boolean;
    loadDatabases?: (connection: ConnectionConfig) => Promise<string[]>;
    /** Shared session cache across pickers in the settings dialog. */
    databaseCache?: Map<string, string[]>;
  }>(),
  {
    onlyMcpChannelActive: false,
    defaultOnlyShowMcpOpen: false,
    disabled: false,
    loadDatabases: undefined,
    databaseCache: undefined,
  },
);

const emit = defineEmits<{
  "update:modelValue": [value: McpMaskingScopeTarget[]];
}>();

const { t } = useI18n();
const localCache = reactive(new Map<string, string[]>());
const cache = computed(() => props.databaseCache ?? localCache);
const cacheVersion = ref(0);

const connSearch = ref("");
const onlyShowMcpOpen = ref(props.defaultOnlyShowMcpOpen);
const dbSearch = ref("");
const manualPattern = ref("");
const manualError = ref("");
const activeConnectionId = ref<string>("");
const dbListScrollRef = ref<HTMLDivElement | null>(null);
const renderLimit = ref(BATCH_SIZE);

const loadingConnectionId = ref<string | null>(null);
const loadError = ref("");
const loadedConnectionIds = ref<Set<string>>(new Set());
const showAllSummaryGroups = ref(false);
const expandedGroupIds = ref<Set<string>>(new Set());
let loadRevision = 0;

onBeforeUnmount(() => {
  ++loadRevision;
});

const normalizedTargets = computed(() => normalizeMaskingScopeTargets(props.modelValue));
const targetByConnId = computed(() => {
  const map = new Map<string, McpMaskingScopeTarget>();
  for (const item of normalizedTargets.value) map.set(item.connectionId, item);
  return map;
});

const hasMcpOpenMetadata = computed(() => props.visibleConnections.some((item) => item.mcpVisible !== undefined));
const mcpOpenCount = computed(() => props.visibleConnections.filter((item) => item.mcpVisible).length);

const filteredConnections = computed(() => {
  const q = connSearch.value.trim().toLocaleLowerCase();
  return props.visibleConnections.filter((item) => {
    if (onlyShowMcpOpen.value && !item.mcpVisible) return false;
    if (!q) return true;
    return item.connection.name.toLocaleLowerCase().includes(q) || item.connection.db_type.toLocaleLowerCase().includes(q) || item.groupPath.toLocaleLowerCase().includes(q);
  });
});

const activeItem = computed(() => props.visibleConnections.find((item) => item.connection.id === activeConnectionId.value) ?? null);
const activeTarget = computed(() => (activeItem.value ? (targetByConnId.value.get(activeItem.value.connection.id) ?? null) : null));
const activeMode = computed<McpMaskingDatabaseMode | "none">(() => {
  if (!activeTarget.value) return "none";
  return activeTarget.value.databaseMode;
});

watch(
  () => props.defaultOnlyShowMcpOpen,
  (val) => {
    onlyShowMcpOpen.value = Boolean(val);
  },
);

watch(
  [() => props.visibleConnections, filteredConnections],
  ([items, filtered]) => {
    const pool = filtered.length > 0 ? filtered : items;
    if (!pool.length) {
      activeConnectionId.value = "";
      return;
    }
    if (!pool.some((item) => item.connection.id === activeConnectionId.value)) {
      const firstSelected = pool.find((item) => targetByConnId.value.has(item.connection.id));
      activeConnectionId.value = (firstSelected ?? pool[0]).connection.id;
    }
  },
  { immediate: true },
);

watch(dbSearch, () => {
  renderLimit.value = BATCH_SIZE;
  if (dbListScrollRef.value) dbListScrollRef.value.scrollTop = 0;
});

watch(activeConnectionId, () => {
  dbSearch.value = "";
  manualPattern.value = "";
  manualError.value = "";
  loadError.value = "";
  renderLimit.value = BATCH_SIZE;
  if (dbListScrollRef.value) dbListScrollRef.value.scrollTop = 0;
  // On-demand only: if this connection is ALREADY configured with `selected`
  // databases, load its database list on focus; if it is unselected or `all`,
  // do NOT issue any database query until the user switches to `selected`!
  if (activeTarget.value?.databaseMode === "selected") {
    void ensureDatabasesLoaded(false);
  }
});

const discoveredDatabases = computed<string[]>(() => {
  void cacheVersion.value;
  const item = activeItem.value;
  if (!item) return [];
  const cached = cache.value.get(item.connection.id);
  if (cached) return cached;
  if (item.allowedDatabases.length > 0) {
    return [...item.allowedDatabases].sort((a, b) => a.localeCompare(b));
  }
  return [];
});

const allCandidateDatabases = computed<string[]>(() => {
  const selected = activeTarget.value?.databaseMode === "selected" ? activeTarget.value.databases : [];
  return [...new Set([...discoveredDatabases.value, ...selected])].sort((a, b) => a.localeCompare(b));
});

const filteredDatabases = computed<string[]>(() => {
  const q = dbSearch.value.trim().toLocaleLowerCase();
  if (!q) return allCandidateDatabases.value;
  return allCandidateDatabases.value.filter((name) => name.toLocaleLowerCase().includes(q));
});

const visibleBatchDatabases = computed<string[]>(() => filteredDatabases.value.slice(0, renderLimit.value));

const selectedDbSet = computed<Set<string>>(() => {
  if (activeTarget.value?.databaseMode !== "selected") return new Set();
  return new Set(activeTarget.value.databases);
});

const allFilteredChecked = computed<boolean>(() => {
  return filteredDatabases.value.length > 0 && filteredDatabases.value.every((db) => selectedDbSet.value.has(db));
});

const isCurrentConnLoaded = computed<boolean>(() => {
  const item = activeItem.value;
  if (!item) return false;
  return loadedConnectionIds.value.has(item.connection.id) || cache.value.has(item.connection.id);
});

const isCurrentConnLoading = computed<boolean>(() => Boolean(activeItem.value && loadingConnectionId.value === activeItem.value.connection.id));

interface SummaryGroup {
  connectionId: string;
  connectionName: string;
  databaseMode: McpMaskingDatabaseMode;
  databases: string[];
  deleted: boolean;
  mcpInactiveHint: boolean;
}

const summaryGroups = computed<SummaryGroup[]>(() => {
  const visibleMap = new Map(props.visibleConnections.map((item) => [item.connection.id, item]));
  const groups: SummaryGroup[] = [];
  for (const target of normalizedTargets.value) {
    const connItem = visibleMap.get(target.connectionId);
    const deleted = !connItem;
    const connectionName = connItem?.connection.name ?? target.connectionId;
    groups.push({
      connectionId: target.connectionId,
      connectionName,
      databaseMode: target.databaseMode,
      databases: target.databaseMode === "selected" ? target.databases : [],
      deleted,
      mcpInactiveHint: !deleted && props.onlyMcpChannelActive && !isScopeTargetCoveredByMcp(target, connItem),
    });
  }
  return groups;
});

const summaryStats = computed(() => {
  const connections = summaryGroups.value.length;
  let allCount = 0;
  let databases = 0;
  for (const group of summaryGroups.value) {
    if (group.databaseMode === "all") {
      allCount += 1;
    } else {
      databases += group.databases.length;
    }
  }
  return { connections, allCount, databases };
});

const summaryOverviewLabel = computed(() => {
  const { connections, allCount, databases } = summaryStats.value;
  if (connections === 0) {
    return t("settings.mcpMasking.scopeSelectedCount", { count: 0 });
  }
  if (allCount > 0 && databases > 0) {
    return t("settings.mcpMasking.scopeSummaryConnectionsMixed", { connections, allCount, databases });
  }
  if (allCount > 0) {
    return t("settings.mcpMasking.scopeSummaryConnectionsAll", { connections });
  }
  return t("settings.mcpMasking.scopeSummaryConnectionsDbs", { connections, databases });
});

const visibleSummaryGroups = computed(() => (showAllSummaryGroups.value ? summaryGroups.value : summaryGroups.value.slice(0, COLLAPSED_GROUP_ROWS)));
const hiddenGroupCount = computed(() => Math.max(0, summaryGroups.value.length - COLLAPSED_GROUP_ROWS));

function isGroupExpanded(connectionId: string): boolean {
  return expandedGroupIds.value.has(connectionId);
}

function toggleGroupExpanded(connectionId: string) {
  const next = new Set(expandedGroupIds.value);
  if (next.has(connectionId)) {
    next.delete(connectionId);
  } else {
    next.add(connectionId);
  }
  expandedGroupIds.value = next;
}

watch(
  summaryGroups,
  (groups) => {
    if (groups.length <= COLLAPSED_GROUP_ROWS) {
      showAllSummaryGroups.value = false;
    }
    if (expandedGroupIds.value.size > 0) {
      const validIds = new Set(groups.filter((g) => g.databases.length > 0).map((g) => g.connectionId));
      const pruned = new Set([...expandedGroupIds.value].filter((id) => validIds.has(id)));
      if (pruned.size !== expandedGroupIds.value.size) {
        expandedGroupIds.value = pruned;
      }
    }
  },
  { immediate: false },
);

function updateTargets(next: McpMaskingScopeTarget[]) {
  if (props.disabled) return;
  emit("update:modelValue", normalizeMaskingScopeTargets(next));
}

async function ensureDatabasesLoaded(force: boolean) {
  const item = activeItem.value;
  if (!item || !props.loadDatabases) return;
  if (!force && cache.value.has(item.connection.id)) {
    const nextSet = new Set(loadedConnectionIds.value);
    nextSet.add(item.connection.id);
    loadedConnectionIds.value = nextSet;
    return;
  }
  const connId = item.connection.id;
  const revision = ++loadRevision;
  loadingConnectionId.value = connId;
  loadError.value = "";
  try {
    const names = await props.loadDatabases(item.connection);
    if (revision !== loadRevision) return;
    const sorted = [...new Set(names.map((n) => n.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    cache.value.set(connId, sorted);
    ++cacheVersion.value;
    const nextSet = new Set(loadedConnectionIds.value);
    nextSet.add(connId);
    loadedConnectionIds.value = nextSet;
  } catch (error) {
    if (revision === loadRevision) {
      loadError.value = error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (revision === loadRevision) {
      loadingConnectionId.value = null;
    }
  }
}

function toggleConnectionCheckbox(connId: string, checked: boolean) {
  if (props.disabled) return;
  activeConnectionId.value = connId;
  const others = normalizedTargets.value.filter((item) => item.connectionId !== connId);
  if (checked) {
    // 1-click full connection selection: ZERO database fetch request!
    updateTargets([...others, { connectionId: connId, databaseMode: "all", databases: [] }]);
  } else {
    updateTargets(others);
  }
}

function setConnectionDatabaseMode(mode: McpMaskingDatabaseMode) {
  const item = activeItem.value;
  if (!item || props.disabled) return;
  const connId = item.connection.id;
  const others = normalizedTargets.value.filter((t) => t.connectionId !== connId);
  if (mode === "all") {
    updateTargets([...others, { connectionId: connId, databaseMode: "all", databases: [] }]);
    return;
  }
  // Switching to `selected` triggers on-demand database loading for this connection.
  void ensureDatabasesLoaded(false);
  const existing = targetByConnId.value.get(connId);
  if (existing?.databaseMode === "selected" && existing.databases.length > 0) {
    return;
  }
  // Pre-select first allowed database if available, or wait for user to check databases.
  const seed = discoveredDatabases.value.length === 1 ? [discoveredDatabases.value[0]] : [];
  if (seed.length > 0) {
    updateTargets([...others, { connectionId: connId, databaseMode: "selected", databases: seed }]);
  } else if (existing) {
    updateTargets(others);
  }
}

const forceSelectedPaneForConnId = ref<string | null>(null);
const effectiveRightMode = computed<"all" | "selected">(() => {
  if (activeTarget.value?.databaseMode === "selected") return "selected";
  if (forceSelectedPaneForConnId.value && forceSelectedPaneForConnId.value === activeConnectionId.value) return "selected";
  return "all";
});

function switchRightPaneMode(mode: "all" | "selected") {
  if (!activeItem.value || props.disabled) return;
  if (mode === "all") {
    forceSelectedPaneForConnId.value = null;
    setConnectionDatabaseMode("all");
  } else {
    forceSelectedPaneForConnId.value = activeItem.value.connection.id;
    const connId = activeItem.value.connection.id;
    if (targetByConnId.value.get(connId)?.databaseMode === "all") {
      // Clear full-connection wildcard so user picks specific databases cleanly.
      updateTargets(normalizedTargets.value.filter((t) => t.connectionId !== connId));
    }
    void ensureDatabasesLoaded(false);
  }
}

function toggleDatabase(dbName: string, checked: boolean) {
  const item = activeItem.value;
  if (!item || props.disabled) return;
  const connId = item.connection.id;
  forceSelectedPaneForConnId.value = connId;
  const current = targetByConnId.value.get(connId);
  const baseList = current?.databaseMode === "selected" ? current.databases : [];
  const nextDbs = checked ? [...new Set([...baseList, dbName])] : baseList.filter((d) => d !== dbName);
  const others = normalizedTargets.value.filter((t) => t.connectionId !== connId);
  if (nextDbs.length > 0) {
    updateTargets([...others, { connectionId: connId, databaseMode: "selected", databases: nextDbs }]);
  } else {
    updateTargets(others);
  }
}

function toggleAllSearchResults(checked: boolean) {
  const item = activeItem.value;
  if (!item || props.disabled || !filteredDatabases.value.length) return;
  const connId = item.connection.id;
  forceSelectedPaneForConnId.value = connId;
  const current = targetByConnId.value.get(connId);
  const baseList = current?.databaseMode === "selected" ? current.databases : [];
  const matchedSet = new Set(filteredDatabases.value);
  const nextDbs = checked ? [...new Set([...baseList, ...filteredDatabases.value])] : baseList.filter((d) => !matchedSet.has(d));
  const others = normalizedTargets.value.filter((t) => t.connectionId !== connId);
  if (nextDbs.length > 0) {
    updateTargets([...others, { connectionId: connId, databaseMode: "selected", databases: nextDbs }]);
  } else {
    updateTargets(others);
  }
}

function addManualDatabase() {
  const raw = manualPattern.value.trim();
  const item = activeItem.value;
  if (!raw || !item || props.disabled) return;
  const tokens = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!tokens.length) return;
  const connId = item.connection.id;
  forceSelectedPaneForConnId.value = connId;
  const current = targetByConnId.value.get(connId);
  const baseList = current?.databaseMode === "selected" ? current.databases : [];
  const nextDbs = [...new Set([...baseList, ...tokens])];
  const others = normalizedTargets.value.filter((t) => t.connectionId !== connId);
  updateTargets([...others, { connectionId: connId, databaseMode: "selected", databases: nextDbs }]);
  manualError.value = "";
  manualPattern.value = "";
}

async function showMoreDatabases() {
  const container = dbListScrollRef.value;
  const previousScrollTop = container?.scrollTop ?? 0;
  renderLimit.value += BATCH_SIZE;
  await nextTick();
  if (dbListScrollRef.value) {
    dbListScrollRef.value.scrollTop = previousScrollTop;
  }
}

function focusConnection(connectionId: string) {
  const item = props.visibleConnections.find((entry) => entry.connection.id === connectionId);
  if (!item) return;
  if (onlyShowMcpOpen.value && !item.mcpVisible) {
    onlyShowMcpOpen.value = false;
  }
  activeConnectionId.value = connectionId;
}

function formatCollapsedDbPreview(databases: readonly string[]): string {
  if (databases.length <= COLLAPSED_DB_PREVIEW_LIMIT) {
    return databases.join(", ");
  }
  return `${databases.slice(0, COLLAPSED_DB_PREVIEW_LIMIT).join(", ")} +${databases.length - COLLAPSED_DB_PREVIEW_LIMIT}`;
}

function groupContainerClass(group: SummaryGroup): string {
  if (group.deleted) return "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200";
  if (group.mcpInactiveHint) return "border-dashed bg-muted/35 text-muted-foreground";
  return "bg-muted/45 text-foreground";
}

function groupTooltip(group: SummaryGroup): string {
  if (group.deleted) return t("settings.mcpMasking.scopeConnectionDeletedHint");
  if (group.mcpInactiveHint) return t("settings.mcpMasking.scopeNotOpenToMcpGentleHint");
  if (group.databaseMode === "all") return `${group.connectionName} (${t("settings.mcpAccessTreeDatabaseScopeAll")})`;
  return `${group.connectionName}: ${group.databases.join(", ")}`;
}

function removeConnectionGroup(connectionId: string) {
  if (props.disabled) return;
  updateTargets(normalizedTargets.value.filter((t) => t.connectionId !== connectionId));
}

function removeDatabaseFromGroup(connectionId: string, database: string) {
  if (props.disabled) return;
  const current = targetByConnId.value.get(connectionId);
  if (!current) return;
  const nextDbs = current.databases.filter((d) => d !== database);
  const others = normalizedTargets.value.filter((t) => t.connectionId !== connectionId);
  if (nextDbs.length > 0) {
    updateTargets([...others, { connectionId, databaseMode: "selected", databases: nextDbs }]);
  } else {
    updateTargets(others);
  }
}
</script>

<template>
  <div class="space-y-2.5 rounded-md border bg-background p-3" data-mcp-masking-scope-picker>
    <!-- Top selected summary grouped by connection (max 2 rows by default; each connection expands independently) -->
    <div class="space-y-1.5 border-b pb-2 text-xs">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex min-w-0 items-center gap-1.5">
          <span class="font-medium text-muted-foreground" data-mcp-masking-summary-overview>{{ summaryOverviewLabel }}</span>
          <span v-if="!summaryGroups.length" class="text-muted-foreground">{{ t("settings.mcpMasking.scopeNoneSelectedHint") }}</span>
        </div>
        <div v-if="summaryGroups.length" class="flex shrink-0 items-center gap-2.5">
          <button v-if="hiddenGroupCount > 0 || showAllSummaryGroups" type="button" class="inline-flex items-center gap-0.5 text-xs text-primary hover:underline" data-mcp-masking-summary-toggle @click="showAllSummaryGroups = !showAllSummaryGroups">
            <template v-if="showAllSummaryGroups">
              <span>{{ t("settings.mcpMasking.scopeSummaryCollapse") }}</span>
              <ChevronUp class="size-3.5" />
            </template>
            <template v-else>
              <span>{{ t("settings.mcpMasking.scopeSummaryExpand") }} ({{ t("settings.mcpMasking.scopeSummaryMoreConnections", { count: hiddenGroupCount }) }})</span>
              <ChevronDown class="size-3.5" />
            </template>
          </button>
          <button type="button" class="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline" :disabled="disabled" data-mcp-masking-summary-clear @click="updateTargets([])">
            {{ t("settings.mcpMasking.scopeClearAll") }}
          </button>
        </div>
      </div>

      <!-- Connection-grouped summary list: max 2 rows unless expanded; per-connection expand/collapse button -->
      <div v-if="summaryGroups.length" class="max-h-56 space-y-1 overflow-y-auto pr-0.5" data-mcp-masking-summary-list>
        <div v-for="group in visibleSummaryGroups" :key="group.connectionId" class="rounded border px-2 py-1 text-xs" :class="groupContainerClass(group)" :title="isGroupExpanded(group.connectionId) ? undefined : groupTooltip(group)" :data-mcp-masking-summary-row="group.connectionId">
          <div class="flex min-w-0 items-center gap-2">
            <button type="button" class="flex min-w-0 max-w-48 shrink-0 items-center gap-1 text-left font-mono text-[11px] font-medium hover:underline" :disabled="group.deleted" @click="focusConnection(group.connectionId)">
              <Server class="size-3 shrink-0 text-muted-foreground" />
              <span class="truncate">{{ group.connectionName }}</span>
            </button>
            <span class="shrink-0 rounded bg-background/80 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
              {{ group.databaseMode === "all" ? t("settings.mcpAccessTreeDatabaseScopeAll") : t("settings.mcpMasking.scopeGroupDbCount", { count: group.databases.length }) }}
            </span>
            <span v-if="group.databases.length && !isGroupExpanded(group.connectionId)" class="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
              {{ formatCollapsedDbPreview(group.databases) }}
            </span>
            <div class="ml-auto flex shrink-0 items-center gap-2">
              <button v-if="group.databases.length" type="button" class="inline-flex items-center gap-0.5 text-[11px] text-primary hover:underline" :data-mcp-masking-group-toggle="group.connectionId" @click="toggleGroupExpanded(group.connectionId)">
                <span>{{ t(isGroupExpanded(group.connectionId) ? "settings.mcpMasking.scopeSummaryCollapse" : "settings.mcpMasking.scopeSummaryExpand") }}</span>
                <ChevronUp v-if="isGroupExpanded(group.connectionId)" class="size-3" />
                <ChevronDown v-else class="size-3" />
              </button>
              <button type="button" class="text-muted-foreground hover:text-destructive" :disabled="disabled" :aria-label="t('common.delete')" @click="removeConnectionGroup(group.connectionId)">
                <X class="size-3" />
              </button>
            </div>
          </div>

          <div v-if="group.databases.length && isGroupExpanded(group.connectionId)" class="mt-1.5 flex max-h-28 flex-wrap items-center gap-1 overflow-y-auto border-t border-border/50 pt-1.5" :data-mcp-masking-group-dbs="group.connectionId">
            <span v-for="db in group.databases" :key="`${group.connectionId}::${db}`" class="inline-flex max-w-full items-center gap-1 rounded border bg-background/90 px-1.5 py-0.5 font-mono text-[11px] text-foreground" :data-mcp-masking-summary-db-chip="`${group.connectionId}::${db}`">
              <Database class="size-3 shrink-0 text-muted-foreground" />
              <span class="truncate">{{ db }}</span>
              <button type="button" class="text-muted-foreground hover:text-destructive" :disabled="disabled" :aria-label="t('common.delete')" @click="removeDatabaseFromGroup(group.connectionId, db)">
                <X class="size-3" />
              </button>
            </span>
          </div>
        </div>
      </div>
    </div>

    <!-- Dual-pane high-capacity selector -->
    <div class="grid min-w-0 gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)]">
      <!-- Left pane: All saved connections with MCP badge & quick filter -->
      <section class="flex h-72 min-w-0 flex-col overflow-hidden rounded-md border md:h-[348px]">
        <div class="shrink-0 space-y-1.5 border-b bg-muted/30 p-2.5">
          <div class="flex items-center justify-between gap-2">
            <p class="text-xs font-medium">{{ t("settings.mcpMasking.scopeLeftConnectionsTitle", { count: visibleConnections.length }) }}</p>
            <label v-if="hasMcpOpenMetadata" class="flex cursor-pointer items-center gap-1 text-[11px] text-muted-foreground select-none" data-mcp-masking-filter-mcp-open>
              <input v-model="onlyShowMcpOpen" type="checkbox" class="m-0 size-3 shrink-0" :disabled="disabled" />
              <span>{{ t("settings.mcpMasking.scopeFilterOnlyMcpOpen", { count: mcpOpenCount }) }}</span>
            </label>
          </div>
          <div class="relative">
            <Search class="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input v-model="connSearch" class="h-7 pl-7 text-xs" :placeholder="t('settings.mcpMasking.scopeSearchConnections')" :disabled="disabled" />
          </div>
        </div>
        <div class="min-h-0 flex-1 overflow-y-auto p-1" data-mcp-masking-conn-scroll>
          <div
            v-for="item in filteredConnections"
            :key="item.connection.id"
            class="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-xs transition-colors"
            :class="activeConnectionId === item.connection.id ? 'bg-accent text-accent-foreground' : 'hover:bg-muted/50'"
            :data-mcp-masking-conn="item.connection.id"
            @click="activeConnectionId = item.connection.id"
          >
            <input
              type="checkbox"
              class="m-0 size-3.5 shrink-0"
              :disabled="disabled"
              :checked="targetByConnId.has(item.connection.id)"
              :indeterminate="targetByConnId.get(item.connection.id)?.databaseMode === 'selected'"
              @click.stop
              @change="toggleConnectionCheckbox(item.connection.id, ($event.target as HTMLInputElement).checked)"
            />
            <Server class="size-3.5 shrink-0 text-muted-foreground" />
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-1.5">
                <span class="truncate font-medium" :title="item.connection.name">{{ item.connection.name }}</span>
                <span v-if="item.mcpVisible" class="shrink-0 rounded border border-primary/30 bg-primary/5 px-1 py-0 text-[9px] font-medium text-primary" data-mcp-masking-conn-mcp-badge>MCP</span>
                <span class="shrink-0 font-mono text-[10px] text-muted-foreground">{{ item.connection.db_type }}</span>
              </div>
              <p v-if="item.groupPath" class="truncate text-[10px] text-muted-foreground">{{ item.groupPath }}</p>
            </div>
            <span v-if="targetByConnId.get(item.connection.id)?.databaseMode === 'all'" class="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
              {{ t("settings.mcpAccessTreeDatabaseScopeAll") }}
            </span>
            <span v-else-if="targetByConnId.get(item.connection.id)?.databaseMode === 'selected'" class="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
              {{ t("settings.mcpAccessTreeDatabaseScopeSelected", { count: targetByConnId.get(item.connection.id)?.databases.length ?? 0 }) }}
            </span>
          </div>
          <p v-if="!filteredConnections.length" class="p-4 text-center text-xs text-muted-foreground">
            {{ t(visibleConnections.length ? "settings.mcpAccessTreeNoMatch" : "settings.mcpMasking.scopeNoVisibleConnections") }}
          </p>
        </div>
      </section>

      <!-- Right pane: On-demand & 100-per-batch Database Selector -->
      <section class="flex min-w-0 flex-col overflow-hidden rounded-md border md:h-[348px]">
        <template v-if="activeItem">
          <div class="shrink-0 space-y-2 border-b bg-muted/30 p-2.5">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <p class="truncate text-xs font-medium" :title="activeItem.connection.name">
                {{ t("settings.mcpAccessTreePickerTitle", { name: activeItem.connection.name }) }}
              </p>
              <div class="flex rounded border bg-background p-0.5 text-[11px]" role="radiogroup">
                <button
                  type="button"
                  role="radio"
                  class="rounded px-2 py-0.5 transition-colors"
                  :class="effectiveRightMode === 'all' ? (activeMode === 'all' ? 'bg-primary/10 font-medium text-primary' : 'bg-muted font-medium text-foreground') : 'text-muted-foreground hover:text-foreground'"
                  :aria-checked="effectiveRightMode === 'all'"
                  :disabled="disabled"
                  @click="switchRightPaneMode('all')"
                >
                  {{ t("settings.mcpMasking.scopeAllOpenDatabases") }}
                </button>
                <button
                  type="button"
                  role="radio"
                  class="rounded px-2 py-0.5 transition-colors"
                  :class="effectiveRightMode === 'selected' ? 'bg-primary/10 font-medium text-primary' : 'text-muted-foreground hover:text-foreground'"
                  :aria-checked="effectiveRightMode === 'selected'"
                  :disabled="disabled"
                  data-mcp-masking-mode-selected
                  @click="switchRightPaneMode('selected')"
                >
                  {{ t("settings.mcpMasking.scopePickSpecificDatabases") }}
                </button>
              </div>
            </div>

            <template v-if="effectiveRightMode === 'selected'">
              <div class="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span role="status" class="flex items-center gap-1">
                  <Loader2 v-if="isCurrentConnLoading" class="size-3 animate-spin" />
                  <template v-if="isCurrentConnLoading">{{ t("settings.mcpAccessTreeLoadingDatabases") }}</template>
                  <template v-else-if="isCurrentConnLoaded">
                    {{ t("settings.mcpDatabaseLoaded", { count: discoveredDatabases.length }) }}
                  </template>
                  <template v-else>{{ t("settings.mcpDatabaseEmptyHint") }}</template>
                </span>
                <Button v-if="loadDatabases" type="button" variant="outline" size="sm" class="h-6 gap-1 px-2 text-[11px]" :disabled="disabled || isCurrentConnLoading" data-mcp-masking-load-databases @click="ensureDatabasesLoaded(true)">
                  <RefreshCw class="size-3" :class="{ 'animate-spin': isCurrentConnLoading }" />
                  {{ t(isCurrentConnLoaded ? "settings.mcpDatabaseRefresh" : "settings.mcpMasking.scopeLoadDatabasesNow") }}
                </Button>
              </div>

              <p v-if="loadError" role="alert" class="max-h-14 overflow-y-auto break-words text-[11px] text-destructive">
                {{ t("settings.mcpAccessTreeLoadDatabasesFailed", { error: loadError }) }}
              </p>

              <div class="relative">
                <Search class="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input v-model="dbSearch" class="h-7 pl-7 text-xs" :placeholder="t('settings.mcpDatabaseSearch')" :disabled="disabled" />
              </div>

              <div class="flex items-center justify-between gap-2 text-xs">
                <label class="flex items-center gap-1.5">
                  <input type="checkbox" class="m-0 size-3.5 shrink-0" :disabled="disabled || !filteredDatabases.length" :checked="allFilteredChecked" @change="toggleAllSearchResults(($event.target as HTMLInputElement).checked)" />
                  <span>{{ t("settings.mcpDatabaseSelectResults", { count: filteredDatabases.length }) }}</span>
                </label>
                <span class="text-[11px] text-muted-foreground">
                  {{ t("settings.mcpDatabaseSelected", { count: selectedDbSet.size }) }}
                </span>
              </div>
            </template>
          </div>

          <div v-if="effectiveRightMode === 'all'" class="flex min-h-48 flex-1 flex-col items-center justify-center gap-3 p-5 text-center text-xs text-muted-foreground md:min-h-0">
            <p class="max-w-sm leading-relaxed">
              {{ t(activeMode === "all" ? "settings.mcpMasking.scopeAllDatabasesActiveHint" : "settings.mcpMasking.scopeAllDatabasesReadyHint", { name: activeItem.connection.name }) }}
            </p>
            <div class="flex flex-wrap items-center justify-center gap-2.5">
              <Button v-if="activeMode !== 'all'" type="button" variant="default" size="sm" class="h-8 gap-1.5 px-3 text-xs shadow-xs" :disabled="disabled" data-mcp-masking-ready-select-all @click="toggleConnectionCheckbox(activeItem.connection.id, true)">
                <Server class="size-3.5 shrink-0" />
                <span>{{ t("settings.mcpMasking.scopeSelectWholeConnection") }}</span>
              </Button>
              <Button type="button" variant="outline" size="sm" class="h-8 gap-1.5 border-primary/40 px-3 text-xs font-medium text-primary hover:bg-primary/5 hover:text-primary" :disabled="disabled" data-mcp-masking-ready-pick-specific @click="switchRightPaneMode('selected')">
                <Database class="size-3.5 shrink-0" />
                <span>{{ t("settings.mcpMasking.scopePickSpecificDatabases") }}</span>
              </Button>
            </div>
          </div>

          <template v-else>
            <!-- Persistent scroll container: batch-appends 100 items downward without resetting scrollTop -->
            <div ref="dbListScrollRef" class="h-40 overflow-y-auto p-1 md:h-auto md:min-h-0 md:flex-1" data-mcp-masking-db-scroll>
              <label v-for="dbName in visibleBatchDatabases" :key="dbName" class="flex min-h-7 cursor-pointer items-center gap-2 rounded px-2 py-0.5 text-xs hover:bg-muted/50">
                <input type="checkbox" class="m-0 size-3.5 shrink-0" :disabled="disabled" :checked="selectedDbSet.has(dbName)" @change="toggleDatabase(dbName, ($event.target as HTMLInputElement).checked)" />
                <span class="min-w-0 flex-1 truncate font-mono" :title="dbName">{{ dbName }}</span>
                <span v-if="dbName.includes('*')" class="shrink-0 rounded border px-1 text-[10px] text-muted-foreground">
                  {{ t("settings.mcpMasking.wildcardBadge") }}
                </span>
              </label>

              <p v-if="!filteredDatabases.length && !isCurrentConnLoading" class="p-4 text-center text-xs text-muted-foreground">
                {{ t("settings.mcpAccessTreeNoMatch") }}
              </p>

              <Button v-if="filteredDatabases.length > renderLimit" type="button" variant="outline" size="sm" class="mt-1 h-7 w-full text-xs" data-mcp-masking-db-show-more @click="showMoreDatabases">
                {{ t("settings.mcpDatabaseShowMore", { shown: Math.min(renderLimit, filteredDatabases.length), total: filteredDatabases.length }) }}
              </Button>
            </div>

            <div class="shrink-0 space-y-1 border-t p-2">
              <div class="flex gap-1.5">
                <Input v-model="manualPattern" class="h-7 flex-1 font-mono text-xs" :disabled="disabled" :placeholder="t('settings.mcpMasking.scopeManualWildcardPlaceholder')" @input="manualError = ''" @keydown.enter.prevent="addManualDatabase" />
                <Button type="button" variant="outline" size="sm" class="h-7 shrink-0 text-xs" :disabled="disabled || !manualPattern.trim()" @click="addManualDatabase">
                  {{ t("settings.mcpToolCustomAdd") }}
                </Button>
              </div>
              <p v-if="manualError" role="alert" class="text-[11px] text-destructive">
                {{ manualError }}
              </p>
            </div>
          </template>
        </template>

        <div v-else class="flex min-h-48 flex-1 items-center justify-center p-4 text-center text-xs text-muted-foreground md:min-h-0">
          {{ t("settings.mcpMasking.scopeSelectConnectionFirst") }}
        </div>
      </section>
    </div>
  </div>
</template>
