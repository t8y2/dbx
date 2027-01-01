// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import type { TreeNode } from "@/types/database";
import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";

const partition: TreeNode = { id: "part1", type: "partition", connectionId: "db", database: "sales", tableName: "orders", objectName: "p2026", label: "p2026 (RANGE: 2027)" };

function mountSidebar(profile = "mysql") {
  const pinia = createPinia();
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost>>();
  const app = createApp(() => h(SidebarTreeRuntimeHost, { ref: host, node: partition, depth: 0 }));
  app.use(pinia).use(i18n);
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "db", name: "Sales", db_type: "mysql", driver_profile: profile, host: "localhost", port: 3306, username: "", password: "" }];
  const connect = vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  vi.spyOn(api, "listPlugins").mockResolvedValue([]);
  const query = useQueryStore(pinia);
  const execute = vi.spyOn(query, "executeTabSql");
  app.mount(document.createElement("div"));
  onTestFinished(() => {
    app.unmount();
    vi.restoreAllMocks();
  });
  const action = (target: TreeNode) => host.value!.buildContextMenu(target).find((item) => item.sidebarActionId === "contextMenu.newQuery")?.action;
  const doubleClick = (target: TreeNode) => host.value!.handleRowDoubleClick(target, new MouseEvent("dblclick"));
  return { action, doubleClick, query, execute, connect, store };
}

it("opens a MySQL partition query using the raw name on double click without executing it", async () => {
  const { doubleClick, query, execute } = mountSidebar();
  doubleClick(partition);
  await vi.waitFor(() => expect(query.tabs).toHaveLength(1));
  expect(query.tabs[0]).toMatchObject({ connectionId: "db", database: "sales", sql: "SELECT * FROM `sales`.`orders` PARTITION (`p2026`);" });
  expect(execute).not.toHaveBeenCalled();
});

it("keeps the database, table and partition separate in a menu query", async () => {
  const { action, query, execute } = mountSidebar();
  const open = action({ ...partition, database: "sales.eu", tableName: "sales orders", objectName: "p`1" });
  expect(open).toBeDefined();
  await open!();
  expect(query.tabs[0]).toMatchObject({ database: "sales.eu", sql: "SELECT * FROM `sales.eu`.`sales orders` PARTITION (`p``1`);" });
  expect(execute).not.toHaveBeenCalled();
});

it.each(["mariadb", "tdsql", "doris", "starrocks"])("does not infer native syntax from %s partition metadata", (profile) => {
  const { action, doubleClick, connect } = mountSidebar(profile);
  expect(action(partition)).toBeUndefined();
  doubleClick(partition);
  expect(connect).not.toHaveBeenCalled();
});

it("requires the raw partition name and a complete MySQL table identity", () => {
  const { action, doubleClick, connect } = mountSidebar();
  for (const node of [
    { ...partition, objectName: undefined },
    { ...partition, database: "" },
    { ...partition, tableName: " " },
    { ...partition, type: "subpartition" as const },
  ]) {
    expect(action(node)).toBeUndefined();
    doubleClick(node);
  }
  expect(connect).not.toHaveBeenCalled();
});

it("rechecks server support after connecting and never falls back to a whole table query", async () => {
  const { action, query, store, connect } = mountSidebar();
  const config = store.connections[0]!;
  const oldVersion = { productVersion: "5.5.62" };
  connect.mockImplementationOnce(async () => {
    config.database_info = oldVersion;
  });
  await action(partition)!();
  expect(query.tabs).toHaveLength(0);
  expect(action(partition)).toBeUndefined();
  for (const [productVersion, allowed] of [
    ["5.6.1", false],
    ["5.6.2", true],
    ["5.7.44-log", true],
    ["8.0.36", true],
    ["8.0-MyCat", false],
  ] as const) {
    config.database_info = { productVersion };
    expect(Boolean(action(partition))).toBe(allowed);
  }
});

it("discards a late first connection when a same-named partition in another database wins", async () => {
  const { action, doubleClick, connect, query } = mountSidebar();
  const pending = Promise.withResolvers<void>();
  connect.mockReturnValueOnce(pending.promise);
  const first = action(partition)!();
  doubleClick({ ...partition, id: "other", database: "archive" });
  await vi.waitFor(() => expect(query.tabs).toHaveLength(1));
  pending.resolve();
  await first;
  expect(query.tabs).toHaveLength(1);
  expect(query.tabs[0]).toMatchObject({ database: "archive", sql: "SELECT * FROM `archive`.`orders` PARTITION (`p2026`);" });
});
