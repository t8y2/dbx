<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Database, Loader2, RefreshCw, Search, Server, X } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ConnectionConfig } from "@/types/database";
import { isScopeTargetCoveredByMcp, normalizeMaskingScopeTargets, type MaskingVisibleConnectionItem, type McpMaskingDatabaseMode, type McpMaskingScopeTarget } from "@/lib/mcp/mcpMasking";

const BATCH_SIZE = 100;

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

interface SummaryChip {
  key: string;
  connectionId: string;
  database?: string;
  label: string;
  deleted: boolean;
  mcpInactiveHint: boolean;
}

const summaryChips = computed<SummaryChip[]>(() => {
  const visibleMap = new Map(props.visibleConnections.map((item) => [item.connection.id, item]));
  const chips: SummaryChip[] = [];
  for (const target of normalizedTargets.value) {
    const connItem = visibleMap.get(target.connectionId);
    const deleted = !connItem;
    const displayConn = connItem?.connection.name ?? target.connectionId;
    if (target.databaseMode === "all") {
      chips.push({
        key: `${target.connectionId}::*`,
        connectionId: target.connectionId,
        label: `${displayConn} (${t("settings.mcpAccessTreeDatabaseScopeAll")})`,
        deleted,
        mcpInactiveHint: !deleted && props.onlyMcpChannelActive && !isScopeTargetCoveredByMcp(target, connItem),
      });
    } else {
      for (const db of target.databases) {
        const singleTarget: McpMaskingScopeTarget = { connectionId: target.connectionId, databaseMode: "selected", databases: [db] };
        chips.push({
          key: `${target.connectionId}::${db}`,
          connectionId: target.connectionId,
          database: db,
          label: `${displayConn} / ${db}`,
          deleted,
          mcpInactiveHint: !deleted && props.onlyMcpChannelActive && !isScopeTargetCoveredByMcp(singleTarget, connItem),
        });
      }
    }
  }
  return chips;
});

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

function removeChip(chip: SummaryChip) {
  if (props.disabled) return;
  if (!chip.database) {
    updateTargets(normalizedTargets.value.filter((t) => t.connectionId !== chip.connectionId));
    return;
  }
  const current = targetByConnId.value.get(chip.connectionId);
  if (!current) return;
  const nextDbs = current.databases.filter((d) => d !== chip.database);
  const others = normalizedTargets.value.filter((t) => t.connectionId !== chip.connectionId);
  if (nextDbs.length > 0) {
    updateTargets([...others, { connectionId: chip.connectionId, databaseMode: "selected", databases: nextDbs }]);
  } else {
    updateTargets(others);
  }
}
</script>

<template>
  <div class="space-y-2.5 rounded-md border bg-background p-3" data-mcp-masking-scope-picker>
    <!-- Top selected summary chips -->
    <div class="flex flex-wrap items-center gap-1.5 border-b pb-2 text-xs">
      <span class="font-medium text-muted-foreground">{{ t("settings.mcpMasking.scopeSelectedCount", { count: summaryChips.length }) }}</span>
      <template v-if="summaryChips.length">
        <span
          v-for="chip in summaryChips"
          :key="chip.key"
          class="inline-flex max-w-full items-center gap-1 rounded border px-2 py-0.5 text-xs"
          :class="chip.deleted ? 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200' : chip.mcpInactiveHint ? 'border-dashed bg-muted/35 text-muted-foreground' : 'bg-muted/50 text-foreground'"
          :title="chip.deleted ? t('settings.mcpMasking.scopeConnectionDeletedHint') : chip.mcpInactiveHint ? t('settings.mcpMasking.scopeNotOpenToMcpGentleHint') : chip.label"
        >
          <Server v-if="!chip.database" class="size-3 shrink-0 text-muted-foreground" />
          <Database v-else class="size-3 shrink-0 text-muted-foreground" />
          <span class="truncate font-mono text-[11px]">{{ chip.label }}</span>
          <button type="button" class="ml-0.5 text-muted-foreground hover:text-destructive" :disabled="disabled" :aria-label="t('common.delete')" @click="removeChip(chip)">
            <X class="size-3" />
          </button>
        </span>
        <button type="button" class="ml-auto text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline" :disabled="disabled" @click="updateTargets([])">
          {{ t("settings.mcpMasking.scopeClearAll") }}
        </button>
      </template>
      <span v-else class="text-muted-foreground">{{ t("settings.mcpMasking.scopeNoneSelectedHint") }}</span>
    </div>

    <!-- Dual-pane high-capacity selector -->
    <div class="grid min-w-0 gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)]">
      <!-- Left pane: All saved connections with MCP badge & quick filter -->
      <section class="flex min-w-0 flex-col rounded-md border">
        <div class="space-y-1.5 border-b bg-muted/30 p-2.5">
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
        <div class="h-56 overflow-y-auto p-1">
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
      <section class="flex min-w-0 flex-col rounded-md border">
        <template v-if="activeItem">
          <div class="space-y-2 border-b bg-muted/30 p-2.5">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <p class="truncate text-xs font-medium" :title="activeItem.connection.name">
                {{ t("settings.mcpAccessTreePickerTitle", { name: activeItem.connection.name }) }}
              </p>
              <div class="flex rounded border bg-background p-0.5 text-[11px]" role="radiogroup">
                <button
                  type="button"
                  role="radio"
                  class="rounded px-2 py-0.5 transition-colors"
                  :class="effectiveRightMode === 'all' ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground'"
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
                  :class="effectiveRightMode === 'selected' ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground'"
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

              <p v-if="loadError" role="alert" class="text-[11px] text-destructive">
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

          <div v-if="effectiveRightMode === 'all'" class="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-xs text-muted-foreground">
            <p>
              {{ t(activeMode === "all" ? "settings.mcpMasking.scopeAllDatabasesActiveHint" : "settings.mcpMasking.scopeAllDatabasesReadyHint", { name: activeItem.connection.name }) }}
            </p>
            <div class="flex flex-wrap justify-center gap-2">
              <Button v-if="activeMode !== 'all'" type="button" variant="outline" size="sm" class="h-7 text-xs" :disabled="disabled" @click="toggleConnectionCheckbox(activeItem.connection.id, true)">
                {{ t("settings.mcpMasking.scopeSelectWholeConnection") }}
              </Button>
              <Button type="button" variant="ghost" size="sm" class="h-7 text-xs" :disabled="disabled" @click="switchRightPaneMode('selected')">
                {{ t("settings.mcpMasking.scopePickSpecificDatabases") }}
              </Button>
            </div>
          </div>

          <template v-else>
            <!-- Persistent scroll container: batch-appends 100 items downward without resetting scrollTop -->
            <div ref="dbListScrollRef" class="h-40 overflow-y-auto p-1" data-mcp-masking-db-scroll>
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

            <div class="space-y-1 border-t p-2">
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

        <div v-else class="flex flex-1 items-center justify-center p-4 text-center text-xs text-muted-foreground">
          {{ t("settings.mcpMasking.scopeSelectConnectionFirst") }}
        </div>
      </section>
    </div>
  </div>
</template>
