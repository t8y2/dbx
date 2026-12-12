// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { DataTabReuseMode } from "@/lib/tabs/dataTabReuseMode";
import type { TreeNode } from "@/types/database";
import SidebarTreeRuntimeHost from "@/components/sidebar/SidebarTreeRuntimeHost.vue";

const connectionStore = {
  treeNodes: [] as TreeNode[],
  sidebarSearchQuery: "",
  activeConnectionId: null as string | null,
  connectedIds: new Set<string>(),
  selectedTreeNodeId: null as string | null,
  selectedTreeNodeIds: [] as string[],
  treeSelectionAnchorId: null as string | null,
  connectionMultiSelectActive: false,
  get selectedTreeNodeIdsSet(): Set<string> {
    return new Set(this.selectedTreeNodeIds);
  },
  getConfig: vi.fn(() => ({ db_type: "postgres", name: "connection" })),
};
const queryStore = { tabs: [] as any[], switchTab: vi.fn(), createTab: vi.fn() };
const settings = {
  sidebarActivation: "single",
  sidebarTableDoubleClickAction: "new-tab" as "default" | "new-tab" | "structure",
  sidebarBrowseObjectsOnDatabaseActivation: false,
  dataTabReuseMode: "same-table" as DataTabReuseMode,
  shortcuts: { openDataInNewTab: "" },
};
const supersede = vi.hoisted(() => vi.fn());
const openData = vi.fn();
const openStructureEditor = vi.hoisted(() => vi.fn());

vi.mock("@/stores/connectionStore", () => ({ CONNECTION_ATTEMPT_CANCELLED_MESSAGE: "connection attempt cancelled", useConnectionStore: () => connectionStore }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => queryStore }));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: settings }) }));
vi.mock("@/stores/savedSqlStore", () => ({ useSavedSqlStore: () => ({}) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/composables/useSqlHighlighter", () => ({ useSqlHighlighter: () => ({ highlight: vi.fn() }) }));
vi.mock("@/composables/useSidebarDataOpenRuntime", () => ({ useSidebarDataOpenRuntime: () => ({ openData }) }));
vi.mock("@/composables/useDatabaseOptions", () => ({ useDatabaseOptions: () => ({ getDatabaseOptions: vi.fn() }) }));
vi.mock("@/composables/useSidebarConnectionMutationRuntime", () => ({ useSidebarConnectionMutationRuntime: () => ({}) }));
vi.mock("@/composables/useSidebarDatabaseSpecificMutationRuntime", () => ({ useSidebarDatabaseSpecificMutationRuntime: () => ({}) }));
vi.mock("@/composables/useSidebarTableMutationRuntime", () => ({ useSidebarTableMutationRuntime: () => ({}) }));
vi.mock("@/composables/useSidebarTreeExportRuntime", () => ({ useSidebarTreeExportRuntime: () => ({}) }));
vi.mock("@/composables/useSidebarTreeToolRuntime", () => ({ useSidebarTreeToolRuntime: () => ({ openStructureEditor }) }));
vi.mock("@/lib/sidebar/sidebarDataOpenCoordinator", () => ({ supersedeSidebarDataNavigation: supersede }));

const apps: App[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) app.unmount();
  document.body.innerHTML = "";
  queryStore.tabs = [];
  connectionStore.treeNodes = [];
  connectionStore.selectedTreeNodeId = null;
  connectionStore.selectedTreeNodeIds = [];
  settings.sidebarActivation = "single";
  settings.sidebarTableDoubleClickAction = "new-tab";
  settings.dataTabReuseMode = "same-table";
  vi.clearAllMocks();
  connectionStore.getConfig.mockReturnValue({ db_type: "postgres", name: "connection" });
});

async function mount(node: TreeNode) {
  connectionStore.treeNodes = [node];
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost> | null>(null);
  const onOpenData = vi.fn();
  const app = createApp(defineComponent({ setup: () => () => h(SidebarTreeRuntimeHost, { ref: host, node, depth: 0, onOpenData }) }));
  app.use(i18n);
  apps.push(app);
  const container = document.createElement("div");
  document.body.appendChild(container);
  app.mount(container);
  await nextTick();
  return { host: host.value!, onOpenData };
}

describe("SidebarTreeRuntimeHost table click navigation", () => {
  const node: TreeNode = { id: "conn:app:public:orders", type: "table", label: "orders", connectionId: "conn", database: "app", schema: "public" };

  it("switches to the matching data tab using the rendered node's full identity", async () => {
    queryStore.tabs = [
      { id: "wrong-schema", mode: "data", connectionId: "conn", database: "app", schema: "other", title: "orders" },
      { id: "match", mode: "data", connectionId: "conn", database: "app", schema: "public", title: "orders" },
    ];
    const { host, onOpenData } = await mount(node);
    host.handleRowClick(node, 1, true);
    expect(supersede).toHaveBeenCalledExactlyOnceWith(node.id);
    expect(queryStore.switchTab).toHaveBeenCalledExactlyOnceWith("match");
    expect(onOpenData).not.toHaveBeenCalled();
  });

  it("switches to an existing HBase tab using its SQL table name", async () => {
    connectionStore.getConfig.mockReturnValue({ db_type: "hbase", name: "connection" });
    queryStore.tabs = [
      { id: "wrong-mode", mode: "data", connectionId: "conn", database: "app", title: "orders" },
      { id: "hbase", mode: "hbase", connectionId: "conn", database: "app", title: "display name", sql: "orders" },
    ];
    const { host, onOpenData } = await mount(node);
    host.handleRowClick(node, 1, true);
    expect(supersede).toHaveBeenCalledExactlyOnceWith(node.id);
    expect(queryStore.switchTab).toHaveBeenCalledExactlyOnceWith("hbase");
    expect(onOpenData).not.toHaveBeenCalled();
  });

  it("leaves the selected row without opening a tab when no table matches", async () => {
    queryStore.tabs = [{ id: "other", mode: "data", connectionId: "conn", database: "app", schema: "public", title: "customers" }];
    connectionStore.selectedTreeNodeId = node.id; // TreeItem selects the row before calling the host.
    const { host, onOpenData } = await mount(node);
    host.handleRowClick(node, 1, true);
    expect(connectionStore.selectedTreeNodeId).toBe(node.id);
    expect(supersede).toHaveBeenCalledExactlyOnceWith(node.id);
    expect(queryStore.switchTab).not.toHaveBeenCalled();
    expect(queryStore.createTab).not.toHaveBeenCalled();
    expect(onOpenData).not.toHaveBeenCalled();
    expect(openData).not.toHaveBeenCalled();
  });

  it("preserves the search Enter action when the pointer-only argument is absent", async () => {
    const { host, onOpenData } = await mount(node);
    host.handleRowClick(node, 1);
    expect(onOpenData).toHaveBeenCalledExactlyOnceWith(node, true, "default", openData);
    expect(supersede).not.toHaveBeenCalled();
    expect(queryStore.switchTab).not.toHaveBeenCalled();
  });

  it("preserves the usual click action when navigation is disabled", async () => {
    settings.sidebarTableDoubleClickAction = "default";
    const { host, onOpenData } = await mount(node);
    host.handleRowClick(node, 1, true);
    expect(onOpenData).toHaveBeenCalledExactlyOnceWith(node, true, "default", openData);
    expect(supersede).not.toHaveBeenCalled();
  });

  it("activates an existing same-table data tab on double-click in default double-activation mode", async () => {
    settings.sidebarActivation = "double";
    settings.sidebarTableDoubleClickAction = "default";
    settings.dataTabReuseMode = "same-table";
    queryStore.tabs = [{ id: "match", mode: "data", connectionId: "conn", database: "app", catalog: "", schema: "", tableMeta: { schema: "public", tableName: "orders" }, title: "orders", result: { columns: ["id"], rows: [] } }];
    const { host, onOpenData } = await mount(node);
    host.handleRowDoubleClick(node, new MouseEvent("dblclick"));
    await nextTick();
    expect(queryStore.switchTab).toHaveBeenCalledExactlyOnceWith("match");
    expect(onOpenData).not.toHaveBeenCalled();
  });

  it("reuses an already-loaded same-table tab on double-click in new-tab mode when reuse is same-table", async () => {
    settings.sidebarTableDoubleClickAction = "new-tab";
    settings.dataTabReuseMode = "same-table";
    queryStore.tabs = [{ id: "match", mode: "data", connectionId: "conn", database: "app", schema: "public", title: "orders", result: { columns: ["id"], rows: [] } }];
    const { host, onOpenData } = await mount(node);
    host.handleRowDoubleClick(node, new MouseEvent("dblclick"));
    await nextTick();
    expect(supersede).toHaveBeenCalledExactlyOnceWith(node.id);
    expect(queryStore.switchTab).toHaveBeenCalledExactlyOnceWith("match");
    expect(onOpenData).not.toHaveBeenCalled();
    expect(openStructureEditor).not.toHaveBeenCalled();
  });

  it("reuses an in-flight same-table tab on double-click in new-tab mode when reuse is same-table", async () => {
    settings.sidebarTableDoubleClickAction = "new-tab";
    settings.dataTabReuseMode = "same-table";
    queryStore.tabs = [{ id: "loading", mode: "data", connectionId: "conn", database: "app", schema: "public", title: "orders", isExecuting: true }];
    const { host, onOpenData } = await mount(node);
    host.handleRowDoubleClick(node, new MouseEvent("dblclick"));
    await nextTick();
    expect(queryStore.switchTab).toHaveBeenCalledExactlyOnceWith("loading");
    expect(onOpenData).not.toHaveBeenCalled();
  });

  it("opens table data with default reuse policy on double-click in new-tab mode when no reusable tab exists", async () => {
    settings.sidebarTableDoubleClickAction = "new-tab";
    settings.dataTabReuseMode = "active-tab";
    const { host, onOpenData } = await mount(node);
    host.handleRowDoubleClick(node, new MouseEvent("dblclick"));
    await nextTick();
    expect(onOpenData).toHaveBeenCalledOnce();
    expect(onOpenData.mock.calls[0]?.[2]).toBe("default");
    expect(openStructureEditor).not.toHaveBeenCalled();
  });

  it("opens a new data tab on double-click in new-tab mode when dataTabReuseMode is always-new", async () => {
    settings.sidebarTableDoubleClickAction = "new-tab";
    settings.dataTabReuseMode = "always-new";
    queryStore.tabs = [{ id: "match", mode: "data", connectionId: "conn", database: "app", schema: "public", title: "orders", result: { columns: ["id"], rows: [] } }];
    const { host, onOpenData } = await mount(node);
    host.handleRowDoubleClick(node, new MouseEvent("dblclick"));
    await nextTick();
    expect(onOpenData).toHaveBeenCalledOnce();
    expect(onOpenData.mock.calls[0]?.[2]).toBe("new-tab");
    expect(queryStore.switchTab).not.toHaveBeenCalled();
    expect(openStructureEditor).not.toHaveBeenCalled();
  });

  it("ignores the trailing second click detail before double-click in new-tab mode", async () => {
    settings.sidebarTableDoubleClickAction = "new-tab";
    queryStore.tabs = [{ id: "match", mode: "data", connectionId: "conn", database: "app", schema: "public", title: "orders", result: { columns: ["id"], rows: [] } }];
    const { host } = await mount(node);
    host.handleRowClick(node, 2, true);
    expect(supersede).not.toHaveBeenCalled();
    expect(queryStore.switchTab).not.toHaveBeenCalled();
  });

  it("immediately locates an open same-table data tab on single click in structure mode", async () => {
    settings.sidebarTableDoubleClickAction = "structure";
    queryStore.tabs = [{ id: "match", mode: "data", connectionId: "conn", database: "app", schema: "public", title: "orders" }];
    const { host, onOpenData } = await mount(node);
    connectionStore.selectedTreeNodeId = node.id;
    connectionStore.selectedTreeNodeIds = [node.id];

    host.handleRowClick(node, 1, true);
    expect(supersede).toHaveBeenCalledExactlyOnceWith(node.id);
    expect(queryStore.switchTab).toHaveBeenCalledExactlyOnceWith("match");
    expect(onOpenData).not.toHaveBeenCalled();
    expect(openData).not.toHaveBeenCalled();
  });

  it("leaves an unopened table selected without opening a data tab on single click in structure mode", async () => {
    vi.useFakeTimers();
    settings.sidebarTableDoubleClickAction = "structure";
    const { host, onOpenData } = await mount(node);
    connectionStore.selectedTreeNodeId = node.id;
    connectionStore.selectedTreeNodeIds = [node.id];

    host.handleRowClick(node, 1, true);
    vi.advanceTimersByTime(600);
    await nextTick();

    expect(connectionStore.selectedTreeNodeId).toBe(node.id);
    expect(supersede).toHaveBeenCalledExactlyOnceWith(node.id);
    expect(queryStore.switchTab).not.toHaveBeenCalled();
    expect(queryStore.createTab).not.toHaveBeenCalled();
    expect(onOpenData).not.toHaveBeenCalled();
    expect(openData).not.toHaveBeenCalled();
    expect(openStructureEditor).not.toHaveBeenCalled();
  });

  it("does not open a data tab before editing structure on a slow double-click (300ms / 500ms apart)", async () => {
    vi.useFakeTimers();
    settings.sidebarTableDoubleClickAction = "structure";
    const { host, onOpenData } = await mount(node);
    connectionStore.selectedTreeNodeId = node.id;
    connectionStore.selectedTreeNodeIds = [node.id];

    for (const gapMs of [300, 500]) {
      openStructureEditor.mockClear();
      onOpenData.mockClear();
      openData.mockClear();
      queryStore.switchTab.mockClear();
      queryStore.createTab.mockClear();

      host.handleRowClick(node, 1, true);
      vi.advanceTimersByTime(gapMs);
      expect(onOpenData).not.toHaveBeenCalled();
      expect(openData).not.toHaveBeenCalled();

      host.handleRowClick(node, 2, true);
      host.handleRowDoubleClick(node, new MouseEvent("dblclick"));
      vi.advanceTimersByTime(500);
      await nextTick();

      expect(openStructureEditor).toHaveBeenCalledOnce();
      expect(onOpenData).not.toHaveBeenCalled();
      expect(openData).not.toHaveBeenCalled();
      expect(queryStore.switchTab).not.toHaveBeenCalled();
      expect(queryStore.createTab).not.toHaveBeenCalled();
    }
  });

  it("handles slow double-click on a table with an existing data tab without creating a duplicate data tab", async () => {
    vi.useFakeTimers();
    settings.sidebarTableDoubleClickAction = "structure";
    queryStore.tabs = [{ id: "match", mode: "data", connectionId: "conn", database: "app", schema: "public", title: "orders" }];
    const { host, onOpenData } = await mount(node);
    connectionStore.selectedTreeNodeId = node.id;
    connectionStore.selectedTreeNodeIds = [node.id];

    host.handleRowClick(node, 1, true);
    expect(queryStore.switchTab).toHaveBeenCalledExactlyOnceWith("match");
    expect(onOpenData).not.toHaveBeenCalled();

    vi.advanceTimersByTime(300);
    host.handleRowClick(node, 2, true);
    host.handleRowDoubleClick(node, new MouseEvent("dblclick"));
    await nextTick();

    expect(openStructureEditor).toHaveBeenCalledOnce();
    expect(queryStore.switchTab).toHaveBeenCalledTimes(1);
    expect(onOpenData).not.toHaveBeenCalled();
    expect(openData).not.toHaveBeenCalled();
  });

  it("locates only already-open tables and never opens data when clicking two tables sequentially in structure mode", async () => {
    vi.useFakeTimers();
    settings.sidebarTableDoubleClickAction = "structure";
    const secondNode: TreeNode = { id: "conn:app:public:customers", type: "table", label: "customers", connectionId: "conn", database: "app", schema: "public" };
    queryStore.tabs = [{ id: "customers-tab", mode: "data", connectionId: "conn", database: "app", schema: "public", title: "customers" }];
    const { host, onOpenData } = await mount(node);
    connectionStore.treeNodes = [node, secondNode];

    // Click unopened first table, wait 300ms, then click opened second table.
    connectionStore.selectedTreeNodeId = node.id;
    connectionStore.selectedTreeNodeIds = [node.id];
    host.handleRowClick(node, 1, true);
    vi.advanceTimersByTime(300);
    expect(queryStore.switchTab).not.toHaveBeenCalled();
    expect(onOpenData).not.toHaveBeenCalled();

    connectionStore.selectedTreeNodeId = secondNode.id;
    connectionStore.selectedTreeNodeIds = [secondNode.id];
    host.handleRowClick(secondNode, 1, true);
    expect(queryStore.switchTab).toHaveBeenCalledExactlyOnceWith("customers-tab");
    expect(onOpenData).not.toHaveBeenCalled();

    // Immediately click back to the unopened first table: does not open a data tab.
    queryStore.switchTab.mockClear();
    connectionStore.selectedTreeNodeId = node.id;
    connectionStore.selectedTreeNodeIds = [node.id];
    host.handleRowClick(node, 1, true);
    vi.advanceTimersByTime(500);
    await nextTick();

    expect(queryStore.switchTab).not.toHaveBeenCalled();
    expect(queryStore.createTab).not.toHaveBeenCalled();
    expect(onOpenData).not.toHaveBeenCalled();
    expect(openData).not.toHaveBeenCalled();
    expect(openStructureEditor).not.toHaveBeenCalled();
  });

  it("keeps existing open-data entry points working in structure mode", async () => {
    settings.sidebarTableDoubleClickAction = "structure";
    const { host, onOpenData } = await mount(node);

    // Search Enter path (without tableClickNavigation) opens table data.
    host.handleRowClick(node, 1);
    expect(onOpenData).toHaveBeenCalledExactlyOnceWith(node, true, "default", openData);

    // Modifier-click shortcut path opens table data in a new tab.
    onOpenData.mockClear();
    host.openDataInNewTab(node);
    expect(onOpenData).toHaveBeenCalledOnce();
    expect(onOpenData.mock.calls[0]?.[0]).toEqual(node);
    expect(onOpenData.mock.calls[0]?.[1]).toBe(false);
    expect(onOpenData.mock.calls[0]?.[2]).toBe("new-tab");
  });

  it("falls back to reuse-aware data open when the connection cannot edit table structure", async () => {
    settings.sidebarTableDoubleClickAction = "structure";
    settings.dataTabReuseMode = "same-table";
    connectionStore.getConfig.mockReturnValue({ db_type: "hbase", name: "connection" });
    queryStore.tabs = [{ id: "hbase", mode: "hbase", connectionId: "conn", database: "app", title: "orders", sql: "orders" }];
    const { host, onOpenData } = await mount(node);

    host.handleRowDoubleClick(node, new MouseEvent("dblclick"));
    await nextTick();
    expect(openStructureEditor).not.toHaveBeenCalled();
    expect(queryStore.switchTab).toHaveBeenCalledExactlyOnceWith("hbase");
    expect(onOpenData).not.toHaveBeenCalled();

    queryStore.switchTab.mockClear();
    settings.dataTabReuseMode = "always-new";
    host.handleRowDoubleClick(node, new MouseEvent("dblclick"));
    await nextTick();
    expect(onOpenData).toHaveBeenCalledOnce();
    expect(onOpenData.mock.calls[0]?.[2]).toBe("new-tab");
  });
});
