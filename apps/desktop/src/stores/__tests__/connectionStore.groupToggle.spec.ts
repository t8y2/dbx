import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { ConnectionConfig, SidebarLayout, TreeNode } from "@/types/database";

function connection(id: string): ConnectionConfig {
  return {
    id,
    name: id,
    db_type: "mysql",
    host: "127.0.0.1",
    port: 3306,
    username: "root",
    password: "",
    connect_timeout_secs: 10,
    query_timeout_secs: 30,
    connect_timeout_inherit: false,
    query_timeout_inherit: false,
  };
}

let saveSidebarLayout: Mock;

describe("connectionStore connection-group expand/collapse preservation", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal("localStorage", {
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    });
    saveSidebarLayout = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      loadEditorSettings: vi.fn().mockResolvedValue(null),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveEditorSettings: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout,
    }));
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  async function setupGroupedTree() {
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const layout: SidebarLayout = {
      groups: [
        { id: "grp-parent", name: "Parent", collapsed: false },
        { id: "grp-child", name: "Child", collapsed: false },
      ],
      order: [
        {
          type: "group",
          id: "grp-parent",
          children: [
            {
              type: "group",
              id: "grp-child",
              children: [{ type: "connection", id: "conn-1" }],
            },
          ],
        },
        { type: "connection", id: "conn-2" },
      ],
    };

    store.connections = [connection("conn-1"), connection("conn-2")];
    store.sidebarLayout = structuredClone(layout);
    const loadedTable: TreeNode = { id: "conn-1:app:__tables:users", label: "users", type: "table", connectionId: "conn-1", database: "app" };
    const loadedTablesGroup: TreeNode = { id: "conn-1:app:__tables", label: "Tables", type: "group-tables", connectionId: "conn-1", database: "app", isExpanded: true, children: [loadedTable] };
    const loadedDb: TreeNode = { id: "conn-1:app", label: "app", type: "database", connectionId: "conn-1", database: "app", isExpanded: true, children: [loadedTablesGroup] };
    const conn1Node: TreeNode = { id: "conn-1", label: "conn-1", type: "connection", connectionId: "conn-1", isExpanded: true, children: [loadedDb] };
    const childGroupNode: TreeNode = { id: "grp-child", label: "Child", type: "connection-group", isExpanded: true, children: [conn1Node] };
    const parentGroupNode: TreeNode = { id: "grp-parent", label: "Parent", type: "connection-group", isExpanded: true, children: [childGroupNode] };
    const siblingConnNode: TreeNode = { id: "conn-2", label: "conn-2", type: "connection", connectionId: "conn-2", isExpanded: true, children: [{ id: "conn-2:other", label: "other", type: "database", connectionId: "conn-2", isExpanded: true, children: [] }] };
    store.treeNodes = [parentGroupNode, siblingConnNode];

    return { store, parentGroupNode, childGroupNode, conn1Node, loadedDb, loadedTablesGroup, loadedTable, siblingConnNode };
  }

  it("toggles connection-group collapse and re-expand in place without rebuilding the tree or dropping loaded child nodes", async () => {
    vi.useFakeTimers();
    const { store } = await setupGroupedTree();
    const initialTreeRef = store.treeNodes;
    const parentBefore = store.treeNodes[0]!;
    const childGroupBefore = parentBefore.children![0]!;
    const conn1Before = childGroupBefore.children![0]!;
    const conn1ChildrenBefore = conn1Before.children!;
    const dbBefore = conn1ChildrenBefore[0]!;
    const siblingBefore = store.treeNodes[1]!;

    // Collapse parent group
    store.toggleConnectionGroupCollapsed("grp-parent");

    // Tree array and every node/children reference remain intact (no rebuild)
    expect(store.treeNodes).toBe(initialTreeRef);
    expect(store.treeNodes[0]).toBe(parentBefore);
    expect(store.treeNodes[0]!.children![0]).toBe(childGroupBefore);
    expect(store.treeNodes[0]!.children![0]!.children![0]).toBe(conn1Before);
    expect(conn1Before.children).toBe(conn1ChildrenBefore);
    expect(conn1Before.children![0]).toBe(dbBefore);
    expect(store.treeNodes[1]).toBe(siblingBefore);

    // Expansion states updated in place and layout synced
    expect(parentBefore.isExpanded).toBe(false);
    expect(childGroupBefore.isExpanded).toBe(false);
    expect(conn1Before.isExpanded).toBe(false);
    expect(dbBefore.isExpanded).toBe(false);
    // Sibling outside the toggled group is untouched
    expect(siblingBefore.isExpanded).toBe(true);
    expect(store.sidebarLayout.groups.find((g) => g.id === "grp-parent")?.collapsed).toBe(true);
    expect(store.sidebarLayout.groups.find((g) => g.id === "grp-child")?.collapsed).toBe(true);

    // Re-expand parent group
    store.toggleConnectionGroupCollapsed("grp-parent");

    expect(store.treeNodes).toBe(initialTreeRef);
    expect(store.treeNodes[0]).toBe(parentBefore);
    expect(conn1Before.children).toBe(conn1ChildrenBefore);
    expect(conn1Before.children![0]).toBe(dbBefore);
    expect(parentBefore.isExpanded).toBe(true);
    expect(childGroupBefore.isExpanded).toBe(false);
    expect(store.sidebarLayout.groups.find((g) => g.id === "grp-parent")?.collapsed).toBe(false);
    expect(store.sidebarLayout.groups.find((g) => g.id === "grp-child")?.collapsed).toBe(true);

    await vi.advanceTimersByTimeAsync(300);
    expect(saveSidebarLayout).toHaveBeenCalledTimes(1);
  });

  it("expandConnectionGroups and collapseAllTreeNodes preserve node identities and loaded children without rebuilding", async () => {
    const { store } = await setupGroupedTree();
    const initialTreeRef = store.treeNodes;
    const parentBefore = store.treeNodes[0]!;
    const childGroupBefore = parentBefore.children![0]!;
    const conn1Before = childGroupBefore.children![0]!;
    const conn1ChildrenBefore = conn1Before.children!;

    store.collapseAllTreeNodes();
    expect(store.treeNodes).toBe(initialTreeRef);
    expect(store.treeNodes[0]).toBe(parentBefore);
    expect(conn1Before.children).toBe(conn1ChildrenBefore);
    expect(parentBefore.isExpanded).toBe(false);
    expect(childGroupBefore.isExpanded).toBe(false);
    expect(conn1Before.isExpanded).toBe(false);
    expect(store.sidebarLayout.groups.every((g) => g.collapsed)).toBe(true);

    store.expandConnectionGroups(["grp-parent", "grp-child"]);
    expect(store.treeNodes).toBe(initialTreeRef);
    expect(store.treeNodes[0]).toBe(parentBefore);
    expect(conn1Before.children).toBe(conn1ChildrenBefore);
    expect(parentBefore.isExpanded).toBe(true);
    expect(childGroupBefore.isExpanded).toBe(true);
    expect(store.sidebarLayout.groups.every((g) => !g.collapsed)).toBe(true);
  });
});
