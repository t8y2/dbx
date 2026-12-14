// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ConnectionConfig } from "@/types/database";

const { store, settings, backend, tabState } = vi.hoisted(() => ({
  tabState: { active: "connection" },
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
        props.value === tabState.active ? h("div", slots.default?.()) : null,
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

function db2Connection(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: "db2-conn",
    name: "DB2 connection",
    db_type: "db2",
    driver_profile: "db2",
    driver_label: "IBM DB2",
    host: "db2.example.test",
    port: 50000,
    username: "db2inst1",
    password: "secret",
    save_password: true,
    ...overrides,
  } as ConnectionConfig;
}

async function settle() {
  for (let i = 0; i < 8; i++) await nextTick();
}

async function mountDialog(config: ConnectionConfig, initialTab?: "advanced" | "tls") {
  tabState.active = initialTab ?? "connection";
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

function buttonByText(text: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === text);
}

function buttonNamed(name: string): HTMLButtonElement {
  const button = buttonByText(name);
  expect(button, `Expected button ${name}`).toBeTruthy();
  return button!;
}

beforeEach(() => {
  vi.clearAllMocks();
  i18n.global.locale.value = "en";
  for (const fn of Object.values(backend)) fn.mockResolvedValue([]);
  // DB2 is a managed agent driver, so save() blocks on an install prompt unless
  // the driver reports as installed. Without this the dialog waits for an
  // install that never happens and updateConnection is never called.
  backend.listInstalledAgentsLocal.mockResolvedValue([{ db_type: "db2", installed: true }]);
  backend.listenAgentInstallProgress.mockResolvedValue(() => {});
  store.updateConnection.mockResolvedValue(undefined);
  store.addConnection.mockResolvedValue(undefined);
});

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.innerHTML = "";
});

describe("DB2 platform switcher", () => {
  it("shows both platforms and marks LUW selected for a plain DB2 connection", async () => {
    await mountDialog(db2Connection());

    const luw = buttonByText("LUW");
    const zos = buttonByText("z/OS");
    expect(luw).toBeTruthy();
    expect(zos).toBeTruthy();
    expect(luw!.getAttribute("aria-pressed")).toBe("true");
    expect(zos!.getAttribute("aria-pressed")).toBe("false");
  });

  it("marks z/OS selected when reopening a saved z/OS connection", async () => {
    await mountDialog(db2Connection({ driver_profile: "db2-zos", driver_label: "IBM DB2 z/OS" }));

    expect(buttonByText("z/OS")!.getAttribute("aria-pressed")).toBe("true");
    expect(buttonByText("LUW")!.getAttribute("aria-pressed")).toBe("false");
  });

  it("saves the z/OS profile and label after switching platform", async () => {
    await mountDialog(db2Connection());

    buttonNamed("z/OS").click();
    await settle();
    buttonNamed("Save").click();
    await settle();

    const saved = store.updateConnection.mock.calls[0]?.[0];
    expect(saved).toMatchObject({ db_type: "db2", driver_profile: "db2-zos", driver_label: "IBM DB2 z/OS" });
  });

  it("switches back to LUW and restores the LUW label", async () => {
    await mountDialog(db2Connection({ driver_profile: "db2-zos", driver_label: "IBM DB2 z/OS" }));

    buttonNamed("LUW").click();
    await settle();
    buttonNamed("Save").click();
    await settle();

    const saved = store.updateConnection.mock.calls[0]?.[0];
    expect(saved).toMatchObject({ db_type: "db2", driver_profile: "db2", driver_label: "IBM DB2" });
  });

  it("keeps the z/OS profile on save when the switcher was never touched", async () => {
    // Guards against the save path silently normalising an untouched z/OS
    // connection back to LUW.
    await mountDialog(db2Connection({ driver_profile: "db2-zos", driver_label: "IBM DB2 z/OS" }));

    buttonNamed("Save").click();
    await settle();

    const saved = store.updateConnection.mock.calls[0]?.[0];
    expect(saved).toMatchObject({ driver_profile: "db2-zos", driver_label: "IBM DB2 z/OS" });
  });

  it("defaults a connection saved without any driver profile to LUW", async () => {
    await mountDialog(db2Connection({ driver_profile: undefined, driver_label: undefined }));

    expect(buttonByText("LUW")!.getAttribute("aria-pressed")).toBe("true");
    buttonNamed("Save").click();
    await settle();

    const saved = store.updateConnection.mock.calls[0]?.[0];
    expect(saved).toMatchObject({ driver_profile: "db2", driver_label: "IBM DB2" });
  });

  it("renders the SSL toggle only once on the TLS tab", async () => {
    // DB2 is in tlsCapableDatabaseTypes, so the tab already renders the generic
    // checkbox; the DB2 block must not add a second one bound to the same field.
    await mountDialog(db2Connection(), "tls");

    const label = i18n.global.t("connection.sslEnable");
    const toggles = [...document.querySelectorAll("label")].filter((node) => node.textContent?.trim() === label);
    expect(toggles, `expected exactly one "${label}" toggle`).toHaveLength(1);
  });

  it("keeps the DB2 card findable by its z/OS and short aliases in the picker", async () => {
    // The z/OS entry lost its `category` so it no longer gets its own picker
    // card; the aliases are what keep it searchable.
    await mountDialog(db2Connection());

    // The picker only renders on the select step, so step back to it through
    // the type button the way a user would.
    const typeButton = [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("IBM DB2"));
    expect(typeButton, "expected the connection type button").toBeTruthy();
    typeButton!.click();
    await settle();

    const search = document.querySelector<HTMLInputElement>("input[data-connection-db-search]");
    expect(search, "expected the database picker search box").toBeTruthy();

    for (const keyword of ["z/OS", "db2-zos", "db"]) {
      search!.value = keyword;
      search!.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();
      const card = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "DB2");
      expect(card, `expected DB2 to match keyword ${keyword}`).toBeTruthy();
    }
  });
});
