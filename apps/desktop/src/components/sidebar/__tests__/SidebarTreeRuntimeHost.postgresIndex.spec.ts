// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import type { TreeNode } from "@/types/database";
import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";

async function mountGroup() {
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  const query = useQueryStore(pinia);
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost>>();
  const group: TreeNode = { id: "events:__indexes", type: "group-indexes", label: "tree.indexes", connectionId: "pg", database: "sales", schema: "Private", tableName: "Order Items" };
  store.connections = [{ id: "pg", name: "PostgreSQL", db_type: "postgres", host: "localhost", port: 5432, username: "", password: "" }];
  store.treeNodes = [{ id: "events", type: "table", label: "Order Items", connectionId: "pg", database: "sales", schema: "Private", children: [group] }];
  const open = vi.spyOn(query, "openTableStructure");
  const app = createApp({ render: () => h(SidebarTreeRuntimeHost, { ref: host, node: group, depth: 2 }) })
    .use(pinia)
    .use(i18n);
  app.mount(document.createElement("div"));
  onTestFinished(() => {
    app.unmount();
    vi.restoreAllMocks();
  });
  await nextTick();
  const action = () => host.value!.buildContextMenu(group).find((entry) => entry.label === i18n.global.t("structureEditor.addIndex"))?.action;
  return { store, query, group, action, open };
}

it("opens the PostgreSQL table's own indexes tab with a create request", async () => {
  const { query, action, open } = await mountGroup();
  const run = action();
  expect(run).toBeTypeOf("function");
  await run!();
  expect(open).toHaveBeenCalledOnce();
  expect(query.tabs.at(-1)).toMatchObject({
    connectionId: "pg",
    database: "sales",
    schema: "Private",
    structureTableName: "Order Items",
    structureInitialTab: "indexes",
    structureInitialTarget: { kind: "index", action: "create" },
  });
});

it("reuses a draft for the exact schema without disturbing the same table in public", async () => {
  const { query, action } = await mountGroup();
  const other = query.openTableStructure("pg", "sales", "public", "Order Items", "columns");
  const id = query.openTableStructure("pg", "sales", "Private", "Order Items", "columns");
  const draftTab = query.tabs.find((tab) => tab.id === id)!;
  draftTab.structureDraft = { initialized: true, dirty: true, activeTab: "columns", newTableName: "", originalTableComment: "", tableComment: "keep", columns: [], indexes: [], triggers: [], foreignKeys: [] };
  await action()!();
  expect(query.tabs.filter((tab) => tab.mode === "structure")).toHaveLength(2);
  expect(query.activeTabId).toBe(id);
  expect(draftTab.structureDraft.tableComment).toBe("keep");
  expect(draftTab.structureInitialTarget?.action).toBe("create");
  expect(query.tabs.find((tab) => tab.id === other)?.structureInitialTarget).toBeUndefined();
});

it.each(["readOnly", "missingSchema", "catalog", "profile", "differentEngine"])("omits the create action for %s", async (reason) => {
  const { store, group, action } = await mountGroup();
  if (reason === "readOnly") store.connections[0]!.read_only = true;
  if (reason === "missingSchema") group.schema = undefined;
  if (reason === "catalog") group.catalog = "foreign";
  if (reason === "profile") store.connections[0]!.driver_profile = "redshift";
  if (reason === "differentEngine") store.connections[0]!.db_type = "mysql";
  expect(action()).toBeUndefined();
});

it.each(["readOnly", "renamed", "removed"])("discards an old create action after the target is %s", async (reason) => {
  const { store, group, action, open } = await mountGroup();
  const run = action();
  expect(run).toBeTypeOf("function");
  if (reason === "readOnly") store.connections[0]!.read_only = true;
  if (reason === "renamed") group.tableName = "Renamed";
  if (reason === "removed") store.treeNodes = [];
  await run!();
  expect(open).not.toHaveBeenCalled();
});
