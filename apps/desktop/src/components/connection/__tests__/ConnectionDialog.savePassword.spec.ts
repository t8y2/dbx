// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { resolveConnectionWatermark } from "@/lib/connection/connectionWatermark";
import type { ConnectionConfig } from "@/types/database";

const { store, settings, backend, tunnel } = vi.hoisted(() => ({
  store: {
    connectionGroupOptions: [],
    newConnectionGroupId: null,
    selectedConnectionGroupId: null,
    addConnection: vi.fn(),
    updateConnection: vi.fn(),
    connect: vi.fn(),
    ensureConnected: vi.fn(),
    addEphemeralConnection: vi.fn(),
    removeConnection: vi.fn(),
    startEditing: vi.fn(),
    stopEditing: vi.fn(),
    clearConnectionError: vi.fn(),
    updateConnectionDatabaseInfo: vi.fn(),
    applyGlobalTimeouts: vi.fn((config) => config),
    getConfig: vi.fn(),
  },
  settings: {
    editorSettings: {
      sidebarShowConnectionNotes: false,
      globalConnectTimeoutSecs: 10,
      globalQueryTimeoutSecs: 0,
      globalWriteTimeoutSecs: 0,
      globalIdleDisconnectSecs: 0,
      globalKeepaliveIntervalSecs: 30,
      writeTimeoutInheritConnectionIds: [],
      idleDisconnectInheritConnectionIds: [],
      keepaliveIntervalInheritConnectionIds: [],
    },
    rememberedDatabaseForConnection: vi.fn(() => ""),
    persistEditorSettings: vi.fn(),
    updateEditorSettings: vi.fn(),
    updateEditorSettingsAndPersist: vi.fn(),
  },
  backend: {
    connectDb: vi.fn(),
    disconnectDb: vi.fn(),
    testConnectionWithInfo: vi.fn(),
    listDatabases: vi.fn(),
    listPlugins: vi.fn(),
    listJdbcDrivers: vi.fn(),
    listJdbcMavenBundles: vi.fn(),
    listJdbcLocalBundles: vi.fn(),
    listSshConfigHosts: vi.fn(),
    listInstalledAgents: vi.fn(),
    listInstalledAgentsLocal: vi.fn(),
    listenAgentInstallProgress: vi.fn(),
  },
  tunnel: { profiles: [], profileById: () => undefined, init: vi.fn<() => Promise<void>>() },
}));

vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => store, CONNECTION_ATTEMPT_CANCELLED_MESSAGE: "cancelled" }));
vi.mock("@/stores/settingsStore", async (original) => {
  const { reactive } = await import("vue");
  settings.editorSettings = reactive(settings.editorSettings);
  return { ...(await original<typeof import("@/stores/settingsStore")>()), useSettingsStore: () => settings };
});
vi.mock("@/stores/tunnelProfileStore", () => ({ useTunnelProfileStore: () => tunnel }));
vi.mock("@/lib/backend/api", async (original) => ({ ...(await original<typeof import("@/lib/backend/api")>()), ...backend }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

vi.mock("@/components/ui/dialog", async () => {
  const { defineComponent, h } = await import("vue");
  const passthrough = defineComponent({
    setup:
      (_props, { slots }) =>
      () =>
        h("div", slots.default?.()),
  });
  const Dialog = defineComponent({
    props: { open: Boolean },
    emits: ["update:open"],
    setup:
      (props, { slots, emit }) =>
      () =>
        props.open ? h("section", [h("button", { "data-testid": "dismiss-dialog", onClick: () => emit("update:open", false) }, "Dismiss"), slots.default?.()]) : null,
  });
  return { Dialog, DialogContent: passthrough, DialogHeader: passthrough, DialogTitle: passthrough, DialogFooter: passthrough };
});
vi.mock("@/components/ui/button", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    Button: defineComponent({
      inheritAttrs: false,
      setup:
        (_props, { attrs, slots }) =>
        () =>
          h("button", attrs, slots.default?.()),
    }),
  };
});
vi.mock("@/components/ui/input", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    Input: defineComponent({
      props: ["modelValue"],
      emits: ["update:modelValue"],
      setup:
        (props, { attrs, emit }) =>
        () =>
          h("input", { ...attrs, value: props.modelValue, onInput: (event: Event) => emit("update:modelValue", (event.target as HTMLInputElement).value) }),
    }),
  };
});
vi.mock("@/components/ui/PasswordInput.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    default: defineComponent({
      props: ["modelValue"],
      emits: ["update:modelValue"],
      setup:
        (props, { attrs, emit }) =>
        () =>
          h("input", { ...attrs, type: "password", value: props.modelValue, onInput: (event: Event) => emit("update:modelValue", (event.target as HTMLInputElement).value) }),
    }),
  };
});
vi.mock("@/components/ui/tooltip", async () => {
  const { defineComponent, h } = await import("vue");
  const pass = defineComponent({
    setup:
      (_props, { slots }) =>
      () =>
        h("span", slots.default?.()),
  });
  return { HelpTooltip: pass, Tooltip: pass, TooltipContent: pass, TooltipTrigger: pass };
});

import ConnectionDialog from "@/components/connection/ConnectionDialog.vue";

const mountedApps: App[] = [];

function salesforceConnection(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: "sfdc-sandbox",
    name: "Salesforce sandbox",
    db_type: "salesforce",
    driver_profile: "salesforce",
    driver_label: "Salesforce",
    host: "https://acme--qas1.sandbox.my.salesforce.com",
    port: 443,
    password: "saved-access-token",
    ssl: true,
    save_password: true,
    ...overrides,
  } as ConnectionConfig;
}

async function settle() {
  for (let i = 0; i < 8; i++) await nextTick();
}

async function mountDialog(config: ConnectionConfig, initialTab?: "advanced") {
  const props = reactive({ open: true, editConfig: config });
  store.getConfig.mockReturnValue(config);
  const container = document.createElement("div");
  document.body.append(container);
  const app = createApp(
    defineComponent({
      setup: () => () =>
        h(ConnectionDialog, {
          ...props,
          initialTab,
          "onUpdate:open": (value: boolean) => {
            props.open = value;
          },
        }),
    }),
  );
  app.use(i18n);
  mountedApps.push(app);
  app.mount(container);
  await settle();
  return props;
}

beforeEach(() => {
  vi.clearAllMocks();
  i18n.global.locale.value = "en";
  settings.editorSettings.globalQueryTimeoutSecs = 0;
  tunnel.init.mockResolvedValue(undefined);
  for (const fn of Object.values(backend)) fn.mockResolvedValue([]);
  backend.listenAgentInstallProgress.mockResolvedValue(() => {});
  store.updateConnection.mockResolvedValue(undefined);
  store.addConnection.mockResolvedValue(undefined);
});

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.innerHTML = "";
});

function redisConnection(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: "redis-1",
    name: "Redis",
    db_type: "redis",
    host: "127.0.0.1",
    port: 6379,
    password: "secret",
    save_password: true,
    ...overrides,
  } as ConnectionConfig;
}

function savePasswordCheckbox(): HTMLInputElement | null {
  return document.querySelector<HTMLInputElement>('input[aria-label="Save password"]');
}

describe("ConnectionDialog save-password checkbox", () => {
  it("renders on the Redis form and toggles form.save_password", async () => {
    await mountDialog(redisConnection());

    const checkbox = savePasswordCheckbox();
    expect(checkbox, "Redis form should render the save-password checkbox").toBeTruthy();
    expect(checkbox!.checked).toBe(true);

    checkbox!.click();
    await settle();

    expect(savePasswordCheckbox()!.checked).toBe(false);
  });

  it("renders on the MongoDB form mode", async () => {
    await mountDialog({
      id: "mongo-1",
      name: "MongoDB",
      db_type: "mongodb",
      host: "127.0.0.1",
      port: 27017,
      username: "dbx",
      password: "secret",
      save_password: true,
    } as ConnectionConfig);

    expect(savePasswordCheckbox(), "MongoDB form should render the save-password checkbox").toBeTruthy();
  });

  it("renders on the etcd form", async () => {
    await mountDialog({
      id: "etcd-1",
      name: "etcd",
      db_type: "etcd",
      host: "127.0.0.1",
      port: 2379,
      username: "root",
      password: "secret",
      save_password: true,
    } as ConnectionConfig);

    expect(savePasswordCheckbox(), "etcd form should render the save-password checkbox").toBeTruthy();
  });

  it("renders on the Salesforce access-token form", async () => {
    await mountDialog(salesforceConnection());

    expect(savePasswordCheckbox(), "Salesforce token form should render the save-password checkbox").toBeTruthy();
  });

  it("does not render when the connection has no password field", async () => {
    await mountDialog({
      id: "spanner-1",
      name: "Spanner",
      db_type: "spanner",
      host: "project/instance",
      database: "db",
      save_password: true,
    } as ConnectionConfig);

    expect(savePasswordCheckbox()).toBeNull();
  });
});

function elasticsearchConnection(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return { id: "es-1", name: "Elasticsearch", db_type: "elasticsearch", host: "search.example.com", port: 9243, username: "elastic", password: "basic-password", ssl: true, save_password: true, ...overrides } as ConnectionConfig;
}

function buttonNamed(name: string): HTMLButtonElement {
  const button = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.trim() === name);
  expect(button, `Expected button ${name}`).toBeTruthy();
  return button!;
}

it.each([false, true])("keeps the original Oracle edit intent when the saved row updates (explicit mode change=%s)", async (modeChanged) => {
  backend.listInstalledAgents.mockResolvedValue([{ db_type: "oracle", installed: true }]);
  backend.listInstalledAgentsLocal.mockResolvedValue([{ db_type: "oracle", installed: true }]);
  const saved: ConnectionConfig = {
    id: "oracle-edit",
    name: "Oracle service",
    db_type: "oracle",
    driver_profile: "oracle",
    host: "oracle.example.test",
    port: 1521,
    username: "fixture-user",
    password: "fixture-password",
    database: "ORCL",
    oracle_connection_type: "service_name",
    save_password: true,
  };
  const props = await mountDialog(saved);
  const name = Array.from(document.querySelectorAll<HTMLInputElement>("input")).find((input) => input.value === saved.name)!;
  expect(name).toBeDefined();
  name.value = "Renamed Oracle service";
  name.dispatchEvent(new Event("input", { bubbles: true }));
  props.editConfig = { ...saved, oracle_connection_type: "descriptor_sid" };
  store.getConfig.mockReturnValue(props.editConfig);
  await settle();
  if (modeChanged) {
    buttonNamed("SID").click();
    await settle();
  }
  buttonNamed("Save").click();
  await settle();
  expect(store.updateConnection).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: saved.id, name: "Renamed Oracle service", oracle_connection_type: modeChanged ? "sid" : "service_name" }), { oracleModeChanged: modeChanged });
});

it("tests and saves an open connection with the latest inherited query timeout", async () => {
  await mountDialog(redisConnection({ query_timeout_inherit: true, query_timeout_secs: 0 }), "advanced");
  const selector = document.querySelector<HTMLSelectElement>("#connection-query-timeout")!;
  expect(selector.selectedOptions[0]?.textContent?.trim()).toBe("Use global setting (Unlimited)");
  settings.editorSettings.globalQueryTimeoutSecs = 60;
  await settle();
  expect(selector.selectedOptions[0]?.textContent?.trim()).toBe("Use global setting (60)");

  buttonNamed("Test").click();
  await settle();
  buttonNamed("Save").click();
  await settle();

  expect.soft(backend.testConnectionWithInfo.mock.calls[0]?.[0]).toMatchObject({ query_timeout_inherit: true, query_timeout_secs: 60 });
  expect.soft(store.updateConnection.mock.calls[0]?.[0]).toMatchObject({ query_timeout_inherit: true, query_timeout_secs: 60 });
  expect.soft(settings.updateEditorSettings).not.toHaveBeenCalled();
  expect.soft(settings.persistEditorSettings).not.toHaveBeenCalled();
  expect.soft(store.applyGlobalTimeouts).not.toHaveBeenCalled();
});

it("refreshes the inherited timeout after tunnel initialization finishes", async () => {
  await mountDialog(redisConnection({ query_timeout_inherit: true, query_timeout_secs: 0 }), "advanced");
  const pending = Promise.withResolvers<void>();
  tunnel.init.mockClear().mockReturnValueOnce(pending.promise);
  buttonNamed("Test").click();
  await vi.waitFor(() => expect(tunnel.init).toHaveBeenCalledOnce());
  expect(backend.testConnectionWithInfo).not.toHaveBeenCalled();
  settings.editorSettings.globalQueryTimeoutSecs = 60;
  pending.resolve();
  await settle();
  expect(backend.testConnectionWithInfo.mock.calls[0]?.[0]).toMatchObject({ query_timeout_inherit: true, query_timeout_secs: 60 });
});

const verifiedRedis = { productName: "Redis", productVersion: "7.4.1" };

it("retains the verified server version when saving after an inherited timeout change", async () => {
  const config = redisConnection({ query_timeout_inherit: true, query_timeout_secs: 0, database_info: verifiedRedis });
  await mountDialog(config, "advanced");
  settings.editorSettings.globalQueryTimeoutSecs = 60;
  store.getConfig.mockReturnValue({ ...config, query_timeout_secs: 60 });
  await settle();
  buttonNamed("Save").click();
  await settle();
  expect(store.updateConnection.mock.calls[0]?.[0]).toMatchObject({ query_timeout_secs: 60, database_info: verifiedRedis });
});

it("does not save an open draft over a replaced connection target", async () => {
  const config = redisConnection({ query_timeout_inherit: true, query_timeout_secs: 0 });
  await mountDialog(config);
  store.getConfig.mockReturnValue({ ...config, host: "127.0.0.2" });
  buttonNamed("Save").click();
  await settle();

  expect(store.updateConnection).not.toHaveBeenCalled();
});

it("writes back a successful server test after an inherited timeout change", async () => {
  const config = redisConnection({ query_timeout_inherit: true, query_timeout_secs: 0, database_info: verifiedRedis });
  await mountDialog(config, "advanced");
  settings.editorSettings.globalQueryTimeoutSecs = 60;
  store.getConfig.mockReturnValue({ ...config, query_timeout_secs: 60 });
  const databaseInfo = { ...verifiedRedis, productVersion: "7.4.2" };
  backend.testConnectionWithInfo.mockResolvedValueOnce({ message: "Connected", databaseInfo });
  buttonNamed("Test").click();
  await vi.waitFor(() => expect(store.updateConnectionDatabaseInfo.mock.calls[0]?.slice(0, 2)).toEqual([config.id, databaseInfo]));
});

it("does not write test metadata to a different saved host", async () => {
  const config = redisConnection({ query_timeout_inherit: true, query_timeout_secs: 0, database_info: verifiedRedis });
  await mountDialog(config, "advanced");
  const pending = Promise.withResolvers<{ message: string; databaseInfo: typeof verifiedRedis }>();
  backend.testConnectionWithInfo.mockReturnValueOnce(pending.promise);
  buttonNamed("Test").click();
  await vi.waitFor(() => expect(backend.testConnectionWithInfo).toHaveBeenCalledOnce());
  store.getConfig.mockReturnValue({ ...config, host: "127.0.0.2" });
  pending.resolve({ message: "Connected", databaseInfo: { ...verifiedRedis, productVersion: "7.4.2" } });
  await vi.waitFor(() => expect(document.querySelector('[role="status"][title="Connection successful"]')).not.toBeNull());
  expect(store.updateConnectionDatabaseInfo).not.toHaveBeenCalled();
});

it.each([0, 47])("keeps an explicit %is query timeout across scope changes and Save", async (seconds) => {
  await mountDialog(redisConnection({ query_timeout_inherit: false, query_timeout_secs: seconds }), "advanced");
  const selector = document.querySelector<HTMLSelectElement>("#connection-query-timeout")!;
  const explicitOption = seconds === 0 ? "0" : "custom";
  expect(selector.value).toBe(explicitOption);
  selector.value = "global";
  selector.dispatchEvent(new Event("change", { bubbles: true }));
  settings.editorSettings.globalQueryTimeoutSecs = 60;
  await settle();
  expect(selector.selectedOptions[0]?.textContent?.trim()).toBe("Use global setting (60)");
  selector.value = explicitOption;
  selector.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  if (seconds === 47) {
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Query Timeout (seconds)"]')?.value).toBe("47");
  }
  buttonNamed("Save").click();
  await settle();
  expect(store.updateConnection.mock.calls[0]?.[0]).toMatchObject({ query_timeout_inherit: false, query_timeout_secs: seconds });
});

it("saves watermark edits from the advanced tab independently from production protection", async () => {
  await mountDialog(redisConnection({ is_production: true, watermark: { mode: "custom" } }), "advanced");
  const input = document.querySelector<HTMLInputElement>('input[maxlength="48"]')!;
  input.value = "SIT";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
  expect(document.querySelector("figure .connection-watermark__label")?.textContent?.trim()).toBe("SIT");
  buttonNamed("Save").click();
  await settle();
  expect(store.updateConnection).toHaveBeenCalledWith(expect.objectContaining({ is_production: true, watermark: { mode: "custom", text: "SIT" } }));
});

it("uses the saved connection name when custom watermark text is blank", async () => {
  await mountDialog({ id: "mysql-1", name: "", db_type: "mysql", driver_profile: "mysql", host: "localhost", port: 3306, username: "root", password: "", watermark: { mode: "custom" } }, "advanced");
  expect(document.querySelector("figure .connection-watermark__label")).toBeNull();
  buttonNamed("Save").click();
  await settle();
  const saved = store.updateConnection.mock.calls[0]?.[0];
  expect(saved).toMatchObject({ name: expect.stringMatching(/^MySQL_/), watermark: { mode: "custom" } });
  expect(resolveConnectionWatermark(saved, false)?.text).toBe(saved.name);
});

describe("Elasticsearch API key authentication", () => {
  it("clears the previous credential on switch, hides username and submits the key in the secret slot", async () => {
    await mountDialog(elasticsearchConnection());
    expect(buttonNamed("Basic").getAttribute("aria-pressed")).toBe("true");
    buttonNamed("API Key").click();
    await settle();
    const input = document.querySelector<HTMLInputElement>('input[placeholder="Base64(id:api_key)"]')!;
    expect(input.type).toBe("password");
    expect(input.value).toBe("");
    expect(Array.from(document.querySelectorAll("label")).some((label) => label.textContent?.trim() === "User")).toBe(false);
    input.value = "  c3ludGhldGljOmtleQ==  ";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    buttonNamed("Test").click();
    await settle();
    expect(backend.testConnectionWithInfo).toHaveBeenCalledWith(expect.objectContaining({ username: "", password: "c3ludGhldGljOmtleQ==", external_config: { authType: "apiKey" } }));
    buttonNamed("Save").click();
    await settle();
    expect(store.updateConnection).toHaveBeenCalledWith(expect.objectContaining({ username: "", password: "c3ludGhldGljOmtleQ==", external_config: { authType: "apiKey" }, save_password: true }));
  });

  it("restores the API key mode when editing and clears the key when switching back to Basic", async () => {
    await mountDialog(elasticsearchConnection({ username: "", password: "encoded-key", external_config: { authType: "apiKey" }, save_password: false }));
    expect(buttonNamed("API Key").getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector<HTMLInputElement>('input[placeholder="Base64(id:api_key)"]')!.value).toBe("encoded-key");
    expect(savePasswordCheckbox()!.checked).toBe(false);
    buttonNamed("Basic").click();
    await settle();
    expect(document.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe("");
    expect(document.querySelector('input[placeholder="Base64(id:api_key)"]')).toBeNull();
  });
});
