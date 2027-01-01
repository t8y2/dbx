// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import type { TreeNode } from "@/types/database";
import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return { ...actual, listPlugins: vi.fn().mockResolvedValue([]) };
});

const connection: TreeNode = { id: "fb", type: "connection", connectionId: "fb", label: "Firebird" };

async function setup(readOnly = false) {
  const pinia = createPinia();
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost>>();
  const app = createApp({ render: () => h(SidebarTreeRuntimeHost, { ref: host, node: connection, depth: 0 }) })
    .use(pinia)
    .use(i18n);
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "fb", name: "Firebird", db_type: "firebird", host: "localhost", port: 3050, username: "test", password: "", read_only: readOnly }];
  const queries = useQueryStore(pinia);
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());
  await nextTick();
  const menu = (type: TreeNode["type"], database = "SALES.FDB") => host.value!.buildContextMenu({ id: type, type, connectionId: "fb", database, label: type, tableName: "ORDERS" });
  const wizard = (type: TreeNode["type"], database?: string) => menu(type, database).find((item) => item.label === i18n.global.t("contextMenu.firebirdWizard"));
  return { wizard, menu, queries, store };
}

it("retains the script entry and excludes unsupported contexts", async () => {
  const { wizard, menu } = await setup();
  expect(wizard("group-procedures")?.action).toBeTypeOf("function");
  expect(menu("group-procedures").some((item) => item.label === i18n.global.t("contextMenu.createProcedure"))).toBe(true);
  expect(wizard("group-functions")).toBeUndefined();
  expect(wizard("group-triggers", "")).toBeUndefined();
});

it("does not offer the wizard for a read-only connection", async () => {
  expect((await setup(true)).wizard("group-triggers")).toBeUndefined();
});

it("opens the preview as an ordinary query in the original database even after another menu is built", async () => {
  const { wizard, queries } = await setup();
  const existing = queries.createTab("fb", "SALES.FDB", i18n.global.t("contextMenu.createTrigger"));
  queries.updateSql(existing, "SELECT 1");
  await wizard("group-triggers")!.action!();
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"] input')).not.toBeNull());
  const dialog = document.querySelector('[role="dialog"]')!;
  const name = dialog.querySelector("input")!;
  name.value = "TRG_ORDERS";
  name.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  const sql = dialog.querySelector("pre")!.textContent;
  expect(sql).toContain('CREATE TRIGGER "TRG_ORDERS" FOR "ORDERS"');
  wizard("group-procedures", "ARCHIVE.FDB");
  const before = queries.tabs.length;
  Array.from(dialog.querySelectorAll("button"))
    .find((button) => button.textContent?.trim() === i18n.global.t("contextMenu.newQuery"))!
    .click();
  await nextTick();
  expect(queries.tabs.find((tab) => tab.id === existing)?.sql).toBe("SELECT 1");
  expect(queries.tabs).toHaveLength(before + 1);
  expect(queries.tabs.at(-1)).toMatchObject({ sql, connectionId: "fb", database: "SALES.FDB", mode: "query" });
  expect(queries.tabs.at(-1)?.objectSource).toBeFalsy();
});
