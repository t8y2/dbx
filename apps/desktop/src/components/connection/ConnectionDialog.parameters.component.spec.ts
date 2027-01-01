// @vitest-environment happy-dom
import { createApp, h, ref, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import en from "@/i18n/locales/en";
import type { ConnectionConfig } from "@/types/database";
import ConnectionDialog from "./ConnectionDialog.vue";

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
      startEditing: vi.fn(),
      stopEditing: vi.fn(),
      updateConnection: vi.fn(async () => {}),
    },
    tunnel: { profiles: [], profileById: vi.fn(), init: vi.fn(async () => {}) },
    api: {
      connectionParameters: vi.fn(async () => ({ available: true, parameters: [] })),
      listenAgentInstallProgress: vi.fn(async () => () => {}),
      listPlugins: vi.fn(async () => []),
      listJdbcDrivers: vi.fn(async () => []),
      listJdbcMavenBundles: vi.fn(async () => []),
      listJdbcLocalBundles: vi.fn(async () => []),
      listSshConfigHosts: vi.fn(async () => []),
      listInstalledAgentsLocal: vi.fn(async () => [] as { db_type: string; installed: boolean }[]),
      listInstalledAgents: vi.fn(async () => [] as { db_type: string; installed: boolean }[]),
      connectDb: vi.fn(async () => {}),
      disconnectDb: vi.fn(async () => {}),
      listSchemas: vi.fn(async () => ["SALES", "WAREHOUSE", "REPORTING"]),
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

async function openRocketMqDialog(extra: Record<string, string | boolean>) {
  const editConfig: ConnectionConfig = {
    ...config,
    db_type: "mq",
    driver_profile: "rocketmq",
    driver_label: "Apache RocketMQ",
    external_config: { systemKind: "rocketmq", adminUrl: "", auth: { kind: "none" }, extra },
  };
  mocks.connection.getConfig.mockReturnValue(editConfig);
  app = createApp({ render: () => h(TooltipProvider, null, () => h(ConnectionDialog, { open: true, editConfig })) });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(document.createElement("div"));
  const field = () => document.querySelector<HTMLInputElement>(`input[placeholder="${en.connection.rocketmqNamesrvAddrPlaceholder}"]`)!;
  await vi.waitFor(() => expect(document.querySelector("[role=dialog]")).not.toBeNull());
  const test = Array.from(document.querySelectorAll("button")).find((item) => item.textContent?.trim() === en.connection.test)!;
  const save = Array.from(document.querySelectorAll("button")).find((item) => item.textContent?.trim() === en.connection.save)!;
  return { field, test, save };
}

it("only blocks an invalid proxy NameServer while Remoting management is enabled", async () => {
  const { field, test, save } = await openRocketMqDialog({ connectionMode: "proxy", proxyEndpoint: "proxy.example:8081", namesrvAddr: "bad:0", managementEnabled: false });
  const label = Array.from(document.querySelectorAll("label")).find((item) => item.textContent?.trim() === en.connection.rocketmqManagementEnabled)!;
  const management = label.parentElement!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  expect(field()).toBeNull();
  expect(test.disabled || save.disabled).toBe(false);
  management.click();
  await vi.waitFor(() => expect(field()?.getAttribute("aria-invalid")).toBe("true"));
  expect(test.disabled && save.disabled).toBe(true);
  management.click();
  await vi.waitFor(() => expect(field()).toBeNull());
  expect(test.disabled || save.disabled).toBe(false);
});

it("identifies the bad NameServer entry without repeating its content and re-enables testing after correction", async () => {
  const { field, test, save } = await openRocketMqDialog({ namesrvAddr: "first.example:9876" });
  await vi.waitFor(() => expect(field()?.value).toBe("first.example:9876"));
  const enter = (value: string) => {
    field().value = value;
    field().dispatchEvent(new Event("input", { bubbles: true }));
  };
  enter("first.example:9876；second.example:0");
  await vi.waitFor(() => expect(test.disabled).toBe(true));
  expect(save.disabled).toBe(true);
  const message = document.getElementById(field().getAttribute("aria-describedby")!)!;
  expect(message.textContent).toContain("Address 2");
  expect(message.textContent).not.toContain("second.example");
  enter("first.example:9876；[::1]:9876");
  await vi.waitFor(() => expect(test.disabled).toBe(false));
  expect(field().getAttribute("aria-invalid")).not.toBe("true");
  expect(save.disabled).toBe(false);
  expect(message.isConnected).toBe(false);
});

it("opens the parameter editor on the charset row when requested for an existing connection and returns to the dialog on cancel", async () => {
  mocks.connection.getConfig.mockReturnValue(config);
  const open = ref(true);
  const host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({
    render: () => h(TooltipProvider, null, () => h(ConnectionDialog, { open: open.value, "onUpdate:open": (value: boolean) => (open.value = value), editConfig: config, initialTab: "parameters" })),
  });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(host);

  await vi.waitFor(() => expect(document.querySelector("[role='region'][aria-label='Selected parameter'] h3")?.textContent).toBe("charset"));
  const parametersDialog = Array.from(document.querySelectorAll<HTMLElement>("[role='dialog']")).find((dialog) => dialog.textContent?.startsWith("Connection parameters"));
  const cancel = Array.from(parametersDialog!.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.trim() === "Cancel");
  cancel!.click();
  await vi.waitFor(() => expect(document.querySelector("[role='region'][aria-label='Selected parameter']")).toBeNull());
  expect(document.querySelector("[role='dialog']")?.textContent).toContain("Edit Connection");
  expect(open.value).toBe(true);
});

it.each([
  ["jdbc", "", true],
  ["jdbc", "jdbc:postgresql://db.example:5440/report?sslmode=require", false],
  ["jdbcx", "", false],
] as const)("limits URL generation to a blank generic JDBC address (%s, %s)", async (driver_profile, connection_string, visible) => {
  const editConfig: ConnectionConfig = { ...config, db_type: "jdbc", driver_profile, driver_label: driver_profile, connection_string, host: "", port: 0 };
  mocks.connection.getConfig.mockReturnValue(editConfig);
  app = createApp({ render: () => h(TooltipProvider, null, () => h(ConnectionDialog, { open: true, editConfig })) });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(document.createElement("div"));

  await vi.waitFor(() => {
    const address = document.querySelector<HTMLInputElement>(`input[placeholder="${en.connection.jdbcUrlPlaceholder}"]`);
    expect(address?.value).toBe(connection_string);
    expect(document.querySelector("[role='dialog']")?.textContent?.includes(en.connection.jdbcUrlBuilder)).toBe(visible);
  });
});

it.each([
  ["", "jdbc:sap://db.example.com:30013/?databaseName=FIELD%5FDB", false],
  ["DaTaBaSeNaMe=Tenant%5fDb&encrypt=true", "jdbc:sap://db.example.com:30013/?DaTaBaSeNaMe=Tenant%5fDb&encrypt=true", true],
] as const)("shows which SAP HANA tenant source is active for %s", async (url_params, expected, overridden) => {
  const editConfig: ConnectionConfig = { ...config, db_type: "saphana", driver_profile: "saphana", driver_label: "SAP HANA", host: "db.example.com", port: 30013, database: "FIELD_DB", url_params };
  mocks.connection.getConfig.mockReturnValue(editConfig);
  app = createApp({ render: () => h(TooltipProvider, null, () => h(ConnectionDialog, { open: true, editConfig })) });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(document.createElement("div"));

  const preview = () => document.querySelector<HTMLInputElement>(`input[aria-label="${en.connection.generatedConnectionUrl}"]`);
  await vi.waitFor(() => expect(preview()?.value).toBe(expected));
  const field = Array.from(document.querySelectorAll("input")).find((item) => item.value === "FIELD_DB")!;
  expect(document.body.textContent?.includes("SAP HANA · FIELD_DB")).toBe(!overridden);
  expect(field.disabled).toBe(overridden);
  expect(document.getElementById(field.getAttribute("aria-describedby")!)?.textContent).toContain("databaseName");
});

it("restores the manual Dameng schema draft when toggled off and saves only the matching schema when enabled", async () => {
  const editConfig: ConnectionConfig = { ...config, db_type: "dameng", driver_profile: "dm", driver_label: "DM", port: 5236, username: "warehouse" };
  mocks.connection.getConfig.mockReturnValue(editConfig);
  const installed = [{ db_type: "dameng", installed: true }];
  mocks.api.listInstalledAgentsLocal.mockResolvedValueOnce(installed);
  mocks.api.listInstalledAgents.mockResolvedValueOnce(installed);
  app = createApp({ render: () => h(TooltipProvider, null, () => h(ConnectionDialog, { open: true, editConfig })) });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(document.createElement("div"));
  const button = (label: string) => Array.from(document.querySelectorAll("button")).find((item) => item.textContent?.trim() === label);
  await vi.waitFor(() => expect(button(en.contextMenu.configureVisibleObjects)).toBeDefined());
  button(en.contextMenu.configureVisibleObjects)!.click();
  const toggle = () =>
    Array.from(document.querySelectorAll("label"))
      .find((item) => item.textContent?.includes("WAREHOUSE"))
      ?.querySelector("input");
  await vi.waitFor(() => expect(toggle()).toBeDefined());
  toggle()!.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Visible: 1"));
  toggle()!.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Visible: 3"));
  toggle()!.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Visible: 1"));
  const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"]');
  Array.from(dialogs[1]!.querySelectorAll("button"))
    .find((item) => item.textContent?.trim() === en.visibleSchemas.save)!
    .click();
  await vi.waitFor(() => expect(button("1/3 selected")).toBeDefined());
  button(en.connection.save)!.click();
  await vi.waitFor(() => expect(mocks.connection.updateConnection).toHaveBeenCalledWith(expect.objectContaining({ visible_schemas: { "": ["WAREHOUSE"] } })));
  expect(mocks.api.listSchemas).toHaveBeenCalledOnce();
});
