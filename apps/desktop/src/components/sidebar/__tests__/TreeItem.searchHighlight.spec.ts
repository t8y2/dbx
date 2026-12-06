// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import TreeItem from "@/components/sidebar/TreeItem.vue";
import { sidebarTreeContextKey, type SidebarTreeContext } from "@/lib/sidebar/sidebarTreeContext";
import { createSidebarSearchHighlightResolver } from "@/lib/sidebar/sidebarSearchHighlight";
import { createSidebarTreeRuntime, sidebarTreeRuntimeKey, type SidebarTreeRuntimeHost } from "@/lib/sidebar/sidebarTreeRuntime";
import type { ConnectionConfig, TreeNode } from "@/types/database";

const connectionConfig: ConnectionConfig = {
  id: "connection-1",
  name: "Test connection",
  db_type: "mysql",
  host: "127.0.0.1",
  port: 3306,
  username: "root",
  password: "",
  database: "app",
} as ConnectionConfig;

const connectionStore = {
  activeConnectionId: "connection-1",
  connectedIds: new Set(["connection-1"]),
  connectingIds: new Set<string>(),
  connectionErrors: {},
  connectionMultiSelectActive: false,
  connections: [],
  getConfig: () => connectionConfig,
  getSidebarVisibleFilterSummary: () => null,
  clearConnectionError: vi.fn(),
  isDefaultDatabase: () => false,
  isDefaultSchema: () => false,
  isPinnedTreeNodeReorderTarget: () => false,
  isTreeNodeChildrenLoaded: () => false,
  isTreeNodePinned: () => false,
  selectedTreeNodeId: null as string | null,
  selectedTreeNodeIds: [] as string[],
  selectedTreeNodeIdsSet: new Set<string>(),
  sidebarTableSearchQueries: {},
  tableNameFilterForScope: () => undefined,
  treeNodes: [],
  treeSelectionAnchorId: null as string | null,
};

const editorSettings = reactive({
  shortcuts: { openDataInNewTab: "" },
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
});
let resolvedPrefixes: string[] | undefined;

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => connectionStore,
}));

vi.mock("@/stores/queryStore", () => ({
  useQueryStore: () => ({ openDatabaseKeys: new Set<string>() }),
}));

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({ editorSettings }),
}));

vi.mock("@/lib/sidebar/sidebarNavigationPreferences", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sidebar/sidebarNavigationPreferences")>();
  return {
    ...actual,
    sidebarNavigationSettings(...args: Parameters<typeof actual.sidebarNavigationSettings>) {
      const settings = actual.sidebarNavigationSettings(...args);
      return { ...settings, sidebarHiddenTablePrefixes: resolvedPrefixes ?? settings.sidebarHiddenTablePrefixes };
    },
  };
});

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

async function mountTreeItem(node: TreeNode, query: string, options?: { regexMode?: boolean; matchMode?: "fuzzy" | "contains" | "exact" }) {
  const container = document.createElement("div");
  document.body.append(container);
  const resolver = createSidebarSearchHighlightResolver({
    globalQuery: query,
    regexMode: options?.regexMode ?? false,
    matchMode: options?.matchMode ?? "fuzzy",
    qualifiedGlobalSearch: null,
    scopedTableQueries: null,
    scopedIndexQueries: null,
  });

  const treeContext: SidebarTreeContext = {
    getVisibleNodes: () => [node],
    getVisibleNodeIndex: () => 0,
    getSearchHighlight: (target) => resolver?.(target) ?? null,
  };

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
  app.provide(sidebarTreeContextKey, treeContext);
  app.mount(container);
  await nextTick();
  return container;
}

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.replaceChildren();
  resolvedPrefixes = undefined;
  editorSettings.sidebarHiddenTablePrefixes = [];
  editorSettings.sidebarObjectInfoMode = "none";
  editorSettings.sidebarDensity = "default";
});

describe("TreeItem search highlighting", () => {
  it("renders no highlight marks when search is inactive", async () => {
    const node: TreeNode = { id: "t1", label: "dict_item", type: "table", connectionId: "connection-1", database: "app" };
    const container = await mountTreeItem(node, "");

    expect(container.querySelectorAll("mark.sidebar-search-highlight")).toHaveLength(0);
    expect(container.querySelector(".tree-object-label")?.textContent).toBe("dict_item");
  });

  it("highlights matched characters in labels while keeping full textContent intact", async () => {
    const node: TreeNode = { id: "t1", label: "dict_item", type: "table", connectionId: "connection-1", database: "app" };
    const container = await mountTreeItem(node, "m");

    const label = container.querySelector(".tree-object-label")!;
    const marks = [...label.querySelectorAll("mark.sidebar-search-highlight")].map((el) => el.textContent);
    expect(label.textContent).toBe("dict_item");
    expect(marks).toEqual(["m"]);
  });

  it("uses the same resolved hidden prefixes for plain and highlighted labels", async () => {
    editorSettings.sidebarHiddenTablePrefixes = ["global_"];
    resolvedPrefixes = ["t_"];
    const node: TreeNode = { id: "t1", label: "t_sys_user", type: "table", connectionId: "connection-1", database: "app" };

    const plainLabel = await mountTreeItem(node, "");
    expect(plainLabel.querySelector(".tree-object-label")?.textContent).toBe("...sys_user");

    const visibleMatch = await mountTreeItem(node, "sys");
    expect(visibleMatch.querySelector(".tree-object-label")?.textContent).toBe("...sys_user");
    expect([...visibleMatch.querySelectorAll(".tree-object-label mark.sidebar-search-highlight")].map((el) => el.textContent)).toEqual(["sys"]);

    const prefixOnlyMatch = await mountTreeItem(node, "t_");
    expect(prefixOnlyMatch.querySelector(".tree-object-label")?.textContent).toBe("...sys_user");
    expect([...prefixOnlyMatch.querySelectorAll(".tree-object-label mark.sidebar-search-highlight")].map((el) => el.textContent)).toEqual(["..."]);
  });

  it("never highlights the appended INVALID suffix on invalid objects", async () => {
    const node: TreeNode = { id: "v1", label: "invoice_view", type: "view", valid: false, connectionId: "connection-1", database: "app" };
    const container = await mountTreeItem(node, "in");

    const label = container.querySelector(".tree-object-label")!;
    expect(label.textContent).toBe("invoice_view · INVALID");
    expect([...label.querySelectorAll("mark.sidebar-search-highlight")].map((el) => el.textContent)).toEqual(["in"]);
  });

  it("highlights matching trailing comments and Elasticsearch aliases", async () => {
    editorSettings.sidebarObjectInfoMode = "comment-inline";
    const tableNode: TreeNode = { id: "t2", label: "t_order", type: "table", comment: "用户订单主表", connectionId: "connection-1", database: "app" };
    const tableContainer = await mountTreeItem(tableNode, "订单");

    const commentMarks = [...tableContainer.querySelectorAll(".sidebar-object-comment mark.sidebar-search-highlight")].map((el) => el.textContent);
    expect(tableContainer.querySelector(".sidebar-object-comment")?.textContent).toBe("用户订单主表");
    expect(commentMarks).toEqual(["订单"]);

    const esNode: TreeNode = { id: "es1", label: "logs_2026", type: "elasticsearch-index", searchAliases: ["orders_read", "orders_write"], connectionId: "connection-1" };
    const esContainer = await mountTreeItem(esNode, "ow");
    const aliasMarks = [...esContainer.querySelectorAll("mark.sidebar-search-highlight")].map((el) => el.textContent);
    expect(aliasMarks).toEqual(["o", "w"]);
  });

  it("reuses cached label highlight segments across v-if/v-for and reactive re-renders", async () => {
    const node: TreeNode = { id: "t1", label: "dict_item", type: "table", connectionId: "connection-1", database: "app" };
    const container = document.createElement("div");
    document.body.append(container);

    const resolver = createSidebarSearchHighlightResolver({
      globalQuery: "item",
      regexMode: false,
      matchMode: "fuzzy",
      qualifiedGlobalSearch: null,
      scopedTableQueries: null,
      scopedIndexQueries: null,
    })!;
    const matcher = resolver(node)!;
    const matchLabelSpy = vi.spyOn(matcher, "matchLabel");

    const treeContext: SidebarTreeContext = {
      getVisibleNodes: () => [node],
      getVisibleNodeIndex: () => 0,
      getSearchHighlight: (target) => resolver(target),
    };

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
    app.provide(sidebarTreeContextKey, treeContext);
    app.mount(container);
    await nextTick();

    // Trigger an unrelated reactive re-render on TreeItem.
    editorSettings.sidebarDensity = "compact";
    await nextTick();

    expect(matchLabelSpy).toHaveBeenCalledTimes(1);
    expect([...container.querySelectorAll(".tree-object-label mark.sidebar-search-highlight")].map((el) => el.textContent)).toEqual(["item"]);
  });
});
