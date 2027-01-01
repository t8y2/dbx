// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { buildDatabaseTreeNodes } from "@/lib/database/databaseTree";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import type { TreeNode } from "@/types/database";
import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listPlugins: async () => [],
}));

async function setup(source = 'Sales."West"') {
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "pg", db_type: "postgres", name: "Sandbox", database: source, host: "localhost", port: 5432, username: "postgres", password: "" }];
  store.connectedIds.add("pg");
  store.treeNodes = [{ id: "pg", type: "connection", connectionId: "pg", label: "Sandbox", children: buildDatabaseTreeNodes("pg", [{ name: source }, { name: "archive" }]) }];
  const node = store.treeNodes[0].children!.find((item) => item.database === source)!;
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost>>();
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp({ render: () => h(SidebarTreeRuntimeHost, { ref: host, node, depth: 0 }) })
    .use(pinia)
    .use(i18n);
  const queries = useQueryStore(pinia);
  const execute = vi.spyOn(queries, "executeTabSql").mockResolvedValue(undefined);
  const connect = vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  await nextTick();
  const clone = (target: TreeNode = node) => host.value!.buildContextMenu(target).find((item) => item.sidebarActionId === "contextMenu.clonePostgresDatabase");
  async function open(action = clone()) {
    expect(action).toBeDefined();
    action!.action!();
    return vi.waitFor(() => {
      const dialog = document.querySelector<HTMLElement>("[role=dialog]");
      expect(dialog?.querySelector("input")).toBeTruthy();
      return dialog!;
    });
  }
  return { store, node, queries, clone, open, execute, connect };
}

async function type(dialog: HTMLElement, name: string) {
  const input = dialog.querySelector("input")!;
  input.value = name;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  return dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
}

it("previews raw database names and opens a distinct maintenance draft without connecting or executing", async () => {
  const { open, queries, execute, connect, store } = await setup();
  const close = vi.spyOn(store, "closeDatabaseConnection").mockResolvedValue(undefined);
  const dialog = await open();
  expect(dialog.textContent).toContain("DBX");
  expect(dialog.textContent).toContain(i18n.global.t("contextMenu.closeDatabaseConnection"));
  expect(dialog.textContent).toContain("postgres");
  for (const name of ["", 'Sales."West"', "archive", "postgres", "库".repeat(22)]) {
    expect((await type(dialog, name)).disabled).toBe(true);
  }
  const submit = await type(dialog, 'Backup "1"');
  const expected = 'CREATE DATABASE "Backup ""1""" WITH TEMPLATE "Sales.""West""";';
  expect(dialog.querySelector("pre")?.textContent).toBe(expected);
  expect(submit.disabled).toBe(false);
  submit.click();
  await nextTick();
  expect(queries.tabs).toHaveLength(1);
  expect(queries.tabs[0]).toMatchObject({ connectionId: "pg", database: "postgres", sql: expected });
  expect(connect).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});

it("offers cloning only for an unprotected PostgreSQL database", async () => {
  const { node, clone, store } = await setup("sales");
  expect(clone()).toBeDefined();
  for (const db of ["", "template0", "template1"]) expect(clone({ ...node, database: db })).toBeUndefined();
  expect(clone({ ...node, type: "schema", schema: "public" })).toBeUndefined();
  expect(clone({ ...node, catalog: "external" })).toBeUndefined();
  const config = store.connections[0];
  config.read_only = true;
  expect(clone()).toBeUndefined();
  config.read_only = false;
  config.is_production = true;
  expect(clone()).toBeUndefined();
  config.is_production = false;
  config.production_databases = ["sales"];
  expect(clone()).toBeUndefined();
  config.production_databases = [];
  for (const profile of ["opentenbase", "polardb-postgres", "cockroachdb"]) {
    config.driver_profile = profile;
    expect(clone()).toBeUndefined();
  }
});

it("preserves an existing draft, uses template1 for postgres and never executes when cancelled", async () => {
  const { open, queries, execute } = await setup("postgres");
  const first = queries.createTab("pg", "template1", i18n.global.t("contextMenu.clonePostgresDatabase"), "query", undefined, "SELECT 7;");
  const dialog = await open();
  (await type(dialog, "test_copy")).click();
  await nextTick();
  expect(queries.tabs.find((tab) => tab.id === first)?.sql).toBe("SELECT 7;");
  expect(queries.tabs).toHaveLength(2);
  expect(queries.tabs[1]).toMatchObject({ database: "template1", sql: 'CREATE DATABASE "test_copy" WITH TEMPLATE "postgres";' });
  const another = await open();
  await type(another, "other_copy");
  another.querySelector<HTMLButtonElement>('form button[type="button"]')!.click();
  await nextTick();
  expect(queries.tabs).toHaveLength(2);
  expect(execute).not.toHaveBeenCalled();
});

it("rechecks the database list and protection when the dialog is open", async () => {
  const { open, queries, store } = await setup("sales");
  const dialog = await open();
  const submit = await type(dialog, "reporting");
  expect(submit.disabled).toBe(false);
  store.connections[0].production_databases = ["reporting"];
  await nextTick();
  expect(submit.disabled).toBe(true);
  store.connections[0].production_databases = [];
  store.connections[0].read_only = true;
  await nextTick();
  expect(submit.disabled).toBe(true);
  store.connections[0].read_only = false;
  store.treeNodes[0].children = [];
  await nextTick();
  expect(submit.disabled).toBe(true);
  dialog.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  expect(queries.tabs).toHaveLength(0);
});

it("retains the menu's database identity when the row is recycled before the click", async () => {
  const { node, clone, queries, open } = await setup("sales");
  const row = { ...node, label: "Monthly sales" };
  const action = clone(row)!;
  row.database = "archive";
  row.label = "archive";
  const dialog = await open(action);
  (await type(dialog, "sales_copy")).click();
  expect(queries.tabs[0]).toMatchObject({ database: "postgres", sql: 'CREATE DATABASE "sales_copy" WITH TEMPLATE "sales";' });
});
