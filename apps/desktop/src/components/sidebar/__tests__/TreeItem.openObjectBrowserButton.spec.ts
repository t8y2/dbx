// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import TreeItem from "@/components/sidebar/TreeItem.vue";
import { sidebarTreeRuntimeKey, type SidebarTreeRuntime } from "@/lib/sidebar/sidebarTreeRuntime";
import type { SidebarOrderEntry, TreeNode } from "@/types/database";

const connectionStore = {
  activeConnectionId: "connection-1",
  connectedIds: new Set<string>(),
  connectingIds: new Set<string>(),
  connectionMultiSelectActive: false,
  connectionErrors: {} as Record<string, string>,
  connections: [],
  getConfig: () => ({ id: "connection-1", db_type: "mysql" }),
  getSidebarVisibleFilterSummary: () => null,
  isDefaultDatabase: () => false,
  isDefaultSchema: () => false,
  isPinnedTreeNodeReorderTarget: () => false,
  isTreeNodeChildrenLoaded: () => false,
  isTreeNodePinned: () => false,
  selectedTreeNodeId: null as string | null,
  selectedTreeNodeIds: [] as string[],
  selectedTreeNodeIdsSet: new Set<string>(),
  sidebarLayout: { groups: [] as { id: string; name: string; collapsed: boolean }[], order: [] as SidebarOrderEntry[] },
  sidebarTableSearchQueries: {},
  tableNameFilterForScope: () => undefined,
  treeNodes: [] as TreeNode[],
  treeSelectionAnchorId: null as string | null,
  reorderSidebarEntries: vi.fn(),
};

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => connectionStore,
}));

vi.mock("@/stores/queryStore", () => ({
  useQueryStore: () => ({ openDatabaseKeys: new Set<string>() }),
}));

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: {
      shortcuts: { openDataInNewTab: "" },
      sidebarActivation: "single",
      sidebarAllowHorizontalScroll: false,
      sidebarHiddenTablePrefixes: [],
      sidebarObjectInfoMode: "none",
      sidebarCopyTableNameSeparator: "comma",
      sidebarCopyTableNameIncludeSchema: false,
    },
  }),
}));

vi.mock("@/composables/useToast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

const mountedApps: App[] = [];

async function mountTreeItem(node: TreeNode, runtime: { openObjectBrowserForNode: (node: TreeNode) => void }) {
  const container = document.createElement("div");
  document.body.append(container);
  const app = createApp(
    defineComponent({
      setup: () => () => h(TreeItem, { node, depth: 0 }),
    }),
  );
  mountedApps.push(app);
  app.use(i18n);
  app.provide(sidebarTreeRuntimeKey, runtime as unknown as SidebarTreeRuntime);
  app.mount(container);
  await nextTick();
  return container;
}

function objectBrowserButton(container: HTMLElement) {
  return container.querySelector<HTMLElement>("[data-sidebar-open-object-browser]");
}

function databaseNode(): TreeNode {
  return { id: "db-1", label: "agent_db_dev", type: "database", connectionId: "connection-1", database: "agent_db_dev" };
}

function groupNode(type: TreeNode["type"], label: string, extra: Partial<TreeNode> = {}): TreeNode {
  return { id: `${type}-1`, label, type, connectionId: "connection-1", database: "agent_db_dev", ...extra };
}

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("TreeItem inline open-object-browser button", () => {
  it("renders on the database row and forwards that node", async () => {
    const runtime = { openObjectBrowserForNode: vi.fn() };
    const node = databaseNode();
    const container = await mountTreeItem(node, runtime);

    const button = objectBrowserButton(container);
    expect(button).not.toBeNull();

    button!.click();
    expect(runtime.openObjectBrowserForNode).toHaveBeenCalledWith(node);
  });

  it("renders on the schema row and forwards that node", async () => {
    const runtime = { openObjectBrowserForNode: vi.fn() };
    const node: TreeNode = { id: "schema-1", label: "public", type: "schema", connectionId: "connection-1", database: "agent_db_dev", schema: "public" };
    const container = await mountTreeItem(node, runtime);

    const button = objectBrowserButton(container);
    expect(button).not.toBeNull();

    button!.click();
    expect(runtime.openObjectBrowserForNode).toHaveBeenCalledWith(node);
  });

  it("renders on the connection row and forwards that node", async () => {
    const runtime = { openObjectBrowserForNode: vi.fn() };
    const node: TreeNode = { id: "conn-1", label: "local", type: "connection", connectionId: "connection-1" };
    const container = await mountTreeItem(node, runtime);

    const button = objectBrowserButton(container);
    expect(button).not.toBeNull();
    button!.click();
    expect(runtime.openObjectBrowserForNode).toHaveBeenCalledWith(node);
  });

  it.each(["group-tables", "group-views", "group-procedures", "group-functions", "group-triggers", "group-events"] as const)("renders on the %s row", async (type) => {
    const runtime = { openObjectBrowserForNode: vi.fn() };
    const container = await mountTreeItem(groupNode(type, "分组"), runtime);

    const button = objectBrowserButton(container);
    expect(button).not.toBeNull();
    button!.click();
    expect(runtime.openObjectBrowserForNode).toHaveBeenCalledTimes(1);
  });

  it("stays hidden on plain object rows and on table-level trigger groups", async () => {
    const runtime = { openObjectBrowserForNode: vi.fn() };

    expect(objectBrowserButton(await mountTreeItem({ id: "table-1", label: "orders", type: "table", connectionId: "connection-1", database: "agent_db_dev" }, runtime))).toBeNull();
    expect(objectBrowserButton(await mountTreeItem(groupNode("group-triggers", "触发器", { tableName: "orders", objectName: "orders" }), runtime))).toBeNull();
    expect(objectBrowserButton(await mountTreeItem({ id: "saved-sql-root", label: "查询", type: "saved-sql-root" }, runtime))).toBeNull();
  });

  it("does not add a tab stop: the row itself carries keyboard access", async () => {
    const runtime = { openObjectBrowserForNode: vi.fn() };
    const container = await mountTreeItem(groupNode("group-tables", "表"), runtime);

    // Keyboard users press Enter on the row; the button must not duplicate that
    // stop in the tab order (one entry per object row would flood the tree).
    expect(objectBrowserButton(container)!.getAttribute("tabindex")).toBe("-1");
  });

  it("does not activate the row when the button is pressed", async () => {
    const runtime = { openObjectBrowserForNode: vi.fn() };
    const container = await mountTreeItem(groupNode("group-tables", "表"), runtime);
    const row = container.querySelector<HTMLElement>("[tabindex]");

    objectBrowserButton(container)!.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    expect(runtime.openObjectBrowserForNode).toHaveBeenCalledTimes(1);
    // The click must not bubble into the row's activation handler.
    expect(row?.getAttribute("aria-selected") ?? "false").not.toBe("true");
  });
});
