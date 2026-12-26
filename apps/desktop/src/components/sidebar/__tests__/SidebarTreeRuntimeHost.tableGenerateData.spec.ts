// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { describe, expect, it, onTestFinished } from "vitest";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import type { DatabaseType, TreeNode } from "@/types/database";
import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";

async function buildTableMenu(dbType: DatabaseType, targetNode: TreeNode) {
  const pinia = createPinia();
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost>>();
  const connection: TreeNode = { id: "conn-1", type: "connection", connectionId: "conn-1", label: "Conn" };
  const app = createApp({ render: () => h(SidebarTreeRuntimeHost, { ref: host, node: connection, depth: 0 }) })
    .use(pinia)
    .use(i18n);
  const connectionStore = useConnectionStore(pinia);
  connectionStore.connections = [{ id: "conn-1", name: "Conn", db_type: dbType, host: "localhost", port: 5432, username: "test", password: "" }];
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());
  await nextTick();
  const menu = host.value!.buildContextMenu(targetNode);
  return { menu, connectionStore };
}

describe("SidebarTreeRuntimeHost table generate data menu action", () => {
  it("shows generate data for ordinary tables and populates tableDataGenerateSource on click", async () => {
    const { menu, connectionStore } = await buildTableMenu("postgres", {
      id: "tbl-orders",
      type: "table",
      connectionId: "conn-1",
      database: "appdb",
      schema: "public",
      label: "orders",
    });
    const item = menu.find((entry) => entry.sidebarActionId === "tableToolbox.generateData");
    expect(item?.action).toBeTypeOf("function");
    item!.action!();
    expect(connectionStore.tableDataGenerateSource).toEqual({
      connectionId: "conn-1",
      database: "appdb",
      schema: "public",
      tableName: "orders",
    });
  });

  it("omits generate data for views, materialized views, SQL Server linked tables, Neo4j, and external catalogs", async () => {
    for (const [dbType, node] of [
      ["postgres", { id: "view-1", type: "view", connectionId: "conn-1", database: "appdb", schema: "public", label: "v_orders" }],
      ["postgres", { id: "mv-1", type: "materialized_view", connectionId: "conn-1", database: "appdb", schema: "public", label: "mv_orders" }],
      ["sqlserver", { id: "linked-1", type: "table", connectionId: "conn-1", database: "appdb", schema: "dbo", linkedServer: "REMOTE_SRV", label: "orders" }],
      ["neo4j", { id: "neo-1", type: "table", connectionId: "conn-1", database: "neo4j", label: "Person" }],
      ["doris", { id: "doris-ext-1", type: "table", connectionId: "conn-1", catalog: "hive_catalog", database: "ods", label: "orders" }],
      ["starrocks", { id: "sr-ext-1", type: "table", connectionId: "conn-1", catalog: "iceberg_catalog", database: "ods", label: "orders" }],
    ] as const) {
      const { menu } = await buildTableMenu(dbType, node);
      expect(menu.find((entry) => entry.sidebarActionId === "tableToolbox.generateData")).toBeUndefined();
    }
  });
});
