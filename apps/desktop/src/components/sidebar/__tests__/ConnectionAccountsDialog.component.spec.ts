// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import { expect, it, onTestFinished, vi } from "vitest";
import en from "@/i18n/locales/en";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import ConnectionAccountsDialog from "../ConnectionAccountsDialog.vue";

async function mountAccounts() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useConnectionStore(pinia);
  const queries = useQueryStore(pinia);
  const source = { id: "sales", db_type: "postgres" as const, name: "Sales", username: "reader", database: "sales", host: "db.example.test", port: 5432, password: "never-visible" };
  store.connections = [source, { ...source, id: "audit", username: "reports", name: "Audit", database: "history", default_schema: "events", is_production: true, read_only: true }, { ...source, id: "separate", name: "Other project" }, { ...source, id: "other", name: "Other port", port: 6432 }];
  store.activeConnectionId = source.id;
  vi.spyOn(store, "groupIdForConnection").mockImplementation((id) => (id === "separate" ? "another" : null));
  const connect = vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  const open = vi.spyOn(queries, "createTab").mockReturnValue("blank");
  const close = vi.fn();
  const failed = vi.fn();
  const app = createApp({ render: () => h(ConnectionAccountsDialog, { connectionId: source.id, onClose: close, onFailed: failed }) });
  app.use(pinia).use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  const host = document.body.appendChild(document.createElement("div"));
  app.mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    setActivePinia(undefined);
    vi.restoreAllMocks();
  });
  await nextTick();
  const buttons = (label: string) => [...document.querySelectorAll("button")].filter((button) => button.textContent?.trim() === label);
  return { store, connect, open, close, failed, buttons, target: buttons(en.contextMenu.newQuery)[1]! };
}

it("only offers direct accounts in the current group and opens a fresh query at the exact account and default database", async () => {
  const { store, open, connect, close, target, buttons } = await mountAccounts();
  expect(buttons(en.contextMenu.newQuery)).toHaveLength(2);
  expect(document.body.textContent).not.toMatch(/Other project|never-visible|Other port/);
  expect(document.body.textContent).toContain(en.production.title);
  const pending = Promise.withResolvers<void>();
  connect.mockImplementationOnce(async () => pending.promise);
  target.click();
  target.click();
  expect(connect).toHaveBeenCalledTimes(1);
  expect(connect).toHaveBeenCalledWith("audit", { activate: false });
  expect(store.activeConnectionId).toBe("sales");
  pending.resolve();
  await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
  expect(open).toHaveBeenCalledWith("audit", "history", undefined, "query", "events", "", undefined, { forceNew: true });
  expect(store.activeConnectionId).toBe("audit");
  expect(close).toHaveBeenCalledOnce();
});

it.each(["database", "username", "default_schema", "host", "read_only", "is_production", "close"])("never opens or activates a stale profile after %s changes during connection", async (field) => {
  const { store, connect, target, open, buttons } = await mountAccounts();
  const pending = Promise.withResolvers<void>();
  connect.mockImplementationOnce(async () => pending.promise);
  target.click();
  if (field === "close") buttons(en.common.close)[0]!.click();
  else Object.assign(store.connections[1]!, { [field]: field === "is_production" || field === "read_only" ? false : "changed" });
  await nextTick();
  pending.resolve();
  await vi.waitFor(() => expect(buttons(en.contextMenu.newQuery).every((button) => !button.disabled)).toBe(true));
  if (field !== "close") await vi.waitFor(() => expect(document.body.textContent).toContain(en.contextMenu.accountProfilesChanged));
  expect(open).not.toHaveBeenCalled();
  expect(store.activeConnectionId).toBe("sales");
});

it("stops on connection failure and only starts a new profile on explicit request", async () => {
  const { store, connect, open, failed, buttons, target } = await mountAccounts();
  const error = new Error("offline");
  connect.mockRejectedValueOnce(error);
  target.click();
  await vi.waitFor(() => expect(failed).toHaveBeenCalledWith("audit", error));
  expect(connect).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
  expect(store.activeConnectionId).toBe("sales");
  buttons(en.contextMenu.newAccountProfile)[0]!.click();
  expect(store.newConnectionAccountId).toBe("sales");
  expect(store.editingConnectionId).toBeNull();
  store.stopCreatingConnectionInGroup();
  expect(store.newConnectionAccountId).toBeNull();
});

it("allows saving the password during the normal connection prompt without discarding the selected account", async () => {
  const { store, open, connect, target } = await mountAccounts();
  connect.mockImplementationOnce(async () => {
    store.connections[1]!.password = "replacement-placeholder";
    store.connections[1]!.save_password = true;
  });
  target.click();
  await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
});
