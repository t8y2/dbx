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
