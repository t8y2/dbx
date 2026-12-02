// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ConnectionConfig, SshTunnelConfig, TransportLayerConfig } from "@/types/database";

const { store, settings, backend } = vi.hoisted(() => ({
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
    connections: [] as ConnectionConfig[],
  },
  settings: {
    editorSettings: { sidebarShowConnectionNotes: false, globalConnectTimeoutSecs: 10, globalQueryTimeoutSecs: 0 },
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
    listInstalledAgentsLocal: vi.fn(),
    listenAgentInstallProgress: vi.fn(),
  },
}));

vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => store, CONNECTION_ATTEMPT_CANCELLED_MESSAGE: "cancelled" }));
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
      (props, { slots }) =>
      () =>
        props.open ? h("section", slots.default?.()) : null,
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
        props.value === "transport" ? h("div", slots.default?.()) : null,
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

const USER = "deploy";
const BASTION_SUMMARY = `${USER}@bastion.internal:2222`;
const STALE_CREDENTIAL = "leftover";

function sshLayer(id: string, extras: Partial<SshTunnelConfig> = {}): TransportLayerConfig {
  return { type: "ssh", id, name: `Layer ${id}`, host: `${id}.example.com`, port: 22, user: "root", enabled: true, ...extras };
}

function tunnelled(layers: TransportLayerConfig[], overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return { id: "pg-1", name: "Postgres", db_type: "postgres", driver_profile: "postgres", driver_label: "PostgreSQL", host: "db.internal", port: 5432, username: "app", password: "secret", database: "app", save_password: true, transport_layers: layers, ...overrides };
}

async function settle() {
  for (let i = 0; i < 8; i++) await nextTick();
}

async function mountDialog(config: ConnectionConfig) {
  const props = reactive({ open: true, editConfig: config });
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
}

async function save() {
  [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save")!.click();
  await settle();
}

function savedLayers(): TransportLayerConfig[] {
  expect(store.updateConnection).toHaveBeenCalledTimes(1);
  return store.updateConnection.mock.calls[0][0].transport_layers;
}

beforeEach(() => {
  vi.clearAllMocks();
  i18n.global.locale.value = "en";
  store.connections = [];
  for (const fn of Object.values(backend)) fn.mockResolvedValue([]);
  backend.listenAgentInstallProgress.mockResolvedValue(() => {});
  store.updateConnection.mockResolvedValue(undefined);
  store.addConnection.mockResolvedValue(undefined);
});

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.innerHTML = "";
});

describe("ConnectionDialog SSH jump host connection", () => {
  function bastion(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
    return {
      id: "bastion-conn",
      name: "Bastion",
      db_type: "plugin",
      plugin_id: "io.dbx.ssh",
      plugin_connection_type: "ssh",
      host: "bastion.internal",
      port: 2222,
      username: USER,
      password: "s3cret",
      external_config: { protocol: "ssh", authentication: "password" },
      ...overrides,
    } as ConnectionConfig;
  }

  function sourceLayer(id: string, connectionId: string): TransportLayerConfig {
    return sshLayer(id, { host: "", user: "", source_connection_id: connectionId });
  }

  it("shows inline hop fields when the layer has no saved connection", async () => {
    await mountDialog(tunnelled([sshLayer("layer-1")]));

    expect(document.querySelector("#ssh-config-host-aliases")).not.toBeNull();
  });

  it("replaces the inline hop fields with the saved connection summary", async () => {
    store.connections = [bastion()];
    await mountDialog(tunnelled([sourceLayer("layer-1", "bastion-conn")]));

    expect(document.querySelector("#ssh-config-host-aliases")).toBeNull();
    expect(document.body.textContent).toContain("Bastion");
    expect(document.body.textContent).toContain(BASTION_SUMMARY);
  });

  it("keeps the reference on save and drops stale inline credentials", async () => {
    store.connections = [bastion()];
    await mountDialog(tunnelled([sshLayer("layer-1", { host: "", user: "", password: STALE_CREDENTIAL, source_connection_id: "bastion-conn" })]));

    await save();

    expect(savedLayers()[0]).toMatchObject({ source_connection_id: "bastion-conn", password: "", key_passphrase: "" });
  });

  it("refuses to save when the referenced connection was deleted", async () => {
    store.connections = [];
    await mountDialog(tunnelled([sourceLayer("layer-1", "bastion-conn")]));

    await save();

    expect(store.updateConnection).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("no longer exists");
  });

  it("keeps a fixed local port on a saved-connection layer", async () => {
    store.connections = [bastion()];
    await mountDialog(tunnelled([sourceLayer("layer-1", "bastion-conn")]));

    const label = [...document.querySelectorAll("label")].find((element) => element.textContent?.trim() === "Local Port");
    const input = label?.parentElement?.querySelector("input") as HTMLInputElement | null;
    expect(input, "a saved-connection layer still exposes its fixed local port").toBeTruthy();
    input!.value = "4060";
    input!.dispatchEvent(new Event("input"));
    await settle();

    await save();

    expect(savedLayers()[0]).toMatchObject({ source_connection_id: "bastion-conn", local_port: 4060 });
  });

  it("refuses to save a connection that references itself", async () => {
    store.connections = [bastion({ id: "pg-1" })];
    await mountDialog(tunnelled([sourceLayer("layer-1", "pg-1")]));

    await save();

    expect(store.updateConnection).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("cannot use itself");
  });

  it("refuses to save a reference the tunnel dialer cannot reuse", async () => {
    store.connections = [
      bastion({
        external_config: { protocol: "ssh", authentication: "password", password_source: "command" },
      }),
    ];
    await mountDialog(tunnelled([sourceLayer("layer-1", "bastion-conn")]));

    await save();

    expect(store.updateConnection).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("local command");
  });
});
