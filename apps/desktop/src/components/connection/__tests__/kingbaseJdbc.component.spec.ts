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
  const add = vi.spyOn(store, "addConnection").mockResolvedValue(undefined);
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

it("routes a new Kingbase custom driver to the JDBC plugin, leaving saved profiles alone", async () => {
  const { add, update } = await mountDialog();
  const search = document.querySelector<HTMLInputElement>("[data-connection-db-search]")!;
  search.value = "Kingbase";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  document.querySelector(".connection-db-picker-option")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  await nextTick();
  button("JDBC · Driver JARs").click();
  await nextTick();
  const url = document.querySelector<HTMLInputElement>(`input[placeholder="${en.connection.jdbcUrlPlaceholder}"]`)!;
  expect(url.value).toMatch(/^jdbc:kingbase8:\/\/.*:54321/);
  expect(document.querySelector("textarea")).not.toBeNull();
  expect(add).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
  expect(testConnectionWithInfo).not.toHaveBeenCalled();
});
