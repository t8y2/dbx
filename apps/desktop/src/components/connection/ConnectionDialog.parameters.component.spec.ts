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
      addConnection: vi.fn(),
      connect: vi.fn(async () => {}),
      updateConnection: vi.fn(),
      connections: [],
      connectedIds: new Set<string>(),
      clearConnectionError: vi.fn(),
      startEditing: vi.fn(),
      stopEditing: vi.fn(),
    },
    tunnel: { profiles: [], profileById: vi.fn(), init: vi.fn(async () => {}) },
    api: {
      disconnectDb: vi.fn(async () => {}),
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

function mountEditor(editConfig?: ConnectionConfig, initialTab?: ConfigTab) {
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

function button(label: string) {
  return Array.from(document.querySelectorAll("button")).find((element) => element.textContent?.trim() === label)!;
}

async function input(field: HTMLInputElement, value: string) {
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
}

async function blurHost(host: HTMLInputElement, value?: string) {
  if (value !== undefined) await input(host, value);
  host.dispatchEvent(new Event("blur"));
  await nextTick();
}

const serverless = "demo.serverless.region.cloud.zilliz.com";
const milvus: ConnectionConfig = { ...config, db_type: "milvus", driver_profile: "milvus", driver_label: "Milvus", port: 19530, password: "secret" };

async function newMilvus() {
  mountEditor();
  await nextTick();
  await input(document.querySelector<HTMLInputElement>("[data-connection-db-search]")!, "Milvus");
  document.querySelector(".connection-db-picker-option")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  await nextTick();
}

it("uses the Serverless HTTPS port when TLS was enabled before entering a bare host", async () => {
  await newMilvus();
  expect(document.body.textContent).toContain(en.connection.milvusApiKeyHint);
  button("TLS/SSL").dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  await vi.waitFor(() => expect(document.body.textContent).toContain(en.connection.sslEnable));
  const tls = Array.from(document.querySelectorAll("label"))
    .find((label) => label.textContent?.trim() === en.connection.sslEnable)!
    .querySelector("input")!;
  tls.click();
  expect(tls.checked).toBe(true);
  button("Connection").dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  await vi.waitFor(() => expect(document.querySelector(".connection-host-row input")).toBeTruthy());
  const [host, port] = document.querySelectorAll<HTMLInputElement>(".connection-host-row input");
  expect(port.value).toBe("19530");
  await blurHost(host, serverless);
  expect(port.value).toBe("443");
  button("Save & Connect").click();
  const expected = expect.objectContaining({ host: serverless, port: 443, ssl: true });
  await vi.waitFor(() => expect(mocks.connection.addConnection).toHaveBeenCalledWith(expected, null));
  expect(mocks.connection.connect).toHaveBeenCalledWith(expected);
});

it("keeps a manually entered default port until cleared or overridden by a URL port", async () => {
  await newMilvus();
  const [host, port] = document.querySelectorAll<HTMLInputElement>(".connection-host-row input");
  await input(port, "19530");
  await blurHost(host, serverless);
  expect(port.value).toBe("19530");
  await blurHost(host, `https://${serverless}`);
  expect(port.value).toBe("19530");
  await input(port, "");
  await blurHost(host);
  expect(port.value).toBe("443");
  await input(port, "8443");
  await blurHost(host, `https://${serverless}:443`);
  expect(port.value).toBe("443");
  await blurHost(host, `https://${serverless}:19530`);
  expect(port.value).toBe("19530");
  button("Test").click();
  await vi.waitFor(() => expect(mocks.api.testConnectionWithInfo).toHaveBeenCalledWith(expect.objectContaining({ host: serverless, port: 19530, ssl: true })));
});

it.each(["milvus", "qdrant", "weaviate", "chromadb"] as const)("keeps the custom CA for %s when testing and saving HTTPS", async (dbType) => {
  mountEditor({ ...config, db_type: dbType, driver_profile: dbType, ssl: true, ca_cert_path: "/old.pem" }, "tls");
  const ca = await vi.waitFor(() => {
    const field = document.querySelector<HTMLInputElement>(`input[placeholder="${en.connection.caCertPathPlaceholder}"]`);
    expect(field?.value).toBe("/old.pem");
    return field!;
  });
  await input(ca, " /private-ca.pem ");
  const expected = expect.objectContaining({ db_type: dbType, ssl: true, ca_cert_path: "/private-ca.pem" });
  button("Test").click();
  await vi.waitFor(() => expect(mocks.api.testConnectionWithInfo).toHaveBeenCalledWith(expected));
  button("Save").click();
  await vi.waitFor(() => expect(mocks.connection.updateConnection).toHaveBeenCalledWith(expected));
});

it("preserves an existing Milvus port when editing a saved connection", async () => {
  mountEditor({ ...milvus, host: serverless, ssl: true });
  await nextTick();
  button("Save").click();
  await vi.waitFor(() => expect(mocks.connection.updateConnection).toHaveBeenCalledWith(expect.objectContaining({ host: serverless, port: 19530, ssl: true })));
});

it.each([
  [8443, "8443"],
  [443, "19530"],
] as const)("only carries a custom saved port (%i) over to a different Milvus host", async (savedPort, expected) => {
  mountEditor({ ...milvus, host: serverless, port: savedPort, ssl: true });
  await nextTick();
  const [host, port] = document.querySelectorAll<HTMLInputElement>(".connection-host-row input");
  await blurHost(host, "milvus.example.com");
  expect(port.value).toBe(expected);
});

it("resets the explicit port flag when importing another Milvus URL without a port", async () => {
  await newMilvus();
  const parse = document.querySelector<HTMLButtonElement>(`[aria-label="${en.connection.parseConnectionUrl}"]`)!;
  const source = parse.closest("div")!.querySelector("input")!;
  const [host, port] = document.querySelectorAll<HTMLInputElement>(".connection-host-row input");
  await input(source, `https://${serverless}:19530`);
  parse.click();
  await nextTick();
  await blurHost(host);
  expect(port.value).toBe("19530");
  await input(source, "https://milvus.example.com");
  parse.click();
  await nextTick();
  expect(host.value).toBe("milvus.example.com");
  await blurHost(host, serverless);
  expect(port.value).toBe("443");
});

it("passes a numeric HTTPS port to the backend after clearing the Milvus port", async () => {
  mountEditor(milvus);
  await vi.waitFor(() => expect(document.querySelector(".connection-host-row input")).toBeTruthy());
  const [host, port] = document.querySelectorAll<HTMLInputElement>(".connection-host-row input");
  await blurHost(host, `https://${serverless}`);
  expect(port.value).toBe("443");
  await input(port, "");
  button("Test").click();
  await vi.waitFor(() => expect(mocks.api.testConnectionWithInfo).toHaveBeenCalledWith(expect.objectContaining({ host: serverless, port: 443, ssl: true, username: "root", password: "secret" })));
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
