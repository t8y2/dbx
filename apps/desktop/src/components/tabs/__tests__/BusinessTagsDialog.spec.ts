// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSavedSqlStore } from "@/stores/savedSqlStore";
import type { ConnectionConfig, QueryTab, SavedSqlFile } from "@/types/database";
import BusinessTagsDialog from "../BusinessTagsDialog.vue";

const navigation = vi.hoisted(() => ({ openTableTarget: vi.fn() }));
vi.mock("@/composables/useNavigationTargets", () => ({ useNavigationTargets: () => navigation }));

async function mountTags() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const queries = useQueryStore();
  const connections = useConnectionStore();
  connections.connections = [{ id: "c", name: "Demo", db_type: "postgres" } as ConnectionConfig];
  const library = useSavedSqlStore();
  const file = { id: "report", name: "report", connectionId: "c", database: "shop", sql: "SELECT 'secret'" } as SavedSqlFile;
  vi.spyOn(library, "initFromStorage").mockResolvedValue(undefined);
  vi.spyOn(library, "getFile").mockReturnValue(file);
  const load = vi.spyOn(library, "ensureFileContent").mockResolvedValue(file);
  const open = vi.spyOn(queries, "openSavedSql").mockReturnValue("query");
  const activate = vi.spyOn(queries, "switchTab");
  const run = vi.spyOn(queries, "executeTabSql");
  const table = (schema: string) => ({ id: schema, title: "orders", sql: "", mode: "data", database: "shop", connectionId: "c", tableMeta: { tableName: "orders", schema, columns: [], primaryKeys: [] } }) as unknown as QueryTab;
  const query = { id: "q", title: "report", mode: "query", connectionId: "c", database: "shop", savedSqlId: file.id, sql: "changed draft" } as QueryTab;
  queries.tabs = [table("sales"), table("archive"), query];
  localStorage.removeItem("dbx-business-tags-v1");
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(BusinessTagsDialog, { open: true }))
    .use(pinia)
    .use(i18n);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    localStorage.removeItem("dbx-business-tags-v1");
    vi.restoreAllMocks();
    navigation.openTableTarget.mockReset();
  });
  app.mount(host);
  const input = await vi.waitFor(() => {
    const node = document.querySelector<HTMLInputElement>('[role="dialog"] input:not([type=checkbox])');
    expect(node).toBeTruthy();
    return node!;
  });
  input.value = "Shipping";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  const boxes = document.querySelectorAll<HTMLInputElement>('[role="dialog"] input[type=checkbox]');
  expect(boxes).toHaveLength(3);
  boxes[0].click();
  await nextTick();
  boxes[2].click();
  await nextTick();
  const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((item) => item.textContent.includes(text))!;
  button(i18n.global.t("common.save")).click();
  await nextTick();
  const saved = localStorage.getItem("dbx-business-tags-v1")!;
  expect(saved).not.toContain("secret");
  expect(saved).not.toContain("changed draft");
  expect(saved).not.toContain("archive");
  expect(saved).toContain("sales");
  expect(saved).toContain("report");
  return { queries, load, open, activate, run, connections, restore: () => button("Shipping").click() };
}

it("opens only the missing table and reuses the dirty query without executing or replacing it", async () => {
  const { queries, load, open, activate, run, restore } = await mountTags();
  queries.tabs = queries.tabs.filter((tab) => tab.id !== "sales");
  restore();
  await vi.waitFor(() => expect(activate).toHaveBeenCalledWith("q"));
  expect(navigation.openTableTarget).toHaveBeenCalledTimes(1);
  expect(navigation.openTableTarget).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "c", database: "shop", schema: "sales", tableName: "orders" }));
  expect(navigation.openTableTarget.mock.calls[0][0].whereInput).toBeUndefined();
  expect(load).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  expect(queries.tabs.map((tab) => tab.id)).toEqual(["archive", "q"]);
  expect(queries.tabs[1].sql).toBe("changed draft");
});

it("loads the latest saved file using its bound target without running the query", async () => {
  const { queries, open, run, restore } = await mountTags();
  queries.tabs = [];
  restore();
  await vi.waitFor(() => expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: "report" }), { targetMode: "saved" }));
  expect(run).not.toHaveBeenCalled();
});

it("keeps a stale tag visible and never substitutes a connection with the same name", async () => {
  const { connections, open, restore } = await mountTags();
  connections.connections = [{ id: "new", name: "Demo", db_type: "postgres" } as ConnectionConfig];
  restore();
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).toBeTruthy());
  expect(navigation.openTableTarget).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it("does not overwrite an edit saved by a second window", async () => {
  await mountTags();
  const dialog = document.querySelector('[role="dialog"]')!;
  const edit = Array.from(dialog.querySelectorAll("button")).find((b) => b.getAttribute("aria-label") === i18n.global.t("common.edit"))!;
  edit.click();
  await nextTick();
  const changed = localStorage.getItem("dbx-business-tags-v1")!.replace("Shipping", "Other");
  localStorage.setItem("dbx-business-tags-v1", changed);
  Array.from(dialog.querySelectorAll("button"))
    .find((b) => b.textContent.includes(i18n.global.t("common.save")))!
    .click();
  await nextTick();
  expect(dialog.querySelector('[role="alert"]')).toBeTruthy();
  expect(localStorage.getItem("dbx-business-tags-v1")).toBe(changed);
});

it("opens a saved query and releases the modal before a slow table finishes", async () => {
  const { queries, open, restore } = await mountTags();
  queries.tabs = [];
  let finish!: () => void;
  navigation.openTableTarget.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
  restore();
  await vi.waitFor(() => expect(navigation.openTableTarget).toHaveBeenCalledOnce());
  expect(open).toHaveBeenCalledOnce();
  expect(navigation.openTableTarget.mock.calls[0][0].whereInput).toBeUndefined();
  finish();
});

it("distinguishes blocked storage from missing or malformed tags and retries without overwriting", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  vi.spyOn(useSavedSqlStore(), "initFromStorage").mockResolvedValue(undefined);
  const key = "dbx-business-tags-v1";
  localStorage.setItem(key, "{bad");
  const app = createApp(() => h(BusinessTagsDialog, { open: true }))
    .use(pinia)
    .use(i18n);
  onTestFinished(() => {
    app.unmount();
    vi.restoreAllMocks();
    localStorage.removeItem(key);
  });
  const read = localStorage.getItem.bind(localStorage);
  const blocked = vi.spyOn(localStorage, "getItem").mockImplementation((name) => {
    if (name === key) throw new Error("blocked");
    return read(name);
  });
  app.mount(document.createElement("div"));
  const alert = () => document.querySelector('[role="alert"]')?.textContent;
  const retry = () =>
    Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'))
      .find((button) => button.textContent.trim() === i18n.global.t("common.retry"))!
      .click();
  await vi.waitFor(() => expect(alert()).toBeTruthy());
  const before = alert();
  blocked.mockRestore();
  retry();
  await nextTick();
  expect(alert()).toBeTruthy();
  expect(alert()).not.toBe(before);
  expect(read(key)).toBe("{bad");
  localStorage.setItem(key, "[]");
  retry();
  await nextTick();
  expect(alert()).toBeFalsy();
  expect(document.querySelector('[role="dialog"] input:not([type=checkbox])')).toBeTruthy();
});
