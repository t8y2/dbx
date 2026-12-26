// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { TooltipProvider } from "reka-ui";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import { testConnectionWithInfo } from "@/lib/backend/api";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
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
  const update = vi.spyOn(store, "updateConnection").mockImplementation(async (config) => config);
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

const postgres = { db_type: "postgres", driver_profile: "polardb-postgres", driver_label: "PolarDB (PostgreSQL)" } as const;

it("switches the single PolarDB preset between protocols and saves PostgreSQL defaults", async () => {
  const { add } = await mountDialog();
  const search = document.querySelector<HTMLInputElement>("[data-connection-db-search]")!;
  search.value = "PolarDB";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  const options = document.querySelectorAll(".connection-db-picker-option");
  expect(options).toHaveLength(1);
  options[0].dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  await nextTick();
  expect(button("MySQL").getAttribute("aria-pressed")).toBe("true");
  const preview = () => document.querySelector<HTMLInputElement>("[data-connection-url-preview]")!.value;
  button("PostgreSQL").click();
  await nextTick();
  expect(preview()).toMatch(/^postgresql:\/\/.*:5432/);
  button("MySQL").click();
  await nextTick();
  expect(preview()).toMatch(/^mysql:\/\/.*:3306/);
  button("PostgreSQL").click();
  await nextTick();
  button("Test").click();
  await vi.waitFor(() => expect(testConnectionWithInfo).toHaveBeenCalledWith(expect.objectContaining({ ...postgres, port: 5432, username: "postgres" })));
  button("Save & Connect").click();
  await vi.waitFor(() => expect(add).toHaveBeenCalledWith(expect.objectContaining({ ...postgres, port: 5432, username: "postgres" }), null));
});

it("restores a saved PolarDB PostgreSQL profile and retains it when parsing a URL from MySQL mode", async () => {
  const saved = { ...postgres, id: "polar", name: "PolarDB", host: "localhost", port: 5432, username: "postgres", password: "" };
  const { update } = await mountDialog(saved);
  expect(button("PostgreSQL").getAttribute("aria-pressed")).toBe("true");
  button("MySQL").click();
  await nextTick();
  const parse = document.querySelector<HTMLButtonElement>('[aria-label="Parse connection URL"]')!;
  const input = parse.closest("div")!.querySelector("input")!;
  input.value = "postgresql://analyst@pg.example.test:5544/reports";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  parse.click();
  await nextTick();
  expect(button("PostgreSQL").getAttribute("aria-pressed")).toBe("true");
  button("Save").click();
  await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
  expect(update.mock.calls[0][0]).toMatchObject({ ...postgres, host: "pg.example.test", username: "analyst", port: 5544, database: "reports" });
  expect(update.mock.calls[0][1]).toMatchObject({ expectedFingerprint: connectionConfigFingerprint(saved), preserveNavigationVisibility: expect.arrayContaining(["visible_schemas", "visible_databases"]) });
});

it("keeps custom credentials and endpoints but clears MySQL parameters when switching an existing connection", async () => {
  const custom = { host: "polar.example.test", port: 15432, username: "app-user", password: "secret", database: "orders" };
  const saved: ConnectionConfig = { id: "polar", name: "PolarDB", db_type: "mysql", driver_profile: "polardb", url_params: "charSet=utf8mb4", ...custom };
  const { update } = await mountDialog(saved);
  button("PostgreSQL").click();
  await nextTick();
  button("Save").click();
  await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
  expect(update.mock.calls[0][0]).toMatchObject({ ...postgres, ...custom });
  expect(update.mock.calls[0][1]).toMatchObject({ expectedFingerprint: connectionConfigFingerprint(saved), preserveNavigationVisibility: [] });
  expect(update.mock.calls[0][0].url_params || "").toBe("");
});
