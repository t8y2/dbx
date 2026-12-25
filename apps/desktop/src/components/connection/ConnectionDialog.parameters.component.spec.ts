// @vitest-environment happy-dom
import { createApp, h, nextTick, ref, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import en from "@/i18n/locales/en";
import type { ConnectionConfig } from "@/types/database";
import ConnectionDialog, { type ConfigTab } from "./ConnectionDialog.vue";

const mocks = vi.hoisted(() => {
  const editorSettings: Record<string, unknown> = {
    sidebarShowConnectionNotes: false,
    globalConnectTimeoutSecs: 10,
    globalQueryTimeoutSecs: 30,
    globalWriteTimeoutSecs: 30,
    globalIdleDisconnectSecs: 0,
    globalKeepaliveIntervalSecs: 0,
    redisValuePreviewLimitKiB: 64,
    deepLinkConnectionConfirmMode: "auto",
  };
  return {
    editorSettings,
    settings: {
      editorSettings,
      rememberedDatabaseForConnection: vi.fn(() => ""),
      updateEditorSettings: vi.fn(),
      updateEditorSettingsAndPersist: vi.fn(async () => {}),
      persistEditorSettings: vi.fn(async () => {}),
    },
    connection: {
      connectionGroupOptions: [],
      newConnectionGroupId: null,
      selectedConnectionGroupId: null,
      getConfig: vi.fn(),
      connections: [],
      connectedIds: new Set<string>(),
      clearConnectionError: vi.fn(),
      startEditing: vi.fn(),
      stopEditing: vi.fn(),
    },
    tunnel: { profiles: [], profileById: vi.fn(), init: vi.fn(async () => {}) },
    api: {
      testConnectionWithInfo: vi.fn(async () => ({ message: "Connected" })),
      connectionParameters: vi.fn(async () => ({ available: true, parameters: [] })),
      listenAgentInstallProgress: vi.fn(async () => () => {}),
      listPlugins: vi.fn(async () => []),
      listJdbcDrivers: vi.fn(async () => []),
      listJdbcMavenBundles: vi.fn(async () => []),
      listJdbcLocalBundles: vi.fn(async () => []),
      listSshConfigHosts: vi.fn(async () => []),
      listInstalledAgentsLocal: vi.fn(async () => []),
    },
  };
});

vi.mock("@/lib/backend/api", () => mocks.api);
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
vi.mock("@/stores/connectionStore", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/stores/connectionStore")>()), useConnectionStore: () => mocks.connection }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({}) }));
vi.mock("@/stores/tunnelProfileStore", () => ({ useTunnelProfileStore: () => mocks.tunnel }));
vi.mock("@/stores/settingsStore", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/stores/settingsStore")>()), useSettingsStore: () => mocks.settings }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("./ConnectionWatermarkSettings.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/common/VisibleNameChecklist.vue", () => ({ default: { render: () => null } }));
vi.mock("./SavePasswordCheckbox.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/icons/DatabaseIcon.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/plugins/PluginConnectionFields.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/plugins/PluginIcon.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/editor/DangerConfirmDialog.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/sidebar/VisibleSchemasDialog.vue", () => ({ default: { render: () => null } }));
vi.mock("./CloudflareD1ConnectionFields.vue", () => ({ default: { render: () => null } }));
vi.mock("./SpannerConnectionFields.vue", () => ({ default: { render: () => null } }));

const config = {
  id: "mysql-1",
  name: "MySQL",
  db_type: "mysql",
  driver_profile: "mysql",
  driver_label: "MySQL",
  host: "127.0.0.1",
  port: 3306,
  username: "root",
  password: "",
  url_params: "",
} as ConnectionConfig;

let app: App | undefined;

afterEach(() => {
  app?.unmount();
  app = undefined;
  document.body.replaceChildren();
  vi.clearAllMocks();
});

function mountEditor(editConfig: ConnectionConfig, initialTab?: ConfigTab) {
  mocks.connection.getConfig.mockReturnValue(editConfig);
  const open = ref(true);
  const host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({
    render: () => h(TooltipProvider, null, () => h(ConnectionDialog, { open: open.value, "onUpdate:open": (value: boolean) => (open.value = value), editConfig, initialTab })),
  });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(host);
  return open;
}

it("passes a numeric HTTPS port to the backend after clearing the Milvus port", async () => {
  mountEditor({ ...config, db_type: "milvus", driver_profile: "milvus", driver_label: "Milvus", port: 19530, password: "secret" });
  await vi.waitFor(() => expect(document.querySelector(".connection-host-row input")).toBeTruthy());
  const [host, port] = document.querySelectorAll<HTMLInputElement>(".connection-host-row input");
  host.value = "https://demo.serverless.region.cloud.zilliz.com";
  host.dispatchEvent(new Event("input"));
  await nextTick();
  host.dispatchEvent(new Event("blur"));
  await nextTick();
  expect(port.value).toBe("443");
  port.value = "";
  port.dispatchEvent(new Event("input"));
  await nextTick();
  const test = Array.from(document.querySelectorAll("button")).find((button) => button.textContent?.trim() === "Test");
  test!.click();
  await vi.waitFor(() => expect(mocks.api.testConnectionWithInfo).toHaveBeenCalledWith(expect.objectContaining({ host: "demo.serverless.region.cloud.zilliz.com", port: 443, ssl: true, username: "root", password: "secret" })));
});

it("opens the parameter editor on the charset row when requested for an existing connection and returns to the dialog on cancel", async () => {
  const open = mountEditor(config, "parameters");

  await vi.waitFor(() => expect(document.querySelector("[role='region'][aria-label='Selected parameter'] h3")?.textContent).toBe("charset"));
  const parametersDialog = Array.from(document.querySelectorAll<HTMLElement>("[role='dialog']")).find((dialog) => dialog.textContent?.startsWith("Connection parameters"));
  const cancel = Array.from(parametersDialog!.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.trim() === "Cancel");
  cancel!.click();
  await vi.waitFor(() => expect(document.querySelector("[role='region'][aria-label='Selected parameter']")).toBeNull());
  expect(document.querySelector("[role='dialog']")?.textContent).toContain("Edit Connection");
  expect(open.value).toBe(true);
});
