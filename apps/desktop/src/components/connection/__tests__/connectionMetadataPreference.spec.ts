// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { TooltipProvider } from "reka-ui";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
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
  disconnectDb: async () => {},
  testConnectionWithInfo: vi.fn(async () => ({ message: "Connected" })),
  listSshConfigHosts: async () => [],
  listJdbcDrivers: async () => [],
  listJdbcLocalBundles: async () => [],
  listJdbcMavenBundles: async () => [],
}));

async function mountDialog(editConfig?: ConnectionConfig) {
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  if (editConfig) store.connections = [editConfig];
  const add = vi.spyOn(store, "addConnection").mockImplementation(async (config) => {
    store.connections.push(config);
  });
  const update = vi.spyOn(store, "updateConnection").mockResolvedValue(undefined);
  vi.spyOn(store, "connect").mockResolvedValue(undefined);
  const app = createApp({ render: () => h(TooltipProvider, {}, () => h(ConnectionDialog, { open: true, editConfig })) });
  app.use(pinia).use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());
  await nextTick();
  return { add, update };
}

function button(label: string) {
  return Array.from(document.querySelectorAll("button")).find((el) => el.textContent?.trim() === label)!;
}

const savePreference = vi.hoisted(() => vi.fn());
vi.mock("@/lib/connection/queryMetadataPreference", async (original) => ({ ...(await original<typeof import("@/lib/connection/queryMetadataPreference")>()), saveAutomaticQueryMetadata: savePreference }));

it("retries the metadata setting on the saved connection instead of creating a duplicate", async () => {
  savePreference.mockReturnValueOnce(false).mockReturnValue(true);
  const { add, update } = await mountDialog();
  const search = document.querySelector<HTMLInputElement>("[data-connection-db-search]")!;
  search.value = "MySQL";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  const mysql = Array.from(document.querySelectorAll(".connection-db-picker-option")).find((el) => el.textContent?.includes("MySQL"))!;
  mysql.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  await nextTick();
  const advanced = button(en.connection.advancedTab);
  advanced.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  advanced.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain(en.connection.autoQueryMetadata));
  const toggle = Array.from(document.querySelectorAll("label"))
    .find((el) => el.textContent?.includes(en.connection.autoQueryMetadata))!
    .querySelector<HTMLButtonElement>("[role=switch]")!;
  toggle.click();
  await nextTick();
  expect(button(en.connection.saveAndConnect).disabled).toBe(false);
  button(en.connection.saveAndConnect).click();
  await vi.waitFor(() => expect(savePreference).toHaveBeenCalledTimes(1));
  const id = add.mock.calls[0]![0].id;
  expect(savePreference).toHaveBeenCalledWith(id, false);
  const errorDialog = button(en.connection.copyError).closest('[role="dialog"]')!;
  Array.from(errorDialog.querySelectorAll("button"))
    .find((el) => el.textContent?.trim() === en.common.close)!
    .click();
  await nextTick();
  button(en.connection.save).click();
  await vi.waitFor(() => expect(savePreference).toHaveBeenCalledTimes(2));
  expect(add).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledTimes(1);
  expect(update.mock.calls[0]![0].id).toBe(id);
});

it("initializes an edited connection from its stored metadata opt-out", async () => {
  const key = "dbx-query-metadata:existing";
  localStorage.setItem(key, "off");
  onTestFinished(() => localStorage.removeItem(key));
  await mountDialog({ id: "existing", name: "Existing", host: "localhost", port: 3306, username: "test", password: "", db_type: "mysql" });
  const advanced = button(en.connection.advancedTab);
  advanced.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  advanced.click();
  await vi.waitFor(() => {
    const toggle = Array.from(document.querySelectorAll("label"))
      .find((el) => el.textContent?.includes(en.connection.autoQueryMetadata))
      ?.querySelector("[role=switch]");
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
  });
});
