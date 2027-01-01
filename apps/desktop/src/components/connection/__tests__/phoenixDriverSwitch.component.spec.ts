// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { TooltipProvider } from "reka-ui";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, shallowRef, type ComponentPublicInstance } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import { PHOENIX_COMPATIBILITY_ARTIFACT_NAMES, PHOENIX_COMPATIBILITY_COORDINATE, PHOENIX_COMPATIBILITY_RUNTIME_ID } from "@/lib/database/phoenixCompatibilityRuntime";
import type { ConnectionConfig } from "@/types/database";
import ConnectionDialog from "../ConnectionDialog.vue";

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listenAgentInstallProgress: async () => () => {},
  loadTunnelProfiles: async () => [],
  loadEditorSettings: async () => null,
  saveEditorSettings: async () => {},
  listPlugins: async () => [{ manifest: { id: "jdbc", drivers: [], capabilities: [{ id: "jdbc.external-classpath-isolation-v1" }] }, compatibility: { compatible: true } }],
  listInstalledAgentsLocal: async () => [],
  listInstalledAgents: async () => [],
  listSshConfigHosts: async () => [],
  listJdbcDrivers: async () => [manual, extra, companion].map((path) => ({ name: path, path })),
  listJdbcLocalBundles: async () => [{ id: "custom", name: "Imported Phoenix", artifacts: [{ path: otherDriver }, { path: extra }] }],
  listJdbcMavenBundles: async () => [{ id, coordinate: PHOENIX_COMPATIBILITY_COORDINATE, artifacts }],
}));

const id = PHOENIX_COMPATIBILITY_COORDINATE.replace(/[^A-Za-z0-9.-]/g, "_");
const artifacts = PHOENIX_COMPATIBILITY_ARTIFACT_NAMES.map((file_name) => ({ file_name, path: `C:\\jdbc\\maven\\${id}\\jars\\${file_name}` }));
const manual = `/manual/${PHOENIX_COMPATIBILITY_ARTIFACT_NAMES[0]}`;
const companion = `/manual/${PHOENIX_COMPATIBILITY_ARTIFACT_NAMES[1]}`;
const extra = "/auth/extra.jar";
const otherDriver = "/manual/phoenix-client-embedded-hbase-2.5-5.2.1.jar";

it("switches from managed Phoenix 5.0 to an imported driver without dropping custom classpath entries", async () => {
  const resources = ["/conf/hbase-site.xml", "/conf", "/auth/custom.jar"];
  const editConfig: ConnectionConfig = { id: "test", name: "Phoenix", db_type: "jdbc", driver_profile: "phoenix", connection_string: "jdbc:phoenix:localhost", jdbc_driver_paths: resources, host: "", port: 0, username: "", password: "" };
  const dialog = shallowRef<ComponentPublicInstance>();
  const app = createApp({ render: () => h(TooltipProvider, {}, () => h(ConnectionDialog, { ref: dialog, open: true, editConfig })) });
  app.use(createPinia()).use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());
  const { setupState } = dialog.value!.$ as unknown as {
    setupState: { jdbcDriverSelectItems: { id: string }[]; onJdbcDriverSelect(id: string): void; jdbcDriverPathsInput: string };
  };
  const managed = `phoenix:direct:${PHOENIX_COMPATIBILITY_RUNTIME_ID}`;
  const paths = () => setupState.jdbcDriverPathsInput.split("\n");
  await vi.waitFor(() => expect(setupState.jdbcDriverSelectItems.map((item) => item.id)).toContain(managed));
  setupState.onJdbcDriverSelect(managed);
  expect(paths()).toEqual([...resources, ...artifacts.map(({ path }) => path)]);
  setupState.onJdbcDriverSelect(`manual:${extra}`);
  setupState.onJdbcDriverSelect(`manual:${companion}`);
  expect(paths()).toEqual([...resources, ...artifacts.map(({ path }) => path), extra, companion]);
  setupState.onJdbcDriverSelect(`manual:${manual}`);
  expect(paths()).toEqual([...resources, extra, companion, manual]);
  // Manual selections remain additive and deduplicate shared dependencies.
  setupState.onJdbcDriverSelect("local:custom");
  expect(paths()).toEqual([...resources, extra, companion, manual, otherDriver]);
  // Reopened classpaths do not depend on the previously selected picker ID.
  setupState.jdbcDriverPathsInput = [...resources, ...artifacts.map(({ path }) => path.replaceAll("\\", "/"))].join("\r\n");
  setupState.onJdbcDriverSelect("local:custom");
  expect(paths()).toEqual([...resources, otherDriver, extra]);
});
