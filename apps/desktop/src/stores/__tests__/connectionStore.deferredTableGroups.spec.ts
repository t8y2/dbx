// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { expect, it, vi } from "vitest";
import { applyTableVGroupsToChildren, tableVGroupScopeKey } from "@/lib/table/tableVGroup";
import { canSidebarTreeNodeShowExpander } from "@/lib/sidebar/sidebarTreeItemLayout";
import type { TableVGroupLayout, TreeNode } from "@/types/database";
import { useConnectionStore } from "@/stores/connectionStore";

const { listTables } = vi.hoisted(() => ({ listTables: vi.fn() }));
vi.mock("@/lib/backend/api", async (load) => ({ ...(await load<typeof import("@/lib/backend/api")>()), listTables, saveTableVGroups: async () => {} }));

function fixture() {
  setActivePinia(createPinia());
  listTables.mockReset();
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
  return { store, scope, group };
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
