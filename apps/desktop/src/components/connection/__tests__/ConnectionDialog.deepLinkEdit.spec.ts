// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ConnectionConfig } from "@/types/database";
import { CONNECTION_PROFILES } from "@/types/generated/connectionProfiles";
import { parseConnectionDeepLink, parseConnectionDeepLinkUpdate, type ConnectionDeepLinkDraft, type ConnectionDeepLinkPluginProvider } from "@/lib/connection/connectionDeepLink";
import type { ConnectionEditPrefill } from "@/lib/connection/connectionEditPrefill";
import { CONNECTION_PICKER_VIEW_STORAGE_KEY } from "@/lib/connection/connectionPickerViewPreference";

const visibleTab = vi.hoisted(() => ({ value: "connection" }));

const toastEvents = vi.hoisted(() => ({ showConnectingToast: vi.fn(), dismissConnectingToast: vi.fn() }));

const { store, settings, backend, actualStoreHolder } = vi.hoisted(() => ({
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
  actualStoreHolder: { value: null as unknown },
  settings: {
    editorSettings: {
      sidebarShowConnectionNotes: false,
      globalConnectTimeoutSecs: 10,
      globalQueryTimeoutSecs: 0,
      globalWriteTimeoutSecs: 0,
      globalIdleDisconnectSecs: 0,
      globalKeepaliveIntervalSecs: 30,
      connectTimeoutInheritConnectionIds: [],
      queryTimeoutInheritConnectionIds: [],
      writeTimeoutInheritConnectionIds: [],
      idleDisconnectInheritConnectionIds: [],
      keepaliveIntervalInheritConnectionIds: [],
      deepLinkConnectionConfirmMode: "always" as "always" | "create" | "update" | "all",
      autoConnectAfterCreateMode: "all" as "off" | "deepLink" | "all",
    },
    rememberedDatabaseForConnection: vi.fn(() => ""),
    initEditorSettings: vi.fn().mockResolvedValue(undefined),
    persistEditorSettings: vi.fn(),
    updateEditorSettings: vi.fn(),
    updateEditorSettingsAndPersist: vi.fn(),
  },
  backend: {
    connectDb: vi.fn(),
    disconnectDb: vi.fn(),
    redisListDatabases: vi.fn(),
    listSchemas: vi.fn(),
    testConnectionWithInfo: vi.fn(),
    connectionParameters: vi.fn(),
    listDatabases: vi.fn(),
    listPlugins: vi.fn(),
    listJdbcDrivers: vi.fn(),
    listJdbcMavenBundles: vi.fn(),
    listJdbcLocalBundles: vi.fn(),
    listSshConfigHosts: vi.fn(),
    listInstalledAgents: vi.fn(),
    listInstalledAgentsLocal: vi.fn(),
    listenAgentInstallProgress: vi.fn(),
    loadConnections: vi.fn().mockResolvedValue([]),
    saveConnections: vi.fn().mockResolvedValue(undefined),
    loadEditorSettings: vi.fn().mockResolvedValue(null),
    loadPinnedTreeNodeIds: vi.fn().mockResolvedValue([]),
    loadTableVGroups: vi.fn().mockResolvedValue({}),
    saveTableVGroups: vi.fn().mockResolvedValue(undefined),
    loadSidebarLayout: vi.fn().mockResolvedValue({ groups: [], order: [] }),
    saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    loadTunnelProfiles: vi.fn().mockResolvedValue([]),
    saveEditorSettings: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => actualStoreHolder.value ?? store, CONNECTION_ATTEMPT_CANCELLED_MESSAGE: "cancelled" }));
vi.mock("@/stores/settingsStore", async (original) => ({ ...(await original<typeof import("@/stores/settingsStore")>()), useSettingsStore: () => settings }));
vi.mock("@/stores/tunnelProfileStore", () => ({ useTunnelProfileStore: () => ({ profiles: [], profileById: () => undefined, init: vi.fn() }) }));
vi.mock("@/lib/backend/api", async (original) => ({ ...(await original<typeof import("@/lib/backend/api")>()), ...backend }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }), ...toastEvents }));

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
  return { Dialog, DialogContent: passthrough, DialogHeader: passthrough, DialogTitle: passthrough, DialogDescription: passthrough, DialogFooter: passthrough };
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
      setup:
        (props, { attrs }) =>
        () =>
          h("input", { ...attrs, type: "password", value: props.modelValue }),
    }),
  };
});
vi.mock("@/components/ui/tabs", async () => {
  const { defineComponent, h } = await import("vue");
  const pass = defineComponent({
    setup:
      (_props, { slots }) =>
      () =>
        h("div", slots.default?.()),
  });
  const TabsContent = defineComponent({
    props: ["value"],
    setup:
      (props, { slots }) =>
      () =>
        props.value === visibleTab.value ? h("div", slots.default?.()) : null,
  });
  return { Tabs: pass, TabsContent, TabsList: pass, TabsTrigger: pass };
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

function savedConnection(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: "saved-production",
    name: "Saved production",
    db_type: "mysql",
    driver_profile: "mysql",
    driver_label: "MySQL",
    host: "old.example.test",
    port: 3307,
    username: "old-user",
    password: "old-password",
    database: "orders",
    ssl: true,
    read_only: true,
    is_production: true,
    production_databases: ["orders"],
    production_badge_scope: "table",
    save_password: true,
    visible_databases: ["orders"],
    url_params: "connectTimeout=25",
    ...overrides,
  };
}

async function settle() {
  for (let i = 0; i < 8; i++) await nextTick();
}

async function mountDialog(config: ConnectionConfig, prefill: string | ConnectionEditPrefill = "", initiallyOpen = true) {
  const updatePrefill = typeof prefill === "string" ? parseConnectionDeepLinkUpdate(prefill) : prefill;
  const props = reactive({ open: initiallyOpen, editConfig: config, updatePrefill });
  store.getConfig.mockReturnValue(config);
  const container = document.createElement("div");
  document.body.append(container);
  const app = createApp(
    defineComponent({
      setup: () => () =>
        h(ConnectionDialog, {
          ...props,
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

async function mountNewDialog(url?: string, draft?: ConnectionDeepLinkDraft | null) {
  const props = reactive({ open: true, prefillConfig: draft ?? (url ? parseConnectionDeepLink(url) : null) });
  const container = document.createElement("div");
  document.body.append(container);
  const app = createApp(
    defineComponent({
      setup: () => () =>
        h(ConnectionDialog, {
          ...props,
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
  actualStoreHolder.value = null;
  visibleTab.value = "connection";
  i18n.global.locale.value = "en";
  settings.editorSettings.deepLinkConnectionConfirmMode = "always";
  settings.editorSettings.autoConnectAfterCreateMode = "all";
  for (const fn of Object.values(backend)) fn.mockResolvedValue([]);
  backend.listenAgentInstallProgress.mockResolvedValue(() => {});
  store.updateConnection.mockResolvedValue(undefined);
  store.addConnection.mockResolvedValue(undefined);
  store.connect.mockResolvedValue(undefined);
});

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.innerHTML = "";
  localStorage.removeItem(CONNECTION_PICKER_VIEW_STORAGE_KEY);
  (actualStoreHolder.value as { $dispose?: () => void } | null)?.$dispose?.();
  actualStoreHolder.value = null;
});

describe.each([
  { mode: "without edits", rename: false },
  { mode: "after renaming", rename: true },
])("ConnectionDialog saved connection settings $mode", ({ rename }) => {
  it.each([
    {
      setting: "Redis database aliases",
      config: savedConnection({ db_type: "redis", driver_profile: "redis", driver_label: "Redis", port: 6379, database: "0", redis_database_aliases: { "3": "orders", "7": "cache" } }),
      expected: { redis_database_aliases: { "3": "orders", "7": "cache" } },
    },
    {
      setting: "the default schema",
      config: savedConnection({ db_type: "postgres", driver_profile: "postgres", driver_label: "PostgreSQL", port: 5432, default_schema: "archive" }),
      expected: { default_schema: "archive" },
    },
  ])("preserves $setting when saving", async ({ config, expected }) => {
    const originalName = config.name;
    await mountDialog(config);
    if (rename) {
      const nameInput = [...document.querySelectorAll("input")].find((input) => input.value === originalName);
      expect(nameInput).toBeTruthy();
      nameInput!.value = "Renamed connection";
      nameInput!.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();
    }

    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save");
    expect(save).toBeTruthy();
    save!.click();
    await vi.waitFor(() => expect(store.updateConnection).toHaveBeenCalledOnce());

    expect(store.updateConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        ...expected,
        id: config.id,
        name: rename ? "Renamed connection" : originalName,
        password: config.password,
      }),
    );
    expect(config).toEqual(expect.objectContaining({ ...expected, name: originalName }));
    expect(store.addConnection).not.toHaveBeenCalled();
  });
});

describe("ConnectionDialog generated URL", () => {
  it("updates the preview for openGauss while testing, saving and reopening multiple hosts", async () => {
    await mountNewDialog(undefined, {
      name: "openGauss cluster",
      dbType: "opengauss",
      driverProfile: "opengauss",
      driverLabel: "openGauss",
      host: "primary.example.test",
      port: 15400,
    });

    const button = (label: string) => [...document.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === label)!;
    const hostInputs = () => [...document.querySelectorAll<HTMLInputElement>('input[placeholder="127.0.0.1"]')];
    const preview = () => document.querySelector<HTMLInputElement>("[data-connection-url-preview]")?.value;
    expect(hostInputs().map((input) => input.value)).toEqual(["primary.example.test"]);
    expect(document.querySelector('[aria-label="Parse connection URL"]')).toBeTruthy();
    expect(preview()).toBe("jdbc:opengauss://primary.example.test:15400");

    button("Add Host").click();
    await settle();
    const secondHost = hostInputs()[1];
    const secondPort = secondHost.parentElement!.querySelector<HTMLInputElement>('input[type="number"]')!;
    secondHost.value = "standby.example.test";
    secondHost.dispatchEvent(new Event("input"));
    secondPort.value = "15401";
    secondPort.dispatchEvent(new Event("input"));
    await settle();

    expect(preview()).toBe("jdbc:opengauss://primary.example.test:15400,standby.example.test:15401");

    backend.testConnectionWithInfo.mockResolvedValue({ message: "Connected" });
    const endpoints = { db_type: "opengauss", host: "primary.example.test:15400,standby.example.test:15401", port: 15400 };
    button("Test").click();
    await vi.waitFor(() => expect(backend.testConnectionWithInfo).toHaveBeenCalledWith(expect.objectContaining(endpoints)));
    await settle();
    button("Save & Connect").click();
    await vi.waitFor(() => expect(store.addConnection).toHaveBeenCalledWith(expect.objectContaining(endpoints), null));

    const saved = store.addConnection.mock.calls[0][0] as ConnectionConfig;
    await mountDialog(saved);
    expect(hostInputs().map((input) => [input.value, input.parentElement!.querySelector<HTMLInputElement>('input[type="number"]')!.value])).toEqual([
      ["primary.example.test", "15400"],
      ["standby.example.test", "15401"],
    ]);
    expect(preview()).toBe("jdbc:opengauss://primary.example.test:15400,standby.example.test:15401");

    const parseButton = document.querySelector<HTMLButtonElement>('[aria-label="Parse connection URL"]')!;
    const urlInput = parseButton.closest("div")!.querySelector<HTMLInputElement>("input")!;
    urlInput.value = "jdbc:opengauss://replacement.example.test:15402/orders";
    urlInput.dispatchEvent(new Event("input"));
    await settle();
    parseButton.click();
    await settle();
    expect(hostInputs().map((input) => input.value)).toEqual(["replacement.example.test"]);
    expect(preview()).toContain("jdbc:opengauss://replacement.example.test:15402/orders");

    urlInput.value = "jdbc:opengauss://replacement.example.test:15402,[2001:db8::8]:15403/orders";
    urlInput.dispatchEvent(new Event("input"));
    await settle();
    parseButton.click();
    await settle();
    expect(hostInputs().map((input) => input.value)).toEqual(["replacement.example.test", "2001:db8::8"]);
    expect(preview()).toBe(urlInput.value);
  });

  it("still shows the preview for PostgreSQL", async () => {
    await mountNewDialog("dbx://connection/new?type=postgresql&host=pg.example.test&port=5432");
    expect(document.querySelector<HTMLInputElement>("[data-connection-url-preview]")?.value).toContain("pg.example.test:5432");
  });
});

describe("ConnectionDialog PolarDB preset", () => {
  it("explains both choices as soon as a search for Polar shows them", async () => {
    await mountNewDialog();
    const search = document.querySelector<HTMLInputElement>("[data-connection-db-search]")!;
    search.value = "Polar";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();

    const labels = [...document.querySelectorAll(".connection-db-picker-option")].map((option) => option.textContent?.trim());
    expect(labels).toEqual(expect.arrayContaining([expect.stringContaining("PolarDB (MySQL)"), expect.stringContaining("PostgreSQL")]));
    expect(document.body.textContent).toContain(i18n.global.t("connection.polarDbPostgresPickerHint"));
  });

  it.each(["iconView", "listView"])("distinguishes the two PolarDB editions in %s", async (view) => {
    await mountNewDialog();
    document.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t(`connection.${view}`)}"]`)!.click();
    const search = document.querySelector<HTMLInputElement>("[data-connection-db-search]")!;
    search.value = "PolarDB";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();

    const options = [...document.querySelectorAll<HTMLButtonElement>(".connection-db-picker-option")];
    const mysql = options.find((option) => option.textContent?.includes("PolarDB (MySQL)"));
    const postgres = options.find((option) => option.textContent?.includes("PostgreSQL"));
    expect(mysql).toBeTruthy();
    expect(postgres).toBeTruthy();
    const hint = i18n.global.t("connection.polarDbPostgresPickerHint");
    expect(document.body.textContent).toContain(hint);
    mysql!.click();
    await settle();
    expect(document.body.textContent).toContain(`${i18n.global.t("connection.selectedDatabase")}: PolarDB (MySQL)`);

    search.value = "";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(document.body.textContent).toContain(hint);
    search.value = "PolarDB unmatched edition";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(document.body.textContent).not.toContain(hint);
    search.value = "Polar DB";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    const spacedOptions = [...document.querySelectorAll<HTMLButtonElement>(".connection-db-picker-option")];
    expect(spacedOptions.map((option) => option.textContent?.trim()).join(" ")).toContain("PostgreSQL");
    expect(document.body.textContent).toContain(hint);
    const mysqlOption = spacedOptions.find((option) => option.textContent?.includes("PolarDB (MySQL)"));
    expect(mysqlOption).toBeTruthy();
    mysqlOption!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await settle();
    expect(document.querySelector<HTMLInputElement>('input[type="number"].col-span-1')?.value).toBe("3306");
    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === i18n.global.t("connection.saveAndConnect"));
    save!.click();
    await settle();
    expect(store.addConnection).toHaveBeenCalledWith(expect.objectContaining({ db_type: "mysql", driver_profile: "polardb", driver_label: "PolarDB", port: 3306, username: "root" }), null);
  });

  it.each(["PolarDB for PostgreSQL", "PolarDB PostgreSQL", "PolarDB postgres", "PolarDB PG"])("opens the PostgreSQL configuration when searching for %s", async (keyword) => {
    await mountNewDialog();
    const search = document.querySelector<HTMLInputElement>("[data-connection-db-search]")!;
    search.value = keyword;
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();

    const options = [...document.querySelectorAll<HTMLButtonElement>(".connection-db-picker-option")];
    expect(options).toHaveLength(1);
    expect(options[0]?.textContent).toContain("PostgreSQL");
    options[0].dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await settle();
    expect(document.querySelector<HTMLInputElement>('input[type="number"].col-span-1')?.value).toBe("5432");
    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === i18n.global.t("connection.saveAndConnect"));
    save!.click();
    await settle();
    expect(store.addConnection).toHaveBeenCalledWith(expect.objectContaining({ db_type: "postgres", driver_profile: "postgres", driver_label: "PostgreSQL", port: 5432, username: "postgres" }), null);
  });
});

describe("ConnectionDialog deep-link edit confirmation", () => {
  // 这组用例验证「通过链接打开连接时的确认方式」自身的行为，关掉自动连接，
  // 避免深链免确认/自动连接把弹窗提前提交掉。自动连接的行为在下面的 describe 里单独覆盖。
  beforeEach(() => {
    settings.editorSettings.autoConnectAfterCreateMode = "off";
  });

  it("auto-submits a one-time DB2 link without dropping proxy JDBC properties", async () => {
    backend.listInstalledAgentsLocal.mockResolvedValue([{ db_type: "db2", installed: true }]);
    const params = new URLSearchParams({
      type: "db2",
      host: "127.0.0.1",
      port: "5525",
      user: "selector",
      password: "proxy-secret",
      database: "SAMPLE",
      ssl: "false",
      url_params: "securityMechanism=3;sslConnection=false;",
      one_time: "true",
    });

    await mountNewDialog(`dbx://connection/new?${params}`);

    await vi.waitFor(() => expect(store.addConnection).toHaveBeenCalledOnce());
    expect(store.addConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        db_type: "db2",
        driver_profile: "db2",
        host: "127.0.0.1",
        port: 5525,
        username: "selector",
        password: "proxy-secret",
        database: "SAMPLE",
        ssl: false,
        url_params: "securityMechanism=3;sslConnection=false;",
        one_time: true,
      }),
      null,
    );
  });

  it.each([false, true])("prefills Kafka brokers and only saves on confirmation (SASL: %s)", async (sasl) => {
    store.connect.mockResolvedValue(undefined);
    backend.listInstalledAgentsLocal.mockResolvedValue([{ db_type: "kafka", installed: true }]);
    const brokers = "broker-a.example.com:9092,[2001:db8::1]:19092";
    const params = new URLSearchParams({ type: "kafka", name: "Example Kafka", bootstrap_servers: brokers });
    if (sasl) {
      params.set("security_protocol", "SASL_SSL");
      params.set("sasl_mechanism", "SCRAM-SHA-512");
      params.set("user", "app");
      params.set("password", " secret+& ");
    }
    await mountNewDialog(`dbx://connection/new?${params}`);
    expect([...document.querySelectorAll("input")].some((input) => input.value === brokers)).toBe(true);
    if (sasl) expect([...document.querySelectorAll("input")].some((input) => input.value === " secret+& ")).toBe(true);
    expect(store.addConnection).not.toHaveBeenCalled();
    expect(store.connect).not.toHaveBeenCalled();
    expect(backend.testConnectionWithInfo).not.toHaveBeenCalled();
    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === i18n.global.t("connection.save"));
    expect(save).toBeTruthy();
    save!.click();
    await settle();
    expect(store.addConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        db_type: "mq",
        driver_profile: "kafka",
        host: "broker-a.example.com",
        port: 9092,
        ssl: sasl,
        username: "",
        password: "",
        external_config: expect.objectContaining({
          systemKind: "kafka",
          adminUrl: "",
          auth: sasl ? { kind: "basic", username: "app", password: " secret+& " } : { kind: "none" },
          extra: expect.objectContaining({ bootstrapServers: brokers, securityProtocol: sasl ? "SASL_SSL" : "PLAINTEXT", ...(sasl ? { saslMechanism: "SCRAM-SHA-512" } : {}) }),
        }),
      }),
      null,
    );
  });

  it("replaces a Kafka prefill when only the later broker changes", async () => {
    const first = "dbx://connection/new?type=kafka&bootstrap_servers=a:9092,b:9092";
    const props = await mountNewDialog(first);
    props.prefillConfig = parseConnectionDeepLink("dbx://connection/new?type=kafka&bootstrap_servers=a:9092,c:9092");
    await settle();
    expect([...document.querySelectorAll("input")].some((input) => input.value === "a:9092,c:9092")).toBe(true);
    expect(store.addConnection).not.toHaveBeenCalled();
  });

  it("saves a new OceanBase connection with its explicitly entered port after switching mode", async () => {
    backend.listInstalledAgentsLocal.mockResolvedValue([{ db_type: "oceanbase-oracle", installed: true }]);
    await mountNewDialog();
    const category = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === i18n.global.t("connection.databaseCategoryDomestic"));
    expect(category).toBeTruthy();
    category!.click();
    await settle();
    const option = document.querySelector<HTMLButtonElement>('[title="OceanBase"]');
    expect(option).toBeTruthy();
    option!.click();
    await settle();
    option!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await settle();
    const port = document.querySelector<HTMLInputElement>('input[type="number"].col-span-1');
    expect(port?.value).toBe("2883");
    port!.value = "2881";
    port!.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    const mode = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === i18n.global.t("connection.oceanbaseOracleMode"));
    mode!.click();
    await settle();
    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === i18n.global.t("connection.save"));
    expect(save).toBeTruthy();
    save!.click();
    await settle();
    expect(store.addConnection).toHaveBeenCalledWith(expect.objectContaining({ db_type: "oceanbase-oracle", driver_profile: "oceanbase-oracle", port: 2881 }), null);
  });

  it.each([false, true])("follows each OceanBase profile default in both directions (Oracle source: %s)", async (oracle) => {
    const mysqlPort = CONNECTION_PROFILES.oceanbase.port;
    const oraclePort = CONNECTION_PROFILES["oceanbase-oracle"].port;
    try {
      Object.defineProperty(CONNECTION_PROFILES.oceanbase, "port", { value: 12881, configurable: true });
      Object.defineProperty(CONNECTION_PROFILES["oceanbase-oracle"], "port", { value: 12883, configurable: true });
      await mountDialog(savedConnection({ db_type: oracle ? "oceanbase-oracle" : "mysql", driver_profile: oracle ? "oceanbase-oracle" : "oceanbase", port: oracle ? 12883 : 12881 }), "");
      for (const targetOracle of [!oracle, oracle]) {
        const portInput = document.querySelector<HTMLInputElement>('input[type="number"].col-span-1')!;
        for (const value of ["12889", String(targetOracle ? 12881 : 12883)]) {
          portInput.value = value;
          portInput.dispatchEvent(new Event("input", { bubbles: true }));
          await settle();
        }
        const key = targetOracle ? "connection.oceanbaseOracleMode" : "connection.oceanbaseMySQLMode";
        const mode = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === i18n.global.t(key));
        mode!.click();
        await settle();
        expect(document.querySelector<HTMLInputElement>('input[type="number"].col-span-1')?.value).toBe(String(targetOracle ? 12883 : 12881));
      }
      const customPort = document.querySelector<HTMLInputElement>('input[type="number"].col-span-1')!;
      customPort.value = "12889";
      customPort.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();
      for (const targetOracle of [!oracle, oracle]) {
        const key = targetOracle ? "connection.oceanbaseOracleMode" : "connection.oceanbaseMySQLMode";
        [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === i18n.global.t(key))!.click();
        await settle();
        expect(document.querySelector<HTMLInputElement>('input[type="number"].col-span-1')?.value).toBe("12889");
      }
    } finally {
      Object.defineProperty(CONNECTION_PROFILES.oceanbase, "port", { value: mysqlPort, configurable: true });
      Object.defineProperty(CONNECTION_PROFILES["oceanbase-oracle"], "port", { value: oraclePort, configurable: true });
    }
  });

  it.each([
    { port: 2881, oracle: false },
    { port: 12883, oracle: false },
    { port: 2883, oracle: false },
    { port: 2881, oracle: true },
    { port: 12883, oracle: true },
  ])("retains OceanBase port $port (Oracle source: $oracle) across compatibility mode switches and save", async ({ port, oracle }) => {
    backend.listInstalledAgentsLocal.mockResolvedValue([{ db_type: "oceanbase-oracle", installed: true }]);
    await mountDialog(savedConnection({ db_type: oracle ? "oceanbase-oracle" : "mysql", driver_profile: oracle ? "oceanbase-oracle" : "oceanbase", driver_label: "OceanBase", port: 2883 }), "");
    const portInput = document.querySelector<HTMLInputElement>('input[type="number"].col-span-1');
    expect(portInput).toBeTruthy();
    portInput!.value = String(port);
    portInput!.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    const clickMode = async (key: "connection.oceanbaseOracleMode" | "connection.oceanbaseMySQLMode") => {
      const button = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === i18n.global.t(key));
      expect(button).toBeTruthy();
      button!.click();
      await settle();
      const portInput = document.querySelector<HTMLInputElement>('input[type="number"].col-span-1');
      expect(portInput?.value).toBe(String(port));
    };
    await clickMode("connection.oceanbaseOracleMode");
    await clickMode("connection.oceanbaseOracleMode");
    await clickMode("connection.oceanbaseMySQLMode");
    await clickMode("connection.oceanbaseOracleMode");
    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save");
    save!.click();
    await settle();
    expect(store.updateConnection).toHaveBeenCalledWith(expect.objectContaining({ db_type: "oceanbase-oracle", driver_profile: "oceanbase-oracle", port, username: "SYS", url_params: "", host: "old.example.test", password: "old-password" }));
  });

  it("preserves a protected generic JDBC target when only its name changes", async () => {
    const saved = savedConnection({
      db_type: "jdbc",
      driver_profile: "jdbc",
      driver_label: "JDBC",
      host: "db.example.test",
      port: 2881,
      username: "saved-user",
      password: "__DBX_SAVED_CREDENTIAL__:synthetic-password",
      connection_string: "__DBX_SAVED_CREDENTIAL__:synthetic-url",
      jdbc_driver_class: "example.Driver",
      jdbc_driver_paths: ["driver.jar"],
      jdbc_dialect: "oceanbase-oracle",
      production_badge_scope: undefined,
    });
    await mountDialog(saved, "");
    const name = [...document.querySelectorAll<HTMLInputElement>("input")].find((input) => input.value === saved.name);
    expect(name).toBeTruthy();
    name!.value = "Renamed JDBC";
    name!.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save");
    save!.click();
    await settle();
    expect(store.updateConnection).toHaveBeenCalledTimes(1);
    const submitted = store.updateConnection.mock.calls[0][0];
    expect(submitted.name).toBe("Renamed JDBC");
    expect(submitted.production_badge_scope).toBeUndefined();
    expect(submitted).toMatchObject({
      db_type: saved.db_type,
      driver_profile: saved.driver_profile,
      host: saved.host,
      port: saved.port,
      username: saved.username,
      password: saved.password,
      connection_string: saved.connection_string,
      jdbc_driver_class: saved.jdbc_driver_class,
      jdbc_driver_paths: saved.jdbc_driver_paths,
    });
  });

  it("preserves the MySQL data charset through save and reopen without changing stored readonly", async () => {
    const saved = savedConnection({ url_params: "charset=utf8mb4&dataCharset=GBK", read_only: false });
    await mountDialog(saved, "");
    expect(document.querySelector("#mysql-data-charset")?.textContent).toContain("GBK");
    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save");
    save!.click();
    await settle();
    expect(store.updateConnection).toHaveBeenCalledWith(expect.objectContaining({ url_params: "charset=utf8mb4&dataCharset=GBK", read_only: undefined }));
    const persisted = store.updateConnection.mock.calls[0]![0] as ConnectionConfig;
    for (const app of mountedApps.splice(0)) app.unmount();
    document.body.innerHTML = "";
    await mountDialog(persisted, "");
    expect(document.querySelector("#mysql-data-charset")?.textContent).toContain("GBK");
  });

  it("rejects conflicting session charset on save instead of silently changing it", async () => {
    await mountDialog(savedConnection({ url_params: "charset=latin1&dataCharset=GBK" }), "");
    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save");
    save!.click();
    await settle();
    expect(store.updateConnection).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("dataCharset requires the default");
  });

  it("does not expose the MySQL data charset selector for MariaDB", async () => {
    await mountDialog(savedConnection({ driver_profile: "mariadb", driver_label: "MariaDB" }), "");
    expect(document.querySelector("#mysql-data-charset")).toBeNull();
  });
  it("shows the global Redis preview limit in advanced settings and persists it", async () => {
    visibleTab.value = "advanced";
    settings.editorSettings.redisValuePreviewLimitKiB = 64;
    const redis = savedConnection({ id: "redis-connection", name: "Redis", db_type: "redis", driver_profile: "redis", driver_label: "Redis", host: "127.0.0.1", port: 6379, database: "0" });
    await mountDialog(redis, "");
    const input = document.querySelector<HTMLInputElement>("#redis-value-preview-limit-input");
    expect(input?.value).toBe("64");
    expect(input?.min).toBe("1");
    expect(input?.max).toBe("65536");
    input!.value = "256";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save");
    save!.click();
    await settle();
    expect(settings.updateEditorSettingsAndPersist).toHaveBeenCalledWith({ redisValuePreviewLimitKiB: 256 });
    expect(store.updateConnection).toHaveBeenCalled();
  });

  it("changes the advanced badge picker and persists it while retaining production protection", async () => {
    visibleTab.value = "advanced";
    await mountDialog(savedConnection({ production_badge_scope: "connection" }), "dbx://connection/new?id=saved-production");
    const trigger = document.querySelector<HTMLButtonElement>("#production-badge-scope");
    expect(trigger?.textContent).toContain("Connection");
    trigger!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((element) => element.textContent?.trim() === "Table / object");
    expect(option).toBeTruthy();
    option!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    expect(trigger?.textContent).toContain("Table / object");
    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save");
    save!.click();
    await settle();
    expect(store.updateConnection).toHaveBeenCalledWith(expect.objectContaining({ production_badge_scope: "table", is_production: true, production_databases: ["orders"] }));
  });

  it("shows the default badge picker for an old saved connection", async () => {
    visibleTab.value = "advanced";
    await mountDialog(savedConnection({ production_badge_scope: undefined }), "dbx://connection/new?id=saved-production");
    expect(document.querySelector("#production-badge-scope")?.textContent).toContain("Database / schema (default)");
  });

  it("does not save, connect, or send retained credentials before confirmation", async () => {
    const saved = savedConnection();
    await mountDialog(saved, "dbx://connection/new?id=saved-production&host=new.example.test");

    expect([...document.querySelectorAll("input")].some((input) => input.value === "new.example.test")).toBe(true);
    expect(saved.host).toBe("old.example.test");
    expect(store.addConnection).not.toHaveBeenCalled();
    expect(store.updateConnection).not.toHaveBeenCalled();
    expect(store.connect).not.toHaveBeenCalled();
    expect(backend.connectDb).not.toHaveBeenCalled();
    expect(backend.testConnectionWithInfo).not.toHaveBeenCalled();
    expect(backend.listDatabases).not.toHaveBeenCalled();
  });

  it("dismisses the draft without persisting or connecting", async () => {
    const saved = savedConnection();
    const props = await mountDialog(saved, "dbx://connection/new?id=saved-production&password=new-password");
    (document.querySelector('[data-testid="dismiss-dialog"]') as HTMLButtonElement).click();
    await settle();

    expect(props.open).toBe(false);
    expect(saved.password).toBe("old-password");
    expect(store.updateConnection).not.toHaveBeenCalled();
    expect(store.addConnection).not.toHaveBeenCalled();
    expect(store.connect).not.toHaveBeenCalled();
    expect(backend.connectDb).not.toHaveBeenCalled();
  });

  it("updates the existing ID only after Save and preserves omitted fields", async () => {
    await mountDialog(savedConnection({ sidebar_auto_load_all_tables: true }), "dbx://connection/new?id=saved-production&password=new-password");
    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save");
    expect(save).toBeTruthy();
    save!.click();
    await settle();

    expect(store.updateConnection).toHaveBeenCalledTimes(1);
    expect(store.updateConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "saved-production",
        name: "Saved production",
        host: "old.example.test",
        port: 3307,
        username: "old-user",
        password: "new-password",
        database: "orders",
        ssl: true,
        read_only: true,
        is_production: true,
        production_databases: ["orders"],
        production_badge_scope: "table",
        visible_databases: ["orders"],
        sidebar_auto_load_all_tables: true,
        url_params: "connectTimeout=25",
      }),
    );
    expect(store.addConnection).not.toHaveBeenCalled();
    expect(store.connect).not.toHaveBeenCalled();
  });

  it("preserves a protected generic JDBC target when only its name changes", async () => {
    const saved = savedConnection({
      db_type: "jdbc",
      driver_profile: "jdbc",
      driver_label: "JDBC",
      host: "db.example.test",
      port: 2881,
      username: "saved-user",
      password: "__DBX_SAVED_CREDENTIAL__:synthetic-password",
      connection_string: "__DBX_SAVED_CREDENTIAL__:synthetic-url",
      jdbc_driver_class: "example.Driver",
      jdbc_driver_paths: ["driver.jar"],
      jdbc_dialect: "oceanbase-oracle",
      production_badge_scope: undefined,
    });
    await mountDialog(saved, "");
    const name = [...document.querySelectorAll<HTMLInputElement>("input")].find((input) => input.value === saved.name);
    expect(name).toBeTruthy();
    name!.value = "Renamed JDBC";
    name!.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save");
    save!.click();
    await settle();

    expect(store.updateConnection).toHaveBeenCalledTimes(1);
    const submitted = store.updateConnection.mock.calls[0][0];
    expect(submitted.name).toBe("Renamed JDBC");
    expect(submitted.production_badge_scope).toBeUndefined();
    expect(submitted).toMatchObject({
      db_type: saved.db_type,
      driver_profile: saved.driver_profile,
      host: saved.host,
      port: saved.port,
      username: saved.username,
      password: saved.password,
      connection_string: saved.connection_string,
      jdbc_driver_class: saved.jdbc_driver_class,
      jdbc_driver_paths: saved.jdbc_driver_paths,
    });
  });

  it.each([undefined, true, false] as const)("saves and reopens two-state sidebar opt-outs without changing production protection (%s)", async (value) => {
    visibleTab.value = "advanced";
    backend.listInstalledAgentsLocal.mockResolvedValue([{ db_type: "oracle", installed: true }]);
    const saved = savedConnection({ db_type: "oracle", driver_profile: "oracle", production_databases: undefined, show_database_links: false, show_native_jobs: value, show_user_admin: value });
    await mountDialog(saved, "");
    for (const field of ["show_native_jobs", "show_user_admin"] as const) {
      const checkbox = document.querySelector<HTMLInputElement>(`#sidebar-${field}`)!;
      expect(checkbox.type).toBe("checkbox");
      expect(checkbox.checked).toBe(value !== false);
      checkbox.click();
      await settle();
    }
    expect(document.querySelector('input[type="radio"][name^="sidebar-"]')).toBeNull();
    [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save")!.click();
    await settle();
    const submitted = store.updateConnection.mock.calls[0][0] as ConnectionConfig;
    expect(submitted.show_native_jobs).toBe(value === false ? undefined : false);
    expect(submitted.show_user_admin).toBe(value === false ? undefined : false);
    expect(submitted.show_database_links).toBe(false);
    expect(submitted.is_production).toBe(saved.is_production);
    expect(submitted.production_databases).toEqual(saved.production_databases);
    for (const app of mountedApps.splice(0)) app.unmount();
    document.body.innerHTML = "";
    await mountDialog(submitted, "");
    for (const field of ["show_native_jobs", "show_user_admin"] as const) expect(document.querySelector<HTMLInputElement>(`#sidebar-${field}`)!.checked).toBe(value === false);
  });

  it.each([true, false] as const)("preserves protected target settings through real Store load and Dialog save (%s DB links)", async (showDatabaseLinks) => {
    setActivePinia(createPinia());
    const saved = savedConnection({
      id: "loaded-protected-jdbc",
      db_type: "jdbc",
      driver_profile: "jdbc",
      driver_label: undefined,
      host: "db.example.test",
      port: 2881,
      username: "saved-user",
      password: "__DBX_SAVED_CREDENTIAL__:synthetic-password",
      connection_string: "__DBX_SAVED_CREDENTIAL__:synthetic-url",
      jdbc_driver_class: "example.Driver",
      jdbc_driver_paths: ["driver.jar"],
      url_params: undefined,
      show_database_links: showDatabaseLinks,
      production_badge_scope: undefined,
    });
    const untouched = savedConnection({
      id: "untouched-protected-jdbc",
      name: "Untouched JDBC",
      db_type: "jdbc",
      driver_profile: "jdbc",
      driver_label: undefined,
      host: "schema.example.test",
      port: 2882,
      username: "schema-user",
      password: "__DBX_SAVED_CREDENTIAL__:synthetic-schema-password",
      connection_string: "__DBX_SAVED_CREDENTIAL__:synthetic-schema-url",
      jdbc_driver_class: "example.SchemaDriver",
      jdbc_driver_paths: ["schema-driver.jar"],
      url_params: undefined,
      show_database_links: undefined,
    });
    vi.mocked(backend.loadConnections).mockResolvedValue([saved, untouched]);
    vi.mocked(backend.loadSidebarLayout).mockResolvedValue({ groups: [], order: [] });
    const { useConnectionStore } = await vi.importActual<typeof import("@/stores/connectionStore")>("@/stores/connectionStore");
    const actualStore = useConnectionStore();
    actualStoreHolder.value = actualStore;
    await actualStore.initFromDisk();
    const loaded = actualStore.getConfig(saved.id)!;
    expect(loaded.production_badge_scope).toBeUndefined();
    expect(loaded.driver_label).toBe("jdbc");
    expect(loaded.url_params).toBe("");
    expect(loaded.show_database_links).toBe(showDatabaseLinks);
    expect(actualStore.getConfig(untouched.id)?.show_database_links).toBeUndefined();

    await mountDialog(loaded, "");
    const name = [...document.querySelectorAll<HTMLInputElement>("input")].find((input) => input.value === loaded.name);
    expect(name).toBeTruthy();
    name!.value = "Renamed JDBC";
    name!.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save");
    save!.click();
    await settle();

    expect(backend.saveConnections).toHaveBeenCalledOnce();
    const persisted = vi.mocked(backend.saveConnections).mock.calls[0][0][0];
    const persistedUntouched = vi.mocked(backend.saveConnections).mock.calls[0][0].find((config) => config.id === untouched.id)!;
    expect(persisted.name).toBe("Renamed JDBC");
    expect(persisted.production_badge_scope).toBeUndefined();
    expect(persisted.host).toBe("db.example.test");
    expect(persisted.port).toBe(2881);
    expect(persisted.connection_string).toBe(saved.connection_string);
    expect(persisted.password).toBe(saved.password);
    expect(persisted.show_database_links).toBe(showDatabaseLinks);
    expect(persistedUntouched).toMatchObject({
      id: untouched.id,
      db_type: untouched.db_type,
      driver_profile: untouched.driver_profile,
      host: untouched.host,
      port: untouched.port,
      username: untouched.username,
      password: untouched.password,
      connection_string: untouched.connection_string,
      jdbc_driver_class: untouched.jdbc_driver_class,
      jdbc_driver_paths: untouched.jdbc_driver_paths,
    });
    expect(persistedUntouched.show_database_links).toBeUndefined();
  });

  it("keeps an explicitly selected badge scope on an unchanged generic JDBC target", async () => {
    visibleTab.value = "advanced";
    const saved = savedConnection({
      db_type: "jdbc",
      driver_profile: "jdbc",
      driver_label: "JDBC",
      host: "db.example.test",
      port: 2881,
      connection_string: "__DBX_SAVED_CREDENTIAL__:synthetic-url",
      jdbc_driver_class: "example.Driver",
      jdbc_driver_paths: ["driver.jar"],
      production_badge_scope: undefined,
    });
    await mountDialog(saved, "");
    const trigger = document.querySelector<HTMLButtonElement>("#production-badge-scope");
    expect(trigger?.textContent).toContain("Database / schema (default)");
    trigger!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((element) => element.textContent?.trim() === "Table / object");
    expect(option).toBeTruthy();
    option!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save");
    save!.click();
    await settle();

    expect(store.updateConnection).toHaveBeenCalledWith(expect.objectContaining({ production_badge_scope: "table", host: "db.example.test", port: 2881 }));
  });

  it("keeps the existing generic JDBC normalization when its URL is replaced", async () => {
    const saved = savedConnection({
      db_type: "jdbc",
      driver_profile: "jdbc",
      driver_label: "JDBC",
      host: "db.example.test",
      port: 2881,
      connection_string: "__DBX_SAVED_CREDENTIAL__:synthetic-url",
      jdbc_driver_class: "example.Driver",
      jdbc_driver_paths: ["driver.jar"],
    });
    await mountDialog(saved, "");
    const url = [...document.querySelectorAll<HTMLInputElement>("input")].find((input) => input.value === saved.connection_string);
    expect(url).toBeTruthy();
    url!.value = "jdbc:example://new.example.test:9999/db";
    url!.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save");
    save!.click();
    await settle();

    expect(store.updateConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        connection_string: "jdbc:example://new.example.test:9999/db",
        host: "",
        port: 0,
      }),
    );
  });

  it("keeps the generic JDBC new-connection endpoint normalization", async () => {
    await mountNewDialog();
    const jdbcCategory = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "JDBC connection");
    expect(jdbcCategory).toBeTruthy();
    jdbcCategory!.click();
    await settle();
    const jdbcOption = document.querySelector<HTMLButtonElement>('[title="JDBC"]');
    expect(jdbcOption).toBeTruthy();
    jdbcOption!.click();
    await settle();
    jdbcOption!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await settle();
    expect(document.querySelector("#connection-parameters-open")).toBeTruthy();
    const url = [...document.querySelectorAll<HTMLInputElement>("input")].find((input) => input.placeholder.startsWith("jdbc:"));
    expect(url).toBeTruthy();
    url!.value = "jdbc:example://host/db";
    url!.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save");
    expect(save).toBeTruthy();
    save!.click();
    await settle();

    expect(store.addConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        db_type: "jdbc",
        connection_string: "jdbc:example://host/db",
        host: "",
        port: 0,
      }),
      null,
    );
  });

  it("applies explicit empty passwords and false TLS values without create defaults", async () => {
    await mountDialog(savedConnection(), "dbx://connection/new?id=saved-production&password=&ssl=false");
    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save");
    expect(save).toBeTruthy();
    save!.click();
    await settle();

    expect(store.updateConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "saved-production",
        password: "",
        ssl: false,
        port: 3307,
        username: "old-user",
        database: "orders",
        read_only: true,
        is_production: true,
      }),
    );
    expect(store.addConnection).not.toHaveBeenCalled();
    expect(store.connect).not.toHaveBeenCalled();
  });

  it("keeps unsaved field edits when the saved config is refreshed", async () => {
    const props = await mountDialog(savedConnection(), "dbx://connection/new?id=saved-production&password=new-password");
    const username = [...document.querySelectorAll("input")].find((input) => input.value === "old-user");
    expect(username).toBeTruthy();
    username!.value = "manually-edited-user";
    username!.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();

    props.editConfig = savedConnection({ username: "background-refresh-user" });
    await settle();
    expect([...document.querySelectorAll("input")].some((input) => input.value === "manually-edited-user")).toBe(true);
    expect(store.updateConnection).not.toHaveBeenCalled();
    expect(store.addConnection).not.toHaveBeenCalled();
  });

  it("hydrates a later-opened update without clearing omitted database or schema filters", async () => {
    const saved = savedConnection({ db_type: "postgres", driver_profile: "postgres", driver_label: "PostgreSQL", url_params: "sslmode=require", visible_schemas: ["approved_schema"], default_schema: "archive" });
    const props = await mountDialog(saved, "dbx://connection/new?id=saved-production&user=new-user&password=new-password", false);
    props.open = true;
    await settle();

    expect([...document.querySelectorAll("input")].some((input) => input.value === "new-user")).toBe(true);
    expect([...document.querySelectorAll("input")].some((input) => input.value === "new-password")).toBe(true);
    expect(store.updateConnection).not.toHaveBeenCalled();
    expect(backend.connectDb).not.toHaveBeenCalled();
    expect(backend.testConnectionWithInfo).not.toHaveBeenCalled();

    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save");
    expect(save).toBeTruthy();
    save!.click();
    await settle();

    expect(store.updateConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "saved-production",
        username: "new-user",
        password: "new-password",
        visible_databases: ["orders"],
        visible_schemas: ["approved_schema"],
        default_schema: "archive",
      }),
    );
    expect(store.addConnection).not.toHaveBeenCalled();
    expect(store.connect).not.toHaveBeenCalled();
  });

  it("does not recreate a target removed while its update is awaiting confirmation", async () => {
    await mountDialog(savedConnection(), "dbx://connection/new?id=saved-production&password=new-password");
    store.getConfig.mockReturnValue(undefined);
    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save");
    expect(save).toBeTruthy();
    save!.click();
    await settle();

    expect(store.updateConnection).not.toHaveBeenCalled();
    expect(store.addConnection).not.toHaveBeenCalled();
    expect(store.connect).not.toHaveBeenCalled();
    expect(backend.connectDb).not.toHaveBeenCalled();
  });

  it.each([
    { title: "marks an explicit SQL Server port without an existing external config", dbType: "sqlserver", patch: "port=1444", external: undefined, expectedExternal: { portExplicit: true }, expectedPort: 1444 },
    { title: "marks an explicit SQL Server port and retains unrelated external fields", dbType: "sqlserver", patch: "port=1444", external: { customSetting: "retained", port_explicit: false }, expectedExternal: { customSetting: "retained", portExplicit: true }, expectedPort: 1444 },
    { title: "retains MySQL external config on a credential-only update", dbType: "mysql", patch: "password=new-password", external: { customSetting: "retained" }, expectedExternal: { customSetting: "retained" }, expectedPort: 3307 },
    { title: "retains PostgreSQL external config on a credential-only update", dbType: "postgres", patch: "password=new-password", external: { customSetting: "retained" }, expectedExternal: { customSetting: "retained" }, expectedPort: 3307 },
    { title: "retains the SQL Server explicit-port flag on a credential-only update", dbType: "sqlserver", patch: "password=new-password", external: { customSetting: "retained", portExplicit: true }, expectedExternal: { customSetting: "retained", portExplicit: true }, expectedPort: 3307 },
  ] as const)("$title", async ({ dbType, patch, external, expectedExternal, expectedPort }) => {
    await mountDialog(savedConnection({ db_type: dbType, driver_profile: dbType, external_config: external }), `dbx://connection/new?id=saved-production&${patch}`);
    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save");
    expect(save).toBeTruthy();
    save!.click();
    await settle();

    expect(store.updateConnection).toHaveBeenCalledWith(expect.objectContaining({ id: "saved-production", port: expectedPort, external_config: expectedExternal }));
    expect(store.addConnection).not.toHaveBeenCalled();
    expect(store.connect).not.toHaveBeenCalled();
    expect(backend.connectDb).not.toHaveBeenCalled();
  });

  it("recomputes the SQL Server explicit-port flag after a manual port edit in an update session", async () => {
    await mountDialog(savedConnection({ db_type: "sqlserver", driver_profile: "sqlserver", driver_label: "SQL Server", port: 1433, external_config: { customSetting: "retained" } }), "dbx://connection/new?id=saved-production&port=1444");
    const port = [...document.querySelectorAll("input")].find((input) => input.value === "1444");
    expect(port).toBeTruthy();
    port!.value = "1445";
    port!.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();

    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save");
    expect(save).toBeTruthy();
    save!.click();
    await settle();

    expect(store.updateConnection).toHaveBeenCalledWith(expect.objectContaining({ id: "saved-production", port: 1445, external_config: { portExplicit: true } }));
    expect(store.addConnection).not.toHaveBeenCalled();
  });

  it("normalizes SQL Server host with comma port and marks explicit port on save", async () => {
    await mountDialog(savedConnection({ db_type: "sqlserver", driver_profile: "sqlserver", driver_label: "SQL Server", host: "127.0.0.1", port: 1433 }), "dbx://connection/new?id=saved-production&host=gg.test.com,9005");
    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save");
    expect(save).toBeTruthy();
    save!.click();
    await settle();

    expect(store.updateConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "saved-production",
        host: "gg.test.com",
        port: 9005,
        external_config: { portExplicit: true },
      }),
    );
    expect(store.addConnection).not.toHaveBeenCalled();
  });

  it("normalizes SQL Server host with tcp prefix and comma port on blur", async () => {
    await mountDialog(savedConnection({ db_type: "sqlserver", driver_profile: "sqlserver", driver_label: "SQL Server", host: "127.0.0.1", port: 1433 }));
    const hostInput = [...document.querySelectorAll("input")].find((input) => input.value === "127.0.0.1");
    expect(hostInput).toBeTruthy();
    hostInput!.value = "tcp:sql.example.com,1444";
    hostInput!.dispatchEvent(new Event("input", { bubbles: true }));
    hostInput!.dispatchEvent(new Event("blur", { bubbles: true }));
    await settle();

    const save = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save");
    expect(save).toBeTruthy();
    save!.click();
    await settle();

    expect(store.updateConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "saved-production",
        host: "sql.example.com",
        port: 1444,
        external_config: { portExplicit: true },
      }),
    );
  });

  it("applies an id update link without waiting for confirmation when the mode allows updates", async () => {
    // 「仅带 id 的更新链接」/「所有连接链接」两种模式下，带 id 的深链不再停在编辑弹窗。
    settings.editorSettings.deepLinkConnectionConfirmMode = "update";
    store.connect.mockResolvedValue(undefined);

    await mountDialog(savedConnection(), "dbx://connection/new?id=saved-production&host=new.example.test");
    await settle();

    expect(store.updateConnection).toHaveBeenCalledTimes(1);
    expect(store.updateConnection).toHaveBeenCalledWith(expect.objectContaining({ id: "saved-production", host: "new.example.test" }));
  });

  it.each(["dismiss", "save"])("keeps a plugin edit draft pending user action even with auto-save enabled (%s)", async (action) => {
    settings.editorSettings.deepLinkConnectionConfirmMode = "all";
    const saved = savedConnection();
    settings.editorSettings.autoConnectAfterCreateMode = "all";
    const patch = { name: "Renamed connection", host: "new.example.test", port: 3310, database: "reports", note: "Managed in DBX", username: "new-user", password: "fresh-secret+&" };
    const props = await mountDialog(saved, { source: "plugin", connectionId: saved.id, patch });

    expect(props.open).toBe(true);
    expect([...document.querySelectorAll("input")].map((input) => input.value)).toEqual(expect.arrayContaining([patch.name, patch.host, String(patch.port), patch.database, patch.username, patch.password]));
    expect([...document.querySelectorAll("textarea")].some((input) => input.value === patch.note)).toBe(true);
    expect(store.updateConnection).not.toHaveBeenCalled();
    expect(backend.testConnectionWithInfo).not.toHaveBeenCalled();

    const button = action === "dismiss" ? document.querySelector<HTMLButtonElement>('[data-testid="dismiss-dialog"]') : [...document.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === "Save");
    expect(button).toBeTruthy();
    button!.click();
    await settle();

    if (action === "save") {
      expect(store.updateConnection).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: saved.id, read_only: saved.read_only, is_production: saved.is_production, ssl: saved.ssl, ...patch }));
    } else {
      expect(store.updateConnection).not.toHaveBeenCalled();
    }
    expect(props.open).toBe(false);
    expect(store.addConnection).not.toHaveBeenCalled();
    expect(store.connect).not.toHaveBeenCalled();
    expect(saved.password).toBe("old-password");
  });

  it("saves a file connection's display fields through the native editor", async () => {
    const saved = savedConnection({ db_type: "sqlite", driver_profile: "sqlite", driver_label: "SQLite", host: "D:/reports/archived.db", port: 0 });
    const patch = { name: "Archived reports", note: "Quarterly snapshot", color: "#2563eb" };
    await mountDialog(saved, { source: "plugin", connectionId: saved.id, patch });
    expect(store.updateConnection).not.toHaveBeenCalled();

    const save = [...document.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === "Save");
    expect(save).toBeTruthy();
    save!.click();
    await settle();

    expect(store.updateConnection).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: saved.id, host: saved.host, db_type: "sqlite", ...patch }));
    expect(store.connect).not.toHaveBeenCalled();
  });

  it("reconnects immediately after an auto-confirmed id update so short-lived bastion tokens do not expire", async () => {
    // 堡垒机把一次性令牌放在 user 里且有时效：自动确认的更新链接必须保存后立刻连接，
    // 否则用户手动点连接时令牌已过期，MySQL 报 ERROR 1043 bad handshake。
    settings.editorSettings.deepLinkConnectionConfirmMode = "update";
    settings.editorSettings.autoConnectAfterCreateMode = "all";
    store.connect.mockResolvedValue(undefined);

    await mountDialog(savedConnection(), "dbx://connection/new?id=saved-production&host=new.example.test&user=fresh-bastion-token&database=prd_db");
    await settle();

    expect(store.updateConnection).toHaveBeenCalledTimes(1);
    expect(store.connect).toHaveBeenCalledTimes(1);
    expect(store.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "saved-production",
        host: "new.example.test",
        username: "fresh-bastion-token",
        database: "prd_db",
      }),
    );
  });

  it("keeps an id update link open for confirmation in the default mode", async () => {
    await mountDialog(savedConnection(), "dbx://connection/new?id=saved-production&host=new.example.test");
    await settle();

    expect(store.updateConnection).not.toHaveBeenCalled();
  });
});

describe("JDBC connection parameter entry and driver metadata", () => {
  it("uses the current unsaved JAR selection and applies a driver property to the connection draft", async () => {
    backend.connectionParameters.mockResolvedValue({
      available: true,
      parameters: [{ name: "ApplicationName", type: "string", source: "driver", description: "Application name reported to the server." }],
    });
    await mountDialog(
      savedConnection({
        db_type: "jdbc",
        driver_profile: "jdbc",
        driver_label: "JDBC",
        host: "",
        port: 0,
        connection_string: "jdbc:postgresql://localhost/example",
        jdbc_driver_class: "org.postgresql.Driver",
        jdbc_driver_paths: ["/old/driver.jar"],
        url_params: "unknown=%2f",
      }),
    );
    const classpath = document.querySelector<HTMLTextAreaElement>(`textarea[placeholder="${i18n.global.t("connection.jdbcDriverPathsPlaceholder")}"]`);
    expect(classpath).toBeTruthy();
    classpath!.value = " /new/postgresql.jar \n/new/helper.jar";
    classpath!.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    const entry = document.querySelector<HTMLButtonElement>("#connection-parameters-open");
    expect(entry).toBeTruthy();
    entry!.click();
    await settle();
    expect(backend.connectionParameters).toHaveBeenCalledWith(
      expect.objectContaining({
        db_type: "jdbc",
        connection_string: "jdbc:postgresql://localhost/example",
        jdbc_driver_class: "org.postgresql.Driver",
        jdbc_driver_paths: ["/new/postgresql.jar", "/new/helper.jar"],
      }),
    );
    const property = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "ApplicationName");
    expect(property).toBeTruthy();
    property!.click();
    await settle();
    const input = document.getElementById("connection-parameter-value") as HTMLInputElement;
    input.value = "DBX metadata";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    const click = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === text)!.click();
    click("Apply");
    await settle();
    expect(store.updateConnection).not.toHaveBeenCalled();
    click("Save");
    await settle();
    expect(store.updateConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        url_params: "unknown=%2f&ApplicationName=DBX%20metadata",
        jdbc_driver_paths: ["/new/postgresql.jar", "/new/helper.jar"],
      }),
    );
  });
});

describe("ConnectionDialog plugin connection deep links", () => {
  const sshProvider: ConnectionDeepLinkPluginProvider = {
    pluginId: "io.dbx.ssh",
    providerId: "io.dbx.ssh.connection",
    label: "SSH server",
    databaseType: "ssh",
    defaultPort: 22,
  };

  const sshPlugin = {
    manifest: {
      id: "io.dbx.ssh",
      name: "SSH",
      version: "0.7.13",
      contributions: [
        {
          type: "connection-provider",
          id: "io.dbx.ssh.connection",
          label: "SSH server",
          database_type: "ssh",
          fields: [
            { key: "display_name", label: "Name", type: "text", binding: "name", required: true, default: "SSH server" },
            { key: "host", label: "Host", type: "text", binding: "host", required: true, default: "127.0.0.1" },
            { key: "port", label: "Port", type: "number", binding: "port", required: true, default: 22 },
            { key: "username", label: "User", type: "text", binding: "username", required: true, default: "root" },
            { key: "password", label: "Password", type: "password", binding: "password" },
          ],
        },
      ],
    },
    compatibility: { compatible: true, errors: [] },
  };

  function sshDraft(): ConnectionDeepLinkDraft {
    const draft = parseConnectionDeepLink("dbx://connection/new?v=1&type=ssh&host=10.0.0.9&port=2222&user=deploy&name=Prod%20SSH&one_time=true", { pluginProviders: [sshProvider] });
    expect(draft?.pluginProvider).toBeTruthy();
    return draft!;
  }

  it("selects the plugin provider and persists the prefilled endpoint as a plugin connection", async () => {
    backend.listPlugins.mockResolvedValue([sshPlugin]);

    await mountNewDialog(undefined, sshDraft());
    await settle();

    expect(store.addConnection).toHaveBeenCalledTimes(1);
    expect(store.addConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        db_type: "plugin",
        driver_profile: "plugin",
        driver_label: "SSH server",
        plugin_id: "io.dbx.ssh",
        plugin_connection_provider: "io.dbx.ssh.connection",
        plugin_connection_type: "ssh",
        name: "Prod SSH",
        host: "10.0.0.9",
        port: 2222,
        username: "deploy",
      }),
      null,
    );
  });

  it("waits for the plugin list before persisting a one-time plugin link", async () => {
    let resolvePlugins: (value: unknown) => void = () => {};
    backend.listPlugins.mockReturnValue(new Promise((resolve) => (resolvePlugins = resolve as (value: unknown) => void)));

    await mountNewDialog(undefined, sshDraft());
    await settle();
    // 插件表还没返回：不能提前存一条没有 provider 的连接。
    expect(store.addConnection).not.toHaveBeenCalled();

    resolvePlugins([sshPlugin]);
    await settle();
    expect(store.addConnection).toHaveBeenCalledWith(expect.objectContaining({ plugin_id: "io.dbx.ssh", host: "10.0.0.9" }), null);
  });

  it("keeps the draft open without persisting when the provider's plugin is not installed", async () => {
    backend.listPlugins.mockResolvedValue([]);

    const props = await mountNewDialog(undefined, sshDraft());
    await settle();

    expect(store.addConnection).not.toHaveBeenCalled();
    expect(props.open).toBe(true);
  });
});

describe("ConnectionDialog auto-connect after create", () => {
  const deepLinkUrl = "dbx://connection/new?type=mysql&host=bastion.example.test&name=Bastion";

  async function mountWithConnectEvents(url?: string) {
    const events = { connectStarted: vi.fn(), connectSucceeded: vi.fn(), connectSettled: vi.fn() };
    const props = reactive({ open: true, prefillConfig: url ? parseConnectionDeepLink(url) : null });
    const container = document.createElement("div");
    document.body.append(container);
    const app = createApp(
      defineComponent({
        setup: () => () =>
          h(ConnectionDialog, {
            ...props,
            onConnectStarted: events.connectStarted,
            onConnectSucceeded: events.connectSucceeded,
            onConnectSettled: events.connectSettled,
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
    return events;
  }

  function saveButton(label: string) {
    return [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === label);
  }

  async function mountManualConfigDialog() {
    await mountNewDialog();
    const next = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === i18n.global.t("connection.next"));
    expect(next).toBeTruthy();
    next!.click();
    await settle();
  }

  async function clickSave(label: string) {
    const button = saveButton(label);
    expect(button).toBeTruthy();
    button!.click();
    await vi.waitFor(() => expect(store.addConnection).toHaveBeenCalledOnce());
    await settle();
  }

  const saveLabel = () => i18n.global.t("connection.save");
  const saveAndConnectLabel = () => i18n.global.t("connection.saveAndConnect");

  it.each(["off", "deepLink"] as const)("does not auto-connect a manually created connection in %s mode", async (mode) => {
    settings.editorSettings.autoConnectAfterCreateMode = mode;
    store.connect.mockResolvedValue(undefined);
    await mountManualConfigDialog();
    expect(saveButton(saveLabel())).toBeTruthy();
    await clickSave(saveLabel());
    expect(store.connect).not.toHaveBeenCalled();
  });

  it("keeps connecting every new connection in all mode", async () => {
    settings.editorSettings.autoConnectAfterCreateMode = "all";
    store.connect.mockResolvedValue(undefined);
    await mountManualConfigDialog();
    await clickSave(saveAndConnectLabel());
    await vi.waitFor(() => expect(store.connect).toHaveBeenCalledOnce());
  });

  // 回归：自动连接默认 "all" 不能替用户跳过「始终确认」——外部链接直接创建和保存后自动连接是两个决定。
  it("keeps the confirmation dialog for a create deep link in all mode and connects only after the user saves", async () => {
    settings.editorSettings.autoConnectAfterCreateMode = "all";
    settings.editorSettings.deepLinkConnectionConfirmMode = "always";
    await mountNewDialog(deepLinkUrl);
    await settle();
    expect(store.addConnection).not.toHaveBeenCalled();
    expect(store.connect).not.toHaveBeenCalled();
    const save = saveButton(saveAndConnectLabel());
    expect(save).toBeTruthy();
    save!.click();
    await vi.waitFor(() => expect(store.addConnection).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(store.connect).toHaveBeenCalledOnce());
  });

  it("keeps the confirmation dialog for a deep-link create in deepLink mode and connects only after the user saves", async () => {
    settings.editorSettings.autoConnectAfterCreateMode = "deepLink";
    settings.editorSettings.deepLinkConnectionConfirmMode = "always";
    await mountNewDialog(deepLinkUrl);
    await settle();
    expect(store.addConnection).not.toHaveBeenCalled();
    expect(store.connect).not.toHaveBeenCalled();
    await clickSave(saveAndConnectLabel());
    await vi.waitFor(() => expect(store.connect).toHaveBeenCalledOnce());
  });

  // 回归：带 id 的更新链接同样不能在「始终确认」下被自动连接策略直接覆盖。
  it.each(["all", "deepLink", "off"] as const)("labels and performs the confirmed id update according to %s mode", async (mode) => {
    settings.editorSettings.autoConnectAfterCreateMode = mode;
    settings.editorSettings.deepLinkConnectionConfirmMode = "always";
    await mountDialog(savedConnection(), "dbx://connection/new?id=saved-production&host=new.example.test");
    expect(store.updateConnection).not.toHaveBeenCalled();
    expect(store.connect).not.toHaveBeenCalled();
    const save = saveButton(mode === "off" ? saveLabel() : saveAndConnectLabel());
    expect(save).toBeTruthy();
    save!.click();
    await vi.waitFor(() => expect(store.updateConnection).toHaveBeenCalledOnce());
    await settle();
    expect(store.connect).toHaveBeenCalledTimes(mode === "off" ? 0 : 1);
  });

  it.each([true, false])("updates the save label for a pasted id link (parse before saving: %s)", async (parseFirst) => {
    await mountDialog(savedConnection());
    expect(saveButton(saveLabel())).toBeTruthy();
    const parse = [...document.querySelectorAll("button")].find((button) => button.getAttribute("aria-label") === i18n.global.t("connection.parseConnectionUrl"));
    const input = parse!.closest("div")!.querySelector("input")!;
    input.value = "dbx://connection/new?id=saved-production&host=new.example.test";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(saveButton(saveAndConnectLabel())).toBeTruthy();
    if (parseFirst) {
      parse!.click();
      await settle();
    }
    expect(store.connect).not.toHaveBeenCalled();
    saveButton(saveAndConnectLabel())!.click();
    await vi.waitFor(() => expect(store.connect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "saved-production", host: "new.example.test" })));
  });

  it("auto-submits and connects a create deep link when the confirm mode explicitly allows creates", async () => {
    settings.editorSettings.autoConnectAfterCreateMode = "deepLink";
    settings.editorSettings.deepLinkConnectionConfirmMode = "create";
    await mountNewDialog(deepLinkUrl);
    await vi.waitFor(() => expect(store.addConnection).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(store.connect).toHaveBeenCalledOnce());
  });

  it("auto-submits and connects an id update link when the confirm mode explicitly allows updates", async () => {
    settings.editorSettings.autoConnectAfterCreateMode = "all";
    settings.editorSettings.deepLinkConnectionConfirmMode = "update";
    await mountDialog(savedConnection(), "dbx://connection/new?id=saved-production&host=new.example.test");
    await settle();
    expect(store.updateConnection).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(store.connect).toHaveBeenCalledOnce());
  });

  it("auto-saves a confirmed-by-setting deep link without connecting when auto-connect is off", async () => {
    settings.editorSettings.autoConnectAfterCreateMode = "off";
    settings.editorSettings.deepLinkConnectionConfirmMode = "all";
    await mountNewDialog(deepLinkUrl);
    await vi.waitFor(() => expect(store.addConnection).toHaveBeenCalledOnce());
    expect(store.connect).not.toHaveBeenCalled();
  });

  it("never auto-connects in off mode, not even for deep links", async () => {
    settings.editorSettings.autoConnectAfterCreateMode = "off";
    await mountNewDialog(deepLinkUrl);
    // 关闭时仍停在确认弹窗，不自动提交也不自动连接。
    expect(store.addConnection).not.toHaveBeenCalled();
    expect(saveButton(saveLabel())).toBeTruthy();
    await clickSave(saveLabel());
    expect(store.connect).not.toHaveBeenCalled();
  });

  it("connects a one-time bastion deep link immediately without waiting for confirmation", async () => {
    settings.editorSettings.autoConnectAfterCreateMode = "deepLink";
    settings.editorSettings.deepLinkConnectionConfirmMode = "always";
    store.connect.mockResolvedValue(undefined);
    await mountNewDialog(`${deepLinkUrl}&one_time=true`);
    await vi.waitFor(() => expect(store.addConnection).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(store.connect).toHaveBeenCalledOnce());
  });

  it("settles the connecting toast after a successful connection", async () => {
    settings.editorSettings.autoConnectAfterCreateMode = "all";
    settings.editorSettings.deepLinkConnectionConfirmMode = "all";
    const events = await mountWithConnectEvents(deepLinkUrl);
    await vi.waitFor(() => expect(events.connectStarted).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(events.connectSucceeded).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(events.connectSettled).toHaveBeenCalledOnce());
  });

  // 回归：save() 保存后立即关闭弹窗，ConnectionDialog 被 v-if 卸载，
  // Vue 会丢弃之后 emit 的 connectSettled；「正在连接」提示不能依赖该事件收起。
  it("dismisses the connecting toast even after the dialog unmounts before auto-connect settles", async () => {
    settings.editorSettings.autoConnectAfterCreateMode = "all";
    settings.editorSettings.deepLinkConnectionConfirmMode = "all";
    // 让连接保持 pending，确保弹窗先关闭/卸载，再让连接完成。
    let resolveConnect!: () => void;
    store.connect.mockReturnValue(
      new Promise<void>((resolve) => {
        resolveConnect = resolve;
      }),
    );

    const props = reactive({ open: true, prefillConfig: parseConnectionDeepLink(deepLinkUrl) });
    const container = document.createElement("div");
    document.body.append(container);
    const app = createApp(
      defineComponent({
        setup: () => () =>
          props.open
            ? h(ConnectionDialog, {
                ...props,
                "onUpdate:open": (value: boolean) => {
                  props.open = value;
                },
              })
            : null,
      }),
    );
    app.use(i18n);
    mountedApps.push(app);
    app.mount(container);
    await settle();

    await vi.waitFor(() => expect(store.connect).toHaveBeenCalledOnce());
    expect(toastEvents.showConnectingToast).toHaveBeenCalledOnce();

    // save() 在连接进行中关闭弹窗，组件随之卸载。
    props.open = false;
    await settle();

    resolveConnect();
    await settle();

    // 即便组件已卸载，也要从全局 toast 状态收起「正在连接」提示。
    expect(toastEvents.dismissConnectingToast).toHaveBeenCalledOnce();
  });

  it("settles the connecting toast even when a concurrent attempt cancels this one", async () => {
    settings.editorSettings.autoConnectAfterCreateMode = "all";
    settings.editorSettings.deepLinkConnectionConfirmMode = "all";
    // vi.mock 里把 CONNECTION_ATTEMPT_CANCELLED_MESSAGE 固定成 "cancelled"。
    store.connect.mockRejectedValue(new Error("cancelled"));
    const events = await mountWithConnectEvents(deepLinkUrl);
    await vi.waitFor(() => expect(events.connectSettled).toHaveBeenCalledOnce());
    expect(events.connectSucceeded).not.toHaveBeenCalled();
  });

  it("treats a connection link pasted into the dialog as a deep-link creation", async () => {
    settings.editorSettings.autoConnectAfterCreateMode = "deepLink";
    store.connect.mockResolvedValue(undefined);
    await mountManualConfigDialog();
    const parseButton = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.getAttribute("aria-label") === i18n.global.t("connection.parseConnectionUrl"));
    expect(parseButton).toBeTruthy();
    const urlInput = parseButton!.closest("div")?.querySelector("input");
    expect(urlInput).toBeTruthy();
    urlInput!.value = deepLinkUrl;
    urlInput!.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    parseButton!.click();
    await settle();
    expect(saveButton(saveAndConnectLabel())).toBeTruthy();
    await clickSave(saveAndConnectLabel());
    await vi.waitFor(() => expect(store.connect).toHaveBeenCalledOnce());
  });
});
