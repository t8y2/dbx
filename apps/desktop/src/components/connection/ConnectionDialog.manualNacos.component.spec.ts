// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ConnectionConfig } from "@/types/database";
import type { NacosAdminConfig } from "@/types/nacos";
import { parseConnectionDeepLinkUpdate } from "@/lib/connection/connectionDeepLink";

const visibleTab = vi.hoisted(() => ({ value: "connection" }));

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
    editorSettings: { sidebarShowConnectionNotes: false, globalConnectTimeoutSecs: 10, globalQueryTimeoutSecs: 0, connectTimeoutInheritConnectionIds: [], queryTimeoutInheritConnectionIds: [], deepLinkConnectionConfirmMode: "always" as "always" | "create" | "update" | "all" },
    rememberedDatabaseForConnection: vi.fn(() => ""),
    initEditorSettings: vi.fn().mockResolvedValue(undefined),
    persistEditorSettings: vi.fn(),
    updateEditorSettings: vi.fn(),
    updateEditorSettingsAndPersist: vi.fn(),
  },
  backend: {
    connectDb: vi.fn(),
    disconnectDb: vi.fn(),
    nacosListNamespaces: vi.fn(),
    nacosSidebarSnapshot: vi.fn(),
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
  const { defineComponent, h, inject, provide } = await import("vue");
  const scopeKey = Symbol("tabs");
  const Tabs = defineComponent({
    props: ["modelValue"],
    emits: ["update:modelValue"],
    setup(props, { slots, emit }) {
      const namespacePicker = props.modelValue === "automatic" || props.modelValue === "manual";
      provide(scopeKey, {
        current: () => (namespacePicker ? props.modelValue : visibleTab.value),
        select: (value: string) => emit("update:modelValue", value),
      });
      return () => h("div", slots.default?.());
    },
  });
  const pass = defineComponent({
    setup:
      (_props, { slots }) =>
      () =>
        h("div", slots.default?.()),
  });
  const TabsContent = defineComponent({
    props: ["value"],
    setup(props, { slots }) {
      const scope = inject<{ current: () => string }>(scopeKey)!;
      return () => (props.value === scope.current() ? h("div", slots.default?.()) : null);
    },
  });
  const TabsTrigger = defineComponent({
    props: ["value"],
    setup(props, { slots, attrs }) {
      const scope = inject<{ select: (value: string) => void }>(scopeKey)!;
      return () => h("button", { ...attrs, onClick: [() => scope.select(props.value), attrs.onClick] }, slots.default?.());
    },
  });
  return { Tabs, TabsContent, TabsList: pass, TabsTrigger };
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

async function mountDialog(config: ConnectionConfig, url = "", initiallyOpen = true) {
  const props = reactive({ open: initiallyOpen, editConfig: config, updatePrefill: url ? parseConnectionDeepLinkUpdate(url) : null });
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

beforeEach(() => {
  vi.clearAllMocks();
  actualStoreHolder.value = null;
  visibleTab.value = "connection";
  i18n.global.locale.value = "en";
  settings.editorSettings.deepLinkConnectionConfirmMode = "always";
  for (const fn of Object.values(backend)) fn.mockResolvedValue([]);
  backend.listenAgentInstallProgress.mockResolvedValue(() => {});
  store.updateConnection.mockResolvedValue(undefined);
  store.addConnection.mockResolvedValue(undefined);
});

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.innerHTML = "";
  (actualStoreHolder.value as { $dispose?: () => void } | null)?.$dispose?.();
  actualStoreHolder.value = null;
});

describe("ConnectionDialog manual Nacos namespace discovery", () => {
  const nacosConnection = () =>
    savedConnection({
      db_type: "nacos",
      driver_profile: "nacos",
      driver_label: "Nacos",
      port: 8848,
      username: "",
      password: "",
      external_config: { implementation: "nacos", versionMode: "v2", serverAddr: "http://nacos.example.test:8848", contextPath: "/nacos", auth: { kind: "none" } },
    });

  it("allows adding namespace IDs without credentials after directory detection fails", async () => {
    backend.connectDb.mockRejectedValue(new Error("NACOS_ERROR[apiVersionMismatch]: /v1/console/namespaces returned 404"));
    await mountDialog(nacosConnection(), "");
    const picker = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === i18n.global.t("nacos.nacosVisibleNamespacesTitle"));
    expect(picker).toBeTruthy();
    picker!.click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("404"));
    const manual = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === i18n.global.t("nacos.nacosNamespaceAccessManual"));
    expect(manual).toBeTruthy();
    manual!.click();
    await settle();
    const input = document.querySelector<HTMLTextAreaElement>("textarea[data-nacos-managed-namespaces]");
    expect(input).toBeTruthy();
    input!.value = " prod, prod\npre ";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    const callsBeforeSave = backend.connectDb.mock.calls.length;
    const innerSave = [...document.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.textContent?.trim() === "Save").slice(-1)[0]!;
    expect(innerSave.disabled).toBe(false);
    innerSave.click();
    await settle();
    expect(backend.connectDb).toHaveBeenCalledTimes(callsBeforeSave);
    expect(document.body.textContent).not.toContain("404");
    const outerSave = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Save")!;
    outerSave.click();
    await vi.waitFor(() => expect(store.updateConnection).toHaveBeenCalledOnce());
    expect(store.updateConnection.mock.calls[0][0]).toMatchObject({
      visible_databases: ["prod", "pre"],
      external_config: { namespaceDiscovery: "manual", managedNamespaces: ["prod", "pre"], auth: { kind: "none" } },
    });
  });

  it("reopens a saved manual scope without making a directory connection", async () => {
    const config = nacosConnection();
    config.external_config = { ...(config.external_config as NacosAdminConfig), namespaceDiscovery: "manual", managedNamespaces: ["prod"] };
    config.visible_databases = ["prod"];
    await mountDialog(config, "");
    const picker = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === i18n.global.t("nacos.nacosVisibleNamespacesTitle"))!;
    picker.click();
    await settle();
    expect(document.querySelector<HTMLTextAreaElement>("textarea[data-nacos-managed-namespaces]")?.value).toBe("prod");
    expect(backend.connectDb).not.toHaveBeenCalled();
  });

  it("runs fresh automatic discovery without mutating the saved manual scope until save", async () => {
    const config = nacosConnection();
    config.external_config = { ...(config.external_config as NacosAdminConfig), namespaceDiscovery: "manual", managedNamespaces: ["prod"] };
    config.visible_databases = ["prod"];
    const fresh = [{ namespace: "pre", namespaceShowName: "Preview" }];
    backend.nacosListNamespaces.mockResolvedValue(fresh);
    backend.nacosSidebarSnapshot.mockResolvedValue({ namespaces: fresh });
    await mountDialog(config, "");
    const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.textContent?.trim() === label).slice(-1)[0]!;
    button(i18n.global.t("nacos.nacosVisibleNamespacesTitle")).click();
    await settle();
    button(i18n.global.t("nacos.nacosNamespaceAccessAutomatic")).click();
    await vi.waitFor(() => expect(backend.nacosListNamespaces).toHaveBeenCalledOnce());
    expect(backend.connectDb.mock.calls[0][0]).toMatchObject({
      external_config: { namespaceDiscovery: "automatic", managedNamespaces: undefined },
      visible_databases: undefined,
      one_time: true,
    });
    await vi.waitFor(() => expect(backend.disconnectDb).toHaveBeenCalledOnce());
    button(i18n.global.t("dangerDialog.cancel")).click();
    await settle();
    button("Save").click();
    await vi.waitFor(() => expect(store.updateConnection).toHaveBeenCalledOnce());
    expect(store.updateConnection.mock.calls[0][0]).toMatchObject({
      visible_databases: ["prod"],
      external_config: { namespaceDiscovery: "manual", managedNamespaces: ["prod"] },
    });
  });

  it.each(["pre", ""])("preserves the saved scope after canceling draft %j and saving the connection", async (draft) => {
    const config = nacosConnection();
    config.external_config = { ...(config.external_config as NacosAdminConfig), namespaceDiscovery: "manual", managedNamespaces: ["prod"] };
    config.visible_databases = ["prod"];
    await mountDialog(config, "");
    const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.textContent?.trim() === label).slice(-1)[0]!;
    button(i18n.global.t("nacos.nacosVisibleNamespacesTitle")).click();
    await settle();
    const input = document.querySelector<HTMLTextAreaElement>("textarea[data-nacos-managed-namespaces]")!;
    input.value = draft;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    button(i18n.global.t("dangerDialog.cancel")).click();
    await settle();
    button("Save").click();
    await vi.waitFor(() => expect(store.updateConnection).toHaveBeenCalledOnce());
    expect(store.updateConnection.mock.calls[0][0]).toMatchObject({
      visible_databases: ["prod"],
      external_config: { namespaceDiscovery: "manual", managedNamespaces: ["prod"] },
    });
    expect(backend.connectDb).not.toHaveBeenCalled();
  });

  it.each(["pre", ""])("restores the committed scope when reopening after canceling draft %j", async (draft) => {
    const config = nacosConnection();
    config.external_config = { ...(config.external_config as NacosAdminConfig), namespaceDiscovery: "manual", managedNamespaces: ["prod"] };
    config.visible_databases = ["prod"];
    await mountDialog(config, "");
    const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.textContent?.trim() === label).slice(-1)[0]!;
    button(i18n.global.t("nacos.nacosVisibleNamespacesTitle")).click();
    await settle();
    const input = document.querySelector<HTMLTextAreaElement>("textarea[data-nacos-managed-namespaces]")!;
    input.value = draft;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    button(i18n.global.t("dangerDialog.cancel")).click();
    await settle();
    button(i18n.global.t("nacos.nacosVisibleNamespacesTitle")).click();
    await settle();
    expect(document.querySelector<HTMLTextAreaElement>("textarea[data-nacos-managed-namespaces]")?.value).toBe("prod");
    expect(backend.connectDb).not.toHaveBeenCalled();
  });
});
