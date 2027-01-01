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
  async function open() {
    const action = clone();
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
  const { open, queries, execute, connect } = await setup();
  const dialog = await open();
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
  expect(execute).not.toHaveBeenCalled();
});
