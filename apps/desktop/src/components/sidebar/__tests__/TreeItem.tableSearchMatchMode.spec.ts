// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import TreeItem from "@/components/sidebar/TreeItem.vue";
import { sidebarTreeContextKey, type SidebarTreeContext } from "@/lib/sidebar/sidebarTreeContext";
import { createSidebarTreeRuntime, sidebarTreeRuntimeKey, type SidebarTreeRuntimeHost } from "@/lib/sidebar/sidebarTreeRuntime";
import type { ConnectionConfig, TreeNode } from "@/types/database";

const connectionConfig: ConnectionConfig = {
  id: "conn-mysql",
  name: "MySQL 5.7",
  db_type: "mysql",
  host: "127.0.0.1",
  port: 3306,
  username: "root",
  password: "",
  database: "shop",
} as ConnectionConfig;

const connectionStore = reactive({
  activeConnectionId: "conn-mysql",
  connectedIds: new Set(["conn-mysql"]),
  connectingIds: new Set<string>(),
  connectionErrors: {} as Record<string, string>,
  connectionMultiSelectActive: false,
  connections: [connectionConfig],
  getConfig: () => connectionConfig,
  getSidebarVisibleFilterSummary: () => null,
  clearConnectionError: vi.fn(),
  isDefaultDatabase: () => false,
  isDefaultSchema: () => false,
  isPinnedTreeNodeReorderTarget: () => false,
  isTreeNodeChildrenLoaded: () => true,
  isTreeNodePinned: () => false,
  selectedTreeNodeId: null as string | null,
  selectedTreeNodeIds: [] as string[],
  selectedTreeNodeIdsSet: new Set<string>(),
  sidebarTableSearchQueries: {} as Record<string, string>,
  setSidebarTableSearchQuery: vi.fn((parentId: string, query: string) => {
    if (query) connectionStore.sidebarTableSearchQueries[parentId] = query;
    else delete connectionStore.sidebarTableSearchQueries[parentId];
  }),
  refreshSidebarTableSearch: vi.fn(async () => undefined),
  tableNameFilterForScope: () => undefined,
  treeNodes: [] as TreeNode[],
  treeSelectionAnchorId: null as string | null,
});

const editorSettings = reactive({
  shortcuts: { openDataInNewTab: "", focusSearch: "Mod+F", executeSql: "Mod+Enter" },
  sidebarActivation: "double",
  sidebarAllowHorizontalScroll: false,
  sidebarHiddenTablePrefixes: [] as string[],
  sidebarObjectInfoMode: "none" as string,
  sidebarShowConnectionNotes: false,
  sidebarShowConnectionEndpoints: false,
  sidebarShowGroupConnectionCounts: false,
  sidebarShowTooltips: false,
  sidebarDensity: "default",
  sidebarIndent: 16,
  sidebarConnectionIconStyle: "default",
  sidebarTableSearchLocal: true,
  sidebarSearchMatchMode: "fuzzy" as "fuzzy" | "contains" | "exact",
});

const updateEditorSettings = vi.fn((partial: Partial<typeof editorSettings>) => {
  Object.assign(editorSettings, partial);
});

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => connectionStore,
}));

vi.mock("@/stores/queryStore", () => ({
  useQueryStore: () => ({ openDatabaseKeys: new Set<string>() }),
}));

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({ editorSettings, updateEditorSettings }),
}));

vi.mock("@/composables/useToast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

const mountedApps: App[] = [];

function runtimeHost(): SidebarTreeRuntimeHost {
  return {
    buildContextMenu: vi.fn(() => []),
    handleRowClick: vi.fn(),
    handleRowDoubleClick: vi.fn(),
    handleRowKeydown: vi.fn(),
    openPrimaryVisibleFilter: vi.fn(),
    openDataInNewTab: vi.fn(),
    requestPaste: vi.fn(() => false),
    toggleNode: vi.fn(),
  };
}

function mountControl(node: TreeNode, contextOverrides: Partial<SidebarTreeContext> = {}) {
  const container = document.createElement("div");
  document.body.append(container);
  const i18n = createI18n({ legacy: false, locale: "en", messages: { en } });
  const app = createApp(
    defineComponent({
      setup: () => () => h(TreeItem, { node, depth: 2 }),
    }),
  );
  mountedApps.push(app);
  const runtime = createSidebarTreeRuntime();
  runtime.bindHost(runtimeHost());
  app.use(i18n);
  app.provide(sidebarTreeRuntimeKey, runtime);
  app.provide(sidebarTreeContextKey, {
    getVisibleNodes: () => [node],
    getVisibleNodeIndex: () => 0,
    setTableSearchQuery: (parentId, query) => connectionStore.setSidebarTableSearchQuery(parentId, query),
    ...contextOverrides,
  });
  app.mount(container);
  return container;
}

function radioOption(text: string) {
  return [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find((el) => el.textContent?.trim() === text);
}

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.replaceChildren();
  editorSettings.sidebarSearchMatchMode = "fuzzy";
  editorSettings.sidebarTableSearchLocal = true;
  connectionStore.sidebarTableSearchQueries = {};
  updateEditorSettings.mockClear();
  connectionStore.setSidebarTableSearchQuery.mockClear();
});

describe("TreeItem database table search match mode selector (#16496)", () => {
  const tableSearchNode: TreeNode = {
    id: "conn-mysql:shop:__table_search",
    label: "sidebar.searchTablesInCurrentScope",
    type: "table-search-control",
    connectionId: "conn-mysql",
    database: "shop",
    tableSearchParentId: "conn-mysql:shop",
  };

  it("lets users switch between Smart matching, Contains text, and Exact name inline", async () => {
    const container = mountControl(tableSearchNode);
    await nextTick();

    const wrapper = container.querySelector<HTMLElement>("[data-sidebar-table-search-match-mode]");
    const trigger = wrapper?.querySelector<HTMLButtonElement>("button");
    const glyph = wrapper?.querySelector<HTMLElement>("[data-sidebar-table-search-match-mode-glyph]");
    expect(wrapper?.dataset.matchMode).toBe("fuzzy");
    expect(glyph?.textContent).toBe("~");
    expect(trigger?.getAttribute("aria-label")).toBe("Search matching: Smart matching");

    trigger!.click();
    await nextTick();

    expect(radioOption("Smart matching")?.getAttribute("aria-checked")).toBe("true");
    expect(radioOption("Contains text")?.getAttribute("aria-checked")).toBe("false");
    expect(radioOption("Exact name")?.getAttribute("aria-checked")).toBe("false");

    radioOption("Contains text")!.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
    await nextTick();

    expect(updateEditorSettings).toHaveBeenCalledWith({ sidebarSearchMatchMode: "contains" });
    expect(editorSettings.sidebarSearchMatchMode).toBe("contains");
    expect(wrapper?.dataset.matchMode).toBe("contains");
    expect(glyph?.textContent).toBe("ab");
    expect(trigger?.className).toContain("text-primary");
    expect(trigger?.getAttribute("aria-label")).toBe("Search matching: Contains text");
    expect(document.querySelector('[role="menu"]')).toBeNull();

    trigger!.click();
    await nextTick();
    radioOption("Exact name")!.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
    await nextTick();

    expect(editorSettings.sidebarSearchMatchMode).toBe("exact");
    expect(wrapper?.dataset.matchMode).toBe("exact");
    expect(glyph?.textContent).toBe("=");
    expect(trigger?.getAttribute("aria-label")).toBe("Search matching: Exact name");
  });

  it("closes an open match-mode dropdown on Escape without clearing the active table search query", async () => {
    connectionStore.sidebarTableSearchQueries["conn-mysql:shop"] = "101";
    const container = mountControl(tableSearchNode);
    await nextTick();

    const input = container.querySelector<HTMLInputElement>("[data-sidebar-table-search-parent-id]");
    expect(input?.className).toContain("pr-12");

    const trigger = container.querySelector<HTMLButtonElement>("[data-sidebar-table-search-match-mode] button")!;
    trigger.focus();
    trigger.click();
    await nextTick();
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await nextTick();

    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(connectionStore.sidebarTableSearchQueries["conn-mysql:shop"]).toBe("101");
  });

  it("omits the match-mode selector for Elasticsearch index-only search rows", async () => {
    const indexNode: TreeNode = {
      id: "es-1:__index_search",
      label: "sidebar.searchIndexesInCurrentConnection",
      type: "table-search-control",
      connectionId: "es-1",
      tableSearchParentId: "es-1",
      indexSearchOnly: true,
    };
    const container = mountControl(indexNode);
    await nextTick();

    expect(container.querySelector("[data-sidebar-table-search-match-mode]")).toBeNull();
    const input = container.querySelector<HTMLInputElement>("[data-sidebar-table-search-parent-id]");
    expect(input?.className).toContain("pr-6");
  });
});
