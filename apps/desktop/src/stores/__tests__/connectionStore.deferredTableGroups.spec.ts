// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { expect, it, vi } from "vitest";
import { applyTableVGroupsToChildren, tableVGroupScopeKey } from "@/lib/table/tableVGroup";
import { canSidebarTreeNodeShowExpander } from "@/lib/sidebar/sidebarTreeItemLayout";
import type { TableVGroupLayout, TreeNode } from "@/types/database";
import { useSettingsStore } from "@/stores/settingsStore";
import { useConnectionStore } from "@/stores/connectionStore";

const { listTables, loadSchemaCache } = vi.hoisted(() => ({ listTables: vi.fn(), loadSchemaCache: vi.fn() }));
vi.mock("@/lib/backend/api", async (load) => ({ ...(await load<typeof import("@/lib/backend/api")>()), listTables, loadSchemaCache, checkConnectionHealth: async () => undefined, saveSchemaCache: async () => {}, saveTableVGroups: async () => {} }));

function fixture() {
  setActivePinia(createPinia());
  listTables.mockReset();
  loadSchemaCache.mockReset().mockResolvedValue(null);
  const store = useConnectionStore();
  const scope = { connectionId: "c", database: "db" };
  const layout: TableVGroupLayout = {
    groups: ["a", "b"].map((id) => ({ id, name: id, collapsed: true })),
    order: ["a", "b"].map((id) => ({ type: "group", id, children: [{ type: "table", name: "t_" + id }] })),
  };
  const page: TreeNode[] = [
    { id: "c:db:one", type: "table", label: "one", ...scope },
    { id: "c:db:more", type: "load-more", label: "more", loadMore: { parentId: "c:db", offset: 1, pageSize: 1 }, ...scope },
  ];
  store.connections = [{ id: "c", name: "c", db_type: "mysql", host: "localhost", port: 3306, username: "test", password: "", read_only: false }];
  store.connectedIds.add("c");
  store.tableVGroupLayouts[tableVGroupScopeKey(scope)!] = layout;
  store.treeNodes = [{ id: "c:db", type: "database", label: "db", ...scope, isExpanded: true, objectCount: 1, children: applyTableVGroupsToChildren(page, layout, scope) }];
  const group = () => store.treeNodes[0]!.children!.find((node) => node.vgroupId === "a")!;
  return { store, scope, group, page, layout };
}

it("expands an off-page folder without loading its siblings or resetting the page", async () => {
  const { store, scope, group } = fixture();
  expect(group().children).toEqual([]);
  expect(canSidebarTreeNodeShowExpander(group())).toBe(true);
  listTables.mockResolvedValue([{ name: "t_a", table_type: "TABLE" }]);
  await store.toggleTableVGroupCollapsed(scope, "a");
  expect(listTables.mock.calls[0]?.at(-1).includePatterns).toEqual(["t\\_a"]);
  expect(group().children?.map((child) => child.label)).toEqual(["t_a"]);
  expect(store.treeNodes[0]?.children?.find((child) => child.type === "load-more")?.loadMore?.offset).toBe(1);
  await store.toggleTableVGroupCollapsed(scope, "a");
  await store.toggleTableVGroupCollapsed(scope, "a");
  expect(listTables).toHaveBeenCalledTimes(1);
  expect(store.treeNodes[0]?.objectCount).toBe(2);
});

it("does not publish a delayed response after the group closes", async () => {
  const { store, scope, group } = fixture();
  let finish!: () => void;
  listTables.mockReturnValue(
    new Promise((resolve) => {
      finish = () => resolve([{ name: "t_a", table_type: "TABLE" }]);
    }),
  );
  const opened = store.toggleTableVGroupCollapsed(scope, "a");
  await store.toggleTableVGroupCollapsed(scope, "a");
  finish();
  await opened;
  expect(group().children).toEqual([]);
  expect(store.treeNodes[0]?.objectCount).toBe(1);
});

it("exposes only fetchable table members in the current page and name filter", () => {
  const scope = { connectionId: "c", database: "db" };
  const layout: TableVGroupLayout = {
    groups: [{ id: "a", name: "a", collapsed: true }],
    order: [
      {
        type: "group",
        id: "a",
        children: [
          { type: "table", name: "orders" },
          { type: "table", name: "orphan", rowType: "view" },
        ],
      },
    ],
  };
  const cursor: TreeNode = { id: "more", type: "load-more", label: "more" };
  const nested: TreeNode = { id: "parent", type: "table", label: "parent", children: [cursor] };
  const projected = (rows: TreeNode[], pattern: string) => applyTableVGroupsToChildren(rows, layout, scope, { includePatterns: [pattern], excludePatterns: [] }).find((n) => n.vgroupId === "a")!;
  expect(projected([nested], "orders").hasMembers).not.toBe(true);
  expect(projected([nested, cursor], "orphan").hasMembers).not.toBe(true);
  expect(projected([nested, cursor], "orders").hasMembers).toBe(true);
});
it("allows retry after a failed request without changing the parent page", async () => {
  const { store, scope, group } = fixture();
  listTables.mockRejectedValueOnce(new Error("failed lookup")).mockResolvedValue([{ name: "t_a", table_type: "TABLE" }]);
  await store.toggleTableVGroupCollapsed(scope, "a");
  expect(group().isLoading).not.toBe(true);
  expect(group().children).toEqual([]);
  expect(store.treeNodes[0]?.objectCount).toBe(1);
  await store.toggleTableVGroupCollapsed(scope, "a");
  await store.toggleTableVGroupCollapsed(scope, "a");
  expect(group().children?.map((node) => node.label)).toEqual(["t_a"]);
});

it("hydrates only expanded groups after restoring a cached partial list", async () => {
  const { store, scope, page, group } = fixture();
  useSettingsStore().editorSettings.sidebarObjectDisplay = "simple";
  store.tableVGroupLayouts[tableVGroupScopeKey(scope)!]!.groups[0]!.collapsed = false;
  loadSchemaCache.mockResolvedValue(page);
  const wanted: string[][] = [];
  listTables.mockImplementation(async (...args) => {
    const patterns = args.at(-1)?.includePatterns;
    if (patterns) {
      wanted.push(patterns);
      return [{ name: "t_a", table_type: "TABLE" }];
    }
    return [
      { name: "one", table_type: "TABLE" },
      { name: "t_a", table_type: "TABLE" },
    ];
  });
  await store.loadTables("c", "db");
  expect(loadSchemaCache).toHaveBeenCalled();
  await vi.waitFor(() => expect(group().children?.map((node) => node.label)).toContain("t_a"));
  expect(wanted).toEqual([["t\\_a"]]);
});
