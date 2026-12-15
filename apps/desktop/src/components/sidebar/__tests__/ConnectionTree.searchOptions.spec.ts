// @vitest-environment happy-dom
import { computed, createApp, h, nextTick, reactive, ref, type App } from "vue";
import { createPinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import LightDropdown from "@/components/ui/LightDropdown.vue";
import { DEFAULT_EDITOR_SETTINGS, useSettingsStore } from "@/stores/settingsStore";
import { createSidebarLabelMatcher, matchSidebarLabel } from "@/lib/sidebar/sidebarSearch";
import { buildHighlightSegments, collectScopedSidebarSearchQueries, createSidebarSearchHighlightResolver, type SidebarNodeHighlightResolver } from "@/lib/sidebar/sidebarSearchHighlight";
import { filterLocallySearchedTables, filterSidebarTree, narrowRemotelySearchedTables, qualifiedTableQueryMatchesScope, splitQualifiedTableQuery } from "@/lib/sidebar/sidebarSearchTree";
import type { TreeNode } from "@/types/database";
import { compileConnectionTreeTestScript } from "./connectionTreeTestScript";

vi.mock("@/lib/backend/api", () => ({ loadEditorSettings: vi.fn(async () => DEFAULT_EDITOR_SETTINGS), saveEditorSettings: vi.fn(async () => {}) }));
const apps: App[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.unmount();
  document.body.replaceChildren();
});

const compiled = compileConnectionTreeTestScript(["searchMatchMode", "isConnectionListAlphabeticallySorted", "sidebarListOptionsLabel", "sidebarListOptionItems", "selectedSidebarListOptions", "hasCustomSidebarListOptions", "selectSidebarListOption"]);
const compiledSearchExpansion = compileConnectionTreeTestScript(["resetSearchExpandedIdsForQueryChange"]);

async function mount() {
  const settingsStore = useSettingsStore(createPinia());
  await settingsStore.initEditorSettings();
  const i18n = createI18n({ legacy: false, locale: "en", messages: { en } });
  const regexMode = ref(false);
  const bindings = {
    computed,
    settingsStore,
    regexMode,
    t: i18n.global.t,
    connectionListSortMenuItems: ref([{ value: "manual", label: "Manual" }]),
    searchScopeOptions: ref([{ scope: "table", label: "Table" }]),
    selectedSearchScopes: ref([]),
    activeSearchDatabase: ref(undefined),
    selectedSearchDatabase: ref(undefined),
    searchOnlySelectedDatabase: ref(false),
    hasSearchScopeFilter: ref(false),
    updateConnectionListSortMode: vi.fn(),
    toggleSearchScope: vi.fn(),
    clearSearchScopeFilter: vi.fn(),
  };
  const state = new Function(...Object.keys(bindings), `${compiled}; return { sidebarListOptionItems, selectedSidebarListOptions, hasCustomSidebarListOptions, sidebarListOptionsLabel, selectSidebarListOption };`)(...Object.values(bindings));
  const container = document.createElement("div");
  document.body.append(container);
  const app = createApp({
    render: () =>
      h(LightDropdown, {
        modelValue: "",
        items: state.sidebarListOptionItems.value,
        selectedValues: state.selectedSidebarListOptions.value,
        ariaLabel: state.sidebarListOptionsLabel.value,
        closeOnSelect: false,
        "onUpdate:modelValue": state.selectSidebarListOption,
      }),
  });
  app.use(i18n);
  app.mount(container);
  apps.push(app);
  container.querySelector("button")!.click();
  await nextTick();
  return { ...state, settingsStore, regexMode };
}

function option(text: string) {
  return [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find((el) => el.textContent?.trim() === text)!;
}

it("changes matching through the existing menu and reflects its saved state", async () => {
  const view = await mount();
  expect(option("Smart matching").getAttribute("aria-checked")).toBe("true");
  expect(option("Contains text").getAttribute("aria-checked")).toBe("false");
  expect(document.body.textContent).not.toContain("Edges");
  expect(matchSidebarLabel("1001", "101", { matchMode: view.settingsStore.editorSettings.sidebarSearchMatchMode })).not.toBeNull();
  option("Contains text").click();
  await nextTick();
  expect(view.settingsStore.editorSettings.sidebarSearchMatchMode).toBe("contains");
  expect(matchSidebarLabel("1001", "101", { matchMode: view.settingsStore.editorSettings.sidebarSearchMatchMode })).toBeNull();
  expect(option("Contains text").getAttribute("aria-checked")).toBe("true");
  expect(option("Smart matching").getAttribute("aria-checked")).toBe("false");
  expect(view.hasCustomSidebarListOptions.value).toBe(false);
  expect(view.sidebarListOptionsLabel.value).toBe(en.sidebar.listOptions);
  expect(document.querySelector('[role="menuitemcheckbox"]')?.textContent).toContain("Table");
});

it("lets regex override the preference without overwriting it", async () => {
  const view = await mount();
  option("Contains text").click();
  view.regexMode.value = true;
  await nextTick();
  expect(option("Contains text").disabled).toBe(true);
  expect(option("Smart matching").disabled).toBe(true);
  option("Smart matching").click();
  expect(view.settingsStore.editorSettings.sidebarSearchMatchMode).toBe("contains");
  view.regexMode.value = false;
  await nextTick();
  expect(option("Contains text").disabled).toBe(false);
  expect(option("Contains text").getAttribute("aria-checked")).toBe("true");
});

it("supports keyboard selection and restores focus when closing the merged menu", async () => {
  const view = await mount();
  const trigger = document.querySelector<HTMLButtonElement>('[aria-label="Sort and filter"]')!;
  trigger.focus();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  expect(document.activeElement).toBe(option("Smart matching"));
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  expect(document.activeElement).toBe(option("Contains text"));
  option("Contains text").click();
  await nextTick();
  expect(view.settingsStore.editorSettings.sidebarSearchMatchMode).toBe("contains");
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await nextTick();
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it("offers exact-name matching without changing the default fuzzy behavior", async () => {
  const view = await mount();
  expect(view.settingsStore.editorSettings.sidebarSearchMatchMode).toBe("fuzzy");
  option("Exact name").click();
  await nextTick();
  expect(view.settingsStore.editorSettings.sidebarSearchMatchMode).toBe("exact");
  expect(option("Exact name").getAttribute("aria-checked")).toBe("true");
  expect(matchSidebarLabel("orders_backup", "orders", { matchMode: view.settingsStore.editorSettings.sidebarSearchMatchMode })).toBeNull();
  view.regexMode.value = true;
  await nextTick();
  expect(option("Exact name").disabled).toBe(true);
  view.regexMode.value = false;
  await nextTick();
  expect(option("Exact name").getAttribute("aria-checked")).toBe("true");
  option("Smart matching").click();
  await nextTick();
  expect(matchSidebarLabel("orders_backup", "orders", { matchMode: view.settingsStore.editorSettings.sidebarSearchMatchMode })).not.toBeNull();
});

it("resets partition expansion when the non-empty search query changes", () => {
  const searchExpandedIds = ref(new Set(["orders:__partitions"]));
  const regexMode = ref(false);
  const bindings = { regexMode, searchExpandedIds };
  const reset = new Function(...Object.keys(bindings), `${compiledSearchExpansion}; return resetSearchExpandedIdsForQueryChange;`)(...Object.values(bindings)) as (value: string, previousValue: string) => void;

  reset("orders", "orders");
  expect(searchExpandedIds.value).toEqual(new Set(["orders:__partitions"]));
  reset("customers", "orders");
  expect(searchExpandedIds.value).toEqual(new Set());
});

it("filters globally indexed names exactly while retaining regex comment matching", () => {
  const compiledFilter = compileConnectionTreeTestScript(["qualifiedGlobalSearch", "filterGloballyIndexedTables"]);
  const regexMode = ref(false);
  const searchMatchMode = ref("exact");
  const globalTableSearchScopes = ref([{ entries: [{ name: "Orders" }, { name: "orders_backup" }, { name: "customers", comment: "orders" }] }]);
  const mergeSidebarRegexIndexScopes = vi.fn((_nodes, scopes) => scopes);
  const store = { resolveSidebarSearchDetailTable: (node: unknown) => node };
  const bindings = { computed, store, regexMode, searchMatchMode, globalTableSearchScopes, mergeSidebarRegexIndexScopes, createSidebarLabelMatcher, splitQualifiedTableQuery, qualifiedTableQueryMatchesScope, deferredSearchQuery: ref("orders") };
  const filter = new Function(...Object.keys(bindings), `${compiledFilter}; return filterGloballyIndexedTables;`)(...Object.values(bindings));
  expect(filter([])[0].entries.map((entry: { name: string }) => entry.name)).toEqual(["Orders"]);
  regexMode.value = true;
  expect(filter([])[0].entries).toHaveLength(3);
  regexMode.value = false;
  searchMatchMode.value = "fuzzy";
  expect(filter([])[0].entries).toHaveLength(3);
});

it("applies global sidebarSearchMatchMode changes to database table search results and highlights in both local and remote modes (#16496)", () => {
  const compiledPipeline = compileConnectionTreeTestScript(["searchMatchMode", "selectSidebarListOption", "connectionSearchNodeTypes", "filteredNodes", "sidebarSearchHighlightResolver"]);
  const settingsStore = reactive({
    editorSettings: {
      sidebarSearchMatchMode: "fuzzy" as "fuzzy" | "contains" | "exact",
      sidebarGlobalSearchLocal: false,
      sidebarSearchOpenedDatabasesOnly: true,
      sidebarTableSearchLocal: true,
      hideCommonColumns: false,
      sidebarObjectDisplay: "simple" as const,
      sidebarSimpleHideIndexes: false,
    },
    updateEditorSettings(partial: Partial<{ sidebarSearchMatchMode: "fuzzy" | "contains" | "exact"; sidebarSearchOpenedDatabasesOnly: boolean }>) {
      Object.assign(settingsStore.editorSettings, partial);
    },
  });
  const displayedTreeNodes = ref<TreeNode[]>([
    {
      id: "conn",
      label: "MySQL 5.7",
      type: "connection",
      connectionId: "conn",
      isExpanded: true,
      children: [
        {
          id: "conn:shop",
          label: "shop",
          type: "database",
          connectionId: "conn",
          database: "shop",
          isExpanded: true,
          children: [
            { id: "conn:shop:101", label: "101", type: "table", connectionId: "conn", database: "shop", comment: "批次101核心表" },
            { id: "conn:shop:t_101", label: "t_101", type: "table", connectionId: "conn", database: "shop", comment: "订单101" },
            { id: "conn:shop:t_1001", label: "t_1001", type: "table", connectionId: "conn", database: "shop", comment: "跳字子序列" },
            { id: "conn:shop:order_101_bak", label: "order_101_bak", type: "table", connectionId: "conn", database: "shop" },
            { id: "conn:shop:biz_note", label: "biz_note", type: "table", connectionId: "conn", database: "shop", comment: "历史101归档" },
          ],
        },
      ],
    },
  ]);
  const store = reactive({
    connectedIds: new Set(["conn"]),
    sidebarTableSearchQueries: { "conn:shop": "101" } as Record<string, string>,
    resolveSidebarSearchDetailTable: (node: TreeNode) => node,
    getConfig: () => undefined,
  });
  const bindings = {
    computed,
    displayedTreeNodes,
    showConnectedConnectionsOnly: ref(false),
    store,
    isTreeSearchFiltering: ref(false),
    filterConnectionIndexes: (nodes: TreeNode[]) => nodes,
    indexSearchConnectionIds: ref(new Set<string>()),
    connectionIndexSearchQueries: ref({}),
    filterLocallySearchedTables,
    narrowRemotelySearchedTables,
    collectScopedSidebarSearchQueries,
    createSidebarSearchHighlightResolver,
    settingsStore,
    localTableSearchResults: ref({}),
    qualifiedGlobalSearch: ref(null),
    regexMode: ref(false),
    searchExpandedIds: ref(new Set<string>()),
    t: (key: string) => key,
    searchableNodeTypes: ref(undefined),
    filterSidebarTree,
    deferredSearchQuery: ref(""),
    searchCollapsedIds: ref(new Set<string>()),
    filterGloballyIndexedTables: (nodes: TreeNode[]) => nodes,
    mergeSidebarRemoteSearchResults: (nodes: TreeNode[]) => nodes,
    remoteSearchResults: ref([]),
    hideSidebarCommonColumns: (nodes: TreeNode[]) => nodes,
    resolveHiddenCommonColumnNames: () => new Set<string>(),
    tableStructureIdentifierComparisonKey: (name: string) => name,
    effectiveDatabaseTypeForConnection: () => "mysql",
    hideSimpleSidebarIndexes: (nodes: TreeNode[]) => nodes,
    filterSidebarSearchRootsByConnectionState: (nodes: TreeNode[]) => nodes,
    filterSidebarTreeToConnectedConnections: (nodes: TreeNode[]) => nodes,
    updateConnectionListSortMode: vi.fn(),
    toggleSearchScope: vi.fn(),
    clearSearchScopeFilter: vi.fn(),
  };
  const state = new Function(...Object.keys(bindings), `${compiledPipeline}; return { selectSidebarListOption, filteredNodes, sidebarSearchHighlightResolver };`)(...Object.values(bindings)) as {
    selectSidebarListOption: (value: string) => void;
    filteredNodes: { value: TreeNode[] };
    sidebarSearchHighlightResolver: { value: SidebarNodeHighlightResolver | null };
  };

  const visibleTableNodes = () => state.filteredNodes.value[0]?.children?.[0]?.children ?? [];
  const visibleTableLabels = () => visibleTableNodes().map((node) => node.label);
  const labelMarks = (label: string) => {
    const node = visibleTableNodes().find((item) => item.label === label)!;
    const ranges = state.sidebarSearchHighlightResolver.value?.(node)?.matchLabel(node.label) ?? [];
    return (buildHighlightSegments(node.label, ranges) ?? []).filter((segment) => segment.matched).map((segment) => segment.text);
  };
  const commentMarks = (label: string) => {
    const node = visibleTableNodes().find((item) => item.label === label)!;
    const matcher = state.sidebarSearchHighlightResolver.value?.(node);
    if (!node.comment || !matcher?.matchComment) return [];
    const ranges = matcher.matchComment(node.comment);
    return (buildHighlightSegments(node.comment, ranges) ?? []).filter((segment) => segment.matched).map((segment) => segment.text);
  };

  for (const localMode of [true, false]) {
    settingsStore.editorSettings.sidebarTableSearchLocal = localMode;

    // Smart matching (fuzzy) via existing global menu entry
    state.selectSidebarListOption("match:fuzzy");
    expect(visibleTableLabels()).toEqual(["101", "t_101", "t_1001", "order_101_bak", "biz_note"]);
    expect(labelMarks("t_1001")).toEqual(["10", "1"]);
    expect(labelMarks("t_101")).toEqual(["101"]);
    expect(commentMarks("biz_note")).toEqual(["101"]);

    // Contiguous contains via existing global menu entry
    state.selectSidebarListOption("match:contains");
    expect(visibleTableLabels()).toEqual(["101", "t_101", "order_101_bak", "biz_note"]);
    expect(labelMarks("101")).toEqual(["101"]);
    expect(commentMarks("101")).toEqual(["101"]);
    expect(labelMarks("t_101")).toEqual(["101"]);
    expect(commentMarks("biz_note")).toEqual(["101"]);

    // Exact name via existing global menu entry: only exact name matches and comment highlight is disabled
    state.selectSidebarListOption("match:exact");
    expect(visibleTableLabels()).toEqual(["101"]);
    expect(labelMarks("101")).toEqual(["101"]);
    expect(commentMarks("101")).toEqual([]);
  }
});
