// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { TooltipProvider } from "reka-ui";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import { testConnectionWithInfo } from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import type { ConnectionConfig } from "@/types/database";
import ConnectionDialog from "../ConnectionDialog.vue";

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listenAgentInstallProgress: async () => () => {},
  loadTunnelProfiles: async () => [],
  loadEditorSettings: async () => null,
  saveEditorSettings: async () => {},
  listPlugins: async () => [],
  listInstalledAgentsLocal: async () => [],
  listInstalledAgents: async () => [],
  listSshConfigHosts: async () => [],
  listJdbcDrivers: async () => [],
  listJdbcLocalBundles: async () => [],
  listJdbcMavenBundles: async () => [],
  testConnectionWithInfo: vi.fn(),
}));

async function mountSqlite(fields: Partial<ConnectionConfig>) {
  const editConfig: ConnectionConfig = { id: "sqlite", name: "SQLite", db_type: "sqlite", host: "notes.db", port: 0, username: "", password: "", ...fields };
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  store.connections = [editConfig];
  const update = vi.spyOn(store, "updateConnection").mockResolvedValue(undefined);
  vi.spyOn(store, "updateConnectionDatabaseInfo").mockResolvedValue(undefined);
  const app = createApp({ render: () => h(TooltipProvider, {}, () => h(ConnectionDialog, { open: true, editConfig })) });
  app.use(pinia).use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());
  await nextTick();
  return update;
}

function button(label: string) {
  return Array.from(document.querySelectorAll("button")).find((el) => el.textContent?.trim() === label)!;
}

it("keeps a legacy read-only connection free of a new encoding preference", async () => {
  const update = await mountSqlite({ read_only: true });
  expect(document.querySelector<HTMLButtonElement>("button#sqlite-encoding")?.disabled).toBe(true);
  button("Save").click();
  await vi.waitFor(() => expect(update).toHaveBeenCalled());
  expect(update.mock.calls[0][0].url_params || "").toBe("");
});

it("restores the last detected encoding without opening the file on edit", async () => {
  await mountSqlite({ database_info: { productName: "SQLite", serverCharset: "UTF-8" }, url_params: "dbx_sqlite_encoding=UTF-16LE" });
  expect(document.querySelector<HTMLInputElement>("input#sqlite-encoding[readonly]")?.value).toBe("UTF-8");
  expect(testConnectionWithInfo).not.toHaveBeenCalled();
});

it("saves the selected SQLite creation encoding without normalizing other parameters", async () => {
  const update = await mountSqlite({ url_params: "sqlite_extension=one%20file&sqlite_extension=two" });
  const trigger = document.querySelector<HTMLButtonElement>("#sqlite-encoding")!;
  expect(trigger.textContent).toContain("Default");
  trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await vi.waitFor(() => expect(document.querySelectorAll('[role="option"]')).toHaveLength(4));
  const option = Array.from(document.querySelectorAll('[role="option"]')).find((el) => el.textContent?.trim() === "UTF-16LE")!;
  option.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await vi.waitFor(() => expect(trigger.textContent).toContain("UTF-16LE"));
  button("Save").click();
  await vi.waitFor(() => expect(update).toHaveBeenCalledWith(expect.objectContaining({ url_params: "sqlite_extension=one%20file&sqlite_extension=two&dbx_sqlite_encoding=UTF-16LE" })));
});

it("shows the tested file's encoding read-only instead of its saved preference and invalidates it on path change", async () => {
  vi.mocked(testConnectionWithInfo).mockResolvedValueOnce({ message: "Connected", databaseInfo: { productName: "SQLite", serverCharset: "UTF-16BE" } });
  await mountSqlite({ url_params: "dbx_sqlite_encoding=UTF-16LE" });
  expect(document.querySelector("#sqlite-encoding")?.textContent).toContain("UTF-16LE");
  expect(testConnectionWithInfo).not.toHaveBeenCalled();
  button("Test").click();
  await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>("input#sqlite-encoding[readonly]")?.value).toBe("UTF-16BE"));
  const path = Array.from(document.querySelectorAll("input")).find((input) => input.value === "notes.db")!;
  path.value = "new.db";
  path.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  expect(document.querySelector("button#sqlite-encoding")?.textContent).toContain("UTF-16LE");
  expect(testConnectionWithInfo).toHaveBeenCalledTimes(1);
});
