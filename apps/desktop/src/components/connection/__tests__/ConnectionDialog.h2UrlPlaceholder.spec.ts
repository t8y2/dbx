// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ConnectionConfig } from "@/types/database";

const visibleTab = vi.hoisted(() => ({ value: "connection" }));

const { store, settings, backend, platformState } = vi.hoisted(() => ({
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
    listInstalledAgentsLocal: vi.fn(),
    listenAgentInstallProgress: vi.fn(),
  },
  platformState: { windows: true },
}));

vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => store }));
vi.mock("@/stores/settingsStore", async (original) => ({ ...(await original<typeof import("@/stores/settingsStore")>()), useSettingsStore: () => settings }));
vi.mock("@/stores/tunnelProfileStore", () => ({ useTunnelProfileStore: () => ({ profiles: [], profileById: () => undefined, init: vi.fn() }) }));
vi.mock("@/lib/backend/api", async (original) => ({ ...(await original<typeof import("@/lib/backend/api")>()), ...backend }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
vi.mock("@/lib/backend/platform", async (original) => ({
  ...(await original<typeof import("@/lib/backend/platform")>()),
  isWindows: () => platformState.windows,
}));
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

function h2Connection(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: "h2-conn",
    name: "H2 connection",
    db_type: "h2",
    driver_profile: "h2",
    driver_label: "H2",
    host: "/data/sample.mv.db",
    port: 0,
    username: "sa",
    password: "",
    database: "sample",
    save_password: true,
    ...overrides,
  } as ConnectionConfig;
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
  return props;
}

function buttonByText(text: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === text);
}

function urlInput(): HTMLInputElement | undefined {
  return [...document.querySelectorAll("input")].find((input) => input.getAttribute("placeholder")?.includes("jdbc:h2:"));
}

beforeEach(() => {
  vi.clearAllMocks();
  platformState.windows = true;
  i18n.global.locale.value = "en";
  for (const fn of Object.values(backend)) fn.mockResolvedValue([]);
  backend.listenAgentInstallProgress.mockResolvedValue(() => {});
});

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.innerHTML = "";
});

describe("ConnectionDialog H2 URL placeholder", () => {
  it("renders file mode placeholder by default and switches to TCP mode placeholder", async () => {
    await mountDialog(h2Connection());

    const input = urlInput();
    expect(input).toBeDefined();
    expect(input?.getAttribute("placeholder")).toBe("jdbc:h2:file:/path/to/database");

    const tcpButton = buttonByText("TCP");
    expect(tcpButton).toBeDefined();
    tcpButton?.click();
    await settle();

    expect(input?.getAttribute("placeholder")).toBe("jdbc:h2:tcp://host:9092/database");

    const fileButton = buttonByText("File");
    expect(fileButton).toBeDefined();
    fileButton?.click();
    await settle();

    expect(input?.getAttribute("placeholder")).toBe("jdbc:h2:file:/path/to/database");
  });

  it("keeps H2 file URL options when testing and saving an edited path", async () => {
    const options = "MODE=MySQL;DATABASE_TO_LOWER=TRUE;NON_KEYWORDS=AUTHORIZATION";
    backend.listInstalledAgentsLocal.mockResolvedValue([{ db_type: "h2", installed: true }]);
    backend.testConnectionWithInfo.mockResolvedValue({ message: "Connected" });
    await mountDialog(h2Connection({ connection_string: `jdbc:h2:file:/data/sample;${options}` }));

    const pathInput = [...document.querySelectorAll("input")].find((input) => input.value === "/data/sample");
    if (!pathInput) throw new Error("H2 file path input was not rendered");
    pathInput.value = "/data/renamed.mv.db";
    pathInput.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();

    const expected = expect.objectContaining({
      id: "h2-conn",
      host: "/data/renamed.mv.db",
      port: 0,
      connection_string: `jdbc:h2:file:/data/renamed;AUTO_SERVER=TRUE;${options}`,
    });
    const testButton = buttonByText("Test");
    expect(testButton).toBeDefined();
    testButton?.click();
    await vi.waitFor(() => expect(backend.testConnectionWithInfo).toHaveBeenCalledTimes(1));
    expect(backend.testConnectionWithInfo).toHaveBeenCalledWith(expected);

    const saveButton = buttonByText("Save");
    expect(saveButton).toBeDefined();
    saveButton?.click();
    await vi.waitFor(() => expect(store.updateConnection).toHaveBeenCalledWith(expected, expect.objectContaining({ expectedFingerprint: expect.any(String) })));
  });
});
