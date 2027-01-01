// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import * as ddlCache from "@/lib/metadata/objectDdlCache";
import { useToast } from "@/composables/useToast";
import { useConnectionStore } from "@/stores/connectionStore";
import { useProductionSafetyStore } from "@/stores/productionSafetyStore";
import type { QueryResult, TreeNode } from "@/types/database";
import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";

const view: TreeNode = { id: "ora:db:APP:V", type: "view", connectionId: "ora", database: "db", schema: "APP", label: "V" };
const snapshot = (id: string, comment: string): QueryResult => ({ columns: ["ID", "COMMENTS"], rows: [[id, comment]], affected_rows: 0, execution_time_ms: 1 });

async function mountMenu(readOnly = false) {
  const pinia = createPinia();
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost>>();
  const app = createApp(() => h(SidebarTreeRuntimeHost, { ref: host, node: view, depth: 0 }))
    .use(pinia)
    .use(i18n);
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "ora", name: "Oracle", db_type: "oracle", host: "localhost", port: 1521, username: "demo", password: "", database: "db", is_production: true, read_only: readOnly }];
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  vi.spyOn(api, "listPlugins").mockResolvedValue([]);
  const confirm = vi.spyOn(useProductionSafetyStore(pinia), "requestConfirmation").mockResolvedValue(true);
  const query = vi.spyOn(api, "executeQuery").mockResolvedValue(snapshot("1", "old"));
  const refresh = vi.spyOn(store, "refreshObjectListTreeNode").mockResolvedValue(undefined);
  const invalidate = vi.spyOn(ddlCache, "invalidateObjectDdlCache").mockResolvedValue(undefined);
  const browserRefresh = vi.fn();
  window.addEventListener("dbx-refresh-object-browser", browserRefresh);
  onTestFinished(() => {
    window.removeEventListener("dbx-refresh-object-browser", browserRefresh);
    app.unmount();
    vi.restoreAllMocks();
  });
  app.mount(document.createElement("div"));
  await nextTick();
  const item = host.value!.buildContextMenu(view).find((entry) => entry.sidebarActionId === "structureEditor.editComment");
  const edit = async () => {
    await item!.action!();
    const textarea = () => document.querySelector<HTMLTextAreaElement>("[data-view-comment-input]");
    await vi.waitFor(() => expect(textarea()?.value).toBe("old"), { timeout: 5000 });
    const input = textarea()!;
    input.value = "new";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    const button = document.querySelector<HTMLButtonElement>("[data-view-comment-save]")!;
    expect(button.disabled).toBe(false);
    button.click();
    await nextTick();
    return { button, input };
  };
  return { item, edit, query, confirm, refresh, invalidate, browserRefresh };
}

it("hides comment editing for read-only Oracle connections", async () => {
  expect((await mountMenu(true)).item).toBeUndefined();
});

it("retains the edit and skips the second read and write after declining production confirmation", async () => {
  const { edit, confirm, query, refresh } = await mountMenu();
  let decline!: () => void;
  confirm.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        decline = () => resolve(false);
      }),
  );
  const { button, input } = await edit();
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  const escape = () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  expect(button.disabled).toBe(true);
  escape();
  await nextTick();
  expect(input.isConnected).toBe(true);
  decline();
  await vi.waitFor(() => expect(button.disabled).toBe(false));
  expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sql: `COMMENT ON TABLE "APP"."V" IS 'new'` }));
  expect(query).toHaveBeenCalledOnce();
  expect(refresh).not.toHaveBeenCalled();
  expect(input.isConnected).toBe(true);
  expect(input.value).toBe("new");
  escape();
  await vi.waitFor(() => expect(input.isConnected).toBe(false));
});

it.each([
  ["2", "old"],
  ["1", "changed"],
])("rejects a changed object or comment after approval (%s, %s)", async (id, comment) => {
  const { edit, confirm, query, invalidate, browserRefresh } = await mountMenu();
  confirm.mockImplementationOnce(async () => {
    query.mockResolvedValueOnce(snapshot(id, comment));
    return true;
  });
  await edit();
  await vi.waitFor(() => expect(document.querySelector("[role=alert]")?.textContent).toBe(i18n.global.t("sidebarMenu.viewCommentChanged")));
  expect(query).toHaveBeenCalledTimes(2);
  expect(query.mock.calls.every(([, , sql]) => sql.startsWith("SELECT"))).toBe(true);
  expect(invalidate).not.toHaveBeenCalled();
  expect(browserRefresh).not.toHaveBeenCalled();
});

it("keeps the saved change and refreshes the browser even when the sidebar refresh fails", async () => {
  const { edit, query, refresh, invalidate, browserRefresh } = await mountMenu();
  refresh.mockRejectedValueOnce(new Error("refresh failed"));
  const { input } = await edit();
  await vi.waitFor(() => expect(browserRefresh).toHaveBeenCalledOnce());
  expect(query).toHaveBeenCalledTimes(3);
  expect(query.mock.calls[2]?.[2]).toBe(`COMMENT ON TABLE "APP"."V" IS 'new'`);
  expect(invalidate).toHaveBeenCalledWith({ connectionId: "ora", database: "db", schema: "APP", tableName: "V" });
  expect(input.isConnected).toBe(false);
  const { persistentMessages, dismissToast } = useToast();
  const warning = persistentMessages.value.find((entry) => entry.message.includes("refresh failed"));
  expect(warning).toBeDefined();
  dismissToast(warning!.id);
});
