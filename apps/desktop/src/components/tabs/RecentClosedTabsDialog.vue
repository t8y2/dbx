<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import TabModeIcon from "@/components/layout/TabModeIcon.vue";
import { matchesIdentifierSearch } from "@/lib/sql/identifierSearch";
import { tabSwitcherOrder } from "@/lib/tabs/tabSwitcher";
import type { QueryTab } from "@/types/database";
import { databaseGroupKey } from "@/lib/tabs/tabGroupTree";
import { connectionDisplayName, databaseDisplayNameForTab, tabDisplayTitle } from "@/lib/tabs/tabPresentation";
import { useQueryStore, type ClosedTabHistoryEntry } from "@/stores/queryStore";

const props = defineProps<{ open: boolean; tablesOnly?: boolean; includeOpenTabs?: boolean }>();
const emit = defineEmits<{ "update:open": [value: boolean]; "focus-tab": [tabId: string] }>();
const { t } = useI18n();
const queryStore = useQueryStore();
const search = ref("");
const selectedIndex = ref(0);
const groupByDatabase = ref(false);
const closedOnly = computed(() => !props.tablesOnly && !props.includeOpenTabs);
const inputRef = ref<InstanceType<typeof Input>>();
const listRef = ref<HTMLElement>();
let tabToFocus: string | null = null;
type RecentTabChoice = { tab: QueryTab; closed?: ClosedTabHistoryEntry };
const dialogTitle = computed(() => t(props.tablesOnly ? "tabs.recentTablesTitle" : props.includeOpenTabs ? "tabs.recentTabsTitle" : "tabs.recentClosedTitle"));
const searchLabel = computed(() => t(props.tablesOnly ? "tabs.recentTablesSearch" : "tabs.recentClosedSearch"));
const entries = computed<RecentTabChoice[]>(() => {
  const closed = [...queryStore.closedTabsHistory].reverse().map((entry) => ({ tab: entry.tab, closed: entry }));
  if (!props.tablesOnly && !props.includeOpenTabs) return closed;

  const opened = tabSwitcherOrder(queryStore.tabs, queryStore.recentTabIds).map((tab) => ({ tab }));
  if (!props.tablesOnly) return [...opened, ...closed];
  const identities = new Set<string>();
  // Prefer an already-open table to an older closed snapshot of the same object.
  return [...opened, ...closed].filter(({ tab }) => {
    if (tab.mode !== "data") return false;
    const meta = tab.tableMeta;
    const identity = JSON.stringify([tab.connectionId, meta?.catalog ?? tab.catalog ?? "", meta?.database ?? tab.database, meta?.schema ?? tab.schema ?? "", meta?.tableName ?? tab.title]);
    if (identities.has(identity)) return false;
    identities.add(identity);
    return true;
  });
});

const rows = computed(() => {
  const needle = search.value.trim().toLocaleLowerCase();
  const matches = entries.value
    .map((entry) => {
      const tab = entry.tab;
      const tableName = tab.tableMeta?.tableName ?? tab.title;
      const database = tab.tableMeta?.database ?? tab.database;
      const schema = tab.tableMeta?.schema ?? tab.schema;
      const scope = props.tablesOnly ? [tab.tableMeta?.catalog ?? tab.catalog, database, schema !== database ? schema : undefined].filter(Boolean).join(" / ") : tab.database;
      return {
        entry,
        groupLabel: "",
        title: props.tablesOnly ? tableName : tabDisplayTitle(tab, t),
        connection: connectionDisplayName(tab.connectionId),
        scope,
        preview: props.tablesOnly ? "" : tab.sql.slice(0, 200).replace(/\s+/g, " "),
      };
    })
    .filter((row) => {
      if (!needle) return true;
      const fields = [row.title, row.connection, row.scope, row.preview, closedOnly.value ? row.entry.tab.catalog : undefined];
      return props.tablesOnly ? fields.some((value) => value && matchesIdentifierSearch(value, needle)) : fields.some((value) => value?.toLocaleLowerCase().includes(needle));
    });
  if (!closedOnly.value || !groupByDatabase.value) return matches;
  // 分组沿用最近关闭顺序，只重排匹配的展示行，保留原始恢复条目和快捷键栈。
  const groups = new Map<string, typeof matches>();
  for (const row of matches) {
    const tab = row.entry.tab;
    const key = databaseGroupKey(tab);
    const group = groups.get(key);
    if (group) group.push(row);
    else {
      row.groupLabel = [row.connection, tab.catalog, databaseDisplayNameForTab(tab.connectionId, tab.database, t)].filter(Boolean).join(" / ");
      groups.set(key, [row]);
    }
  }
  return [...groups.values()].flat();
});

watch(
  () => props.open,
  async (open) => {
    if (!open) return;
    tabToFocus = null;
    search.value = "";
    groupByDatabase.value = false;
    selectedIndex.value = 0;
    await nextTick();
    inputRef.value?.$el.focus();
  },
);
watch(rows, () => {
  selectedIndex.value = 0;
});
watch(selectedIndex, async () => {
  await nextTick();
  listRef.value?.querySelectorAll("[data-recent-closed-tab]")[selectedIndex.value]?.scrollIntoView({ block: "nearest" });
});

const splitCandidate = computed(() => {
  const row = rows.value[selectedIndex.value];
  if (!props.includeOpenTabs || !row || row.entry.closed || queryStore.groups.length >= 4) return undefined;
  const tabId = row.entry.tab.id;
  return queryStore.groups.some((group) => group.tabIds.length > 1 && group.tabIds.includes(tabId)) ? tabId : undefined;
});

function splitSelectedTab() {
  const tabId = splitCandidate.value;
  if (!tabId || !queryStore.splitTabRight(tabId)) return;
  tabToFocus = tabId;
  emit("update:open", false);
}

function onCloseAutoFocus(event: Event) {
  // Focusing the old editor would focus its group again after a switch or split.
  if (!tabToFocus) return;
  event.preventDefault();
  emit("focus-tab", tabToFocus);
}

function select(entry: RecentTabChoice): void {
  let tabId: string | null;
  if (entry.closed) {
    tabId = queryStore.reopenClosedTabEntry(entry.closed);
  } else {
    tabId = entry.tab.id;
    queryStore.switchTab(tabId);
  }
  tabToFocus = props.includeOpenTabs ? tabId : null;
  emit("update:open", false);
}

function handleKeyDown(event: KeyboardEvent): void {
  if (event.isComposing) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const count = rows.value.length;
    if (count) selectedIndex.value = (selectedIndex.value + (event.key === "ArrowDown" ? 1 : -1) + count) % count;
  } else if (event.key === "Enter") {
    event.preventDefault();
    const row = rows.value[selectedIndex.value];
    if (row) select(row.entry);
  }
}
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent class="max-w-lg" @close-auto-focus="onCloseAutoFocus">
      <DialogHeader
        ><DialogTitle>{{ dialogTitle }}</DialogTitle></DialogHeader
      >
      <div class="flex items-center gap-3">
        <Input ref="inputRef" v-model="search" class="min-w-0 flex-1" :placeholder="searchLabel" :aria-label="searchLabel" @keydown="handleKeyDown" />
        <label v-if="closedOnly" class="flex shrink-0 items-center gap-1.5 text-xs">
          <input v-model="groupByDatabase" type="checkbox" class="accent-primary" @keydown="handleKeyDown" />
          {{ t("settings.tabGroupDatabase") }}
        </label>
      </div>
      <div ref="listRef" class="max-h-[50vh] overflow-y-auto" role="listbox" :aria-label="dialogTitle">
        <template v-for="(row, index) in rows" :key="index">
          <div v-if="row.groupLabel" data-closed-database role="presentation" class="truncate bg-muted px-2 py-1 text-xs font-medium" :title="row.groupLabel">{{ row.groupLabel }}</div>
          <button
            type="button"
            data-recent-closed-tab
            role="option"
            :aria-selected="index === selectedIndex"
            class="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            :class="{ 'bg-accent': index === selectedIndex }"
            @mouseenter="selectedIndex = index"
            @click="select(row.entry)"
          >
            <TabModeIcon :tab="row.entry.tab" class="h-4 w-4 shrink-0" />
            <span class="min-w-0 flex-1">
              <span class="block truncate text-sm font-medium">{{ row.title }}</span>
              <span class="block truncate text-xs text-muted-foreground"
                >{{ row.connection }}<template v-if="row.scope"> · {{ row.scope }}</template></span
              >
              <span v-if="row.preview" class="block truncate font-mono text-xs text-muted-foreground">{{ row.preview }}</span>
            </span>
            <span v-if="tablesOnly || includeOpenTabs" class="shrink-0 text-xs text-muted-foreground">{{ t(row.entry.closed ? "tabs.recentTableClosed" : "tabs.recentTableOpen") }}</span>
          </button>
        </template>
        <p v-if="!rows.length" class="p-4 text-center text-sm text-muted-foreground">{{ t("tabs.noMatchingTabs") }}</p>
      </div>
      <div v-if="includeOpenTabs" class="flex justify-end">
        <Button variant="outline" size="sm" :disabled="!splitCandidate" @click="splitSelectedTab">{{ t("contextMenu.splitRight") }}</Button>
      </div>
    </DialogContent>
  </Dialog>
</template>
