// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ConnectionConfig } from "@/types/database";

const { store, settings, backend, expiredPasswordPrompt } = vi.hoisted(() => ({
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
    changeExpiredPassword: vi.fn(),
    connectionParameters: vi.fn(),
    jdbcPluginStatus: vi.fn(),
    listDatabases: vi.fn(),
    listPlugins: vi.fn(),
    listJdbcDrivers: vi.fn(),
    listJdbcMavenBundles: vi.fn(),
    listJdbcLocalBundles: vi.fn(),
    listSshConfigHosts: vi.fn(),
    listInstalledAgentsLocal: vi.fn(),
    listenAgentInstallProgress: vi.fn(),
  },
  expiredPasswordPrompt: {
    requestPasswordReset: vi.fn(),
  },
}));

vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => store, CONNECTION_ATTEMPT_CANCELLED_MESSAGE: "cancelled" }));
vi.mock("@/stores/settingsStore", async (original) => ({ ...(await original<typeof import("@/stores/settingsStore")>()), useSettingsStore: () => settings }));
vi.mock("@/stores/tunnelProfileStore", () => ({ useTunnelProfileStore: () => ({ profiles: [], profileById: () => undefined, init: vi.fn() }) }));
vi.mock("@/stores/expiredPasswordPromptStore", () => ({ useExpiredPasswordPromptStore: () => expiredPasswordPrompt }));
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

const EXPIRED_ERROR = "MySQL connection failed: Server error: `ERROR 1862 (HY000): Your password has expired. To log in you must change it using a client that supports expired passwords.'";
const ORACLE_EXPIRED_ERROR = "Oracle connection failed: ORA-28001: the password has expired";

function savedMysqlConnection(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: "mysql-1",
    name: "Primary MySQL",
    db_type: "mysql",
    driver_profile: "mysql",
    driver_label: "MySQL",
    host: "127.0.0.1",
    port: 3306,
    username: "alice",
    password: "alice-original-password",
    database: "app",
    save_password: true,
    ...overrides,
  };
}

async function settle() {
  for (let i = 0; i < 6; i++) {
    await nextTick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function mountEditDialog(config: ConnectionConfig) {
  const props = reactive({ open: true, editConfig: config });
  store.getConfig.mockImplementation((id: string) => (id === config.id ? config : undefined));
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

function findInputByLabel(labelText: string): HTMLInputElement {
  const labels = Array.from(document.querySelectorAll("label"));
  const label = labels.find((el) => el.textContent?.trim() === labelText);
  if (!label) throw new Error(`Label not found: ${labelText}`);
  const row = label.closest("div");
  const input = row?.querySelector("input");
  if (!input) throw new Error(`Input not found for label: ${labelText}`);
  return input as HTMLInputElement;
}

function setInputValue(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function findButtonByText(text: string): HTMLButtonElement {
  const button = Array.from(document.querySelectorAll("button")).find((el) => el.textContent?.trim() === text);
  if (!button) throw new Error(`Button not found: ${text}`);
  return button as HTMLButtonElement;
}

beforeEach(() => {
  vi.clearAllMocks();
  i18n.global.locale.value = "en";
  for (const fn of Object.values(backend)) fn.mockResolvedValue([]);
  backend.listInstalledAgentsLocal.mockResolvedValue([{ db_type: "oracle", installed: true }]);
  backend.listenAgentInstallProgress.mockResolvedValue(() => {});
  backend.changeExpiredPassword.mockResolvedValue(undefined);
  backend.connectionParameters.mockResolvedValue(null);
  backend.jdbcPluginStatus.mockResolvedValue(null);
  store.updateConnection.mockResolvedValue(undefined);
  store.addConnection.mockResolvedValue(undefined);
});

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.innerHTML = "";
});

describe("ConnectionDialog expired MySQL password sync target guard", () => {
  it("does not overwrite saved connection password when target user changes and edit is cancelled", async () => {
    const saved = savedMysqlConnection();
    const dialogState = await mountEditDialog(saved);

    setInputValue(findInputByLabel(i18n.global.t("connection.user")), "bob");
    await settle();

    backend.testConnectionWithInfo.mockRejectedValueOnce(new Error(EXPIRED_ERROR)).mockResolvedValueOnce({ message: "Connection successful" });
    expiredPasswordPrompt.requestPasswordReset.mockImplementationOnce(async (req: { onSubmit: (pw: string) => Promise<void> }) => {
      await req.onSubmit("bob-new-password");
      return { newPassword: "bob-new-password", updateSavedPassword: true };
    });

    findButtonByText(i18n.global.t("connection.test")).click();
    await settle();

    expect(backend.changeExpiredPassword).toHaveBeenCalledTimes(1);
    expect(backend.changeExpiredPassword).toHaveBeenCalledWith(expect.objectContaining({ host: "127.0.0.1", username: "bob" }), "bob-new-password");
    expect(backend.testConnectionWithInfo).toHaveBeenCalledTimes(2);
    expect(backend.testConnectionWithInfo.mock.calls[1][0]).toMatchObject({ username: "bob", password: "bob-new-password" });
    expect(store.updateConnection).not.toHaveBeenCalled();

    // Cancel editing without saving: original saved connection must stay untouched.
    document.querySelector<HTMLButtonElement>('[data-testid="dismiss-dialog"]')!.click();
    await settle();

    expect(dialogState.open).toBe(false);
    expect(store.updateConnection).not.toHaveBeenCalled();
    expect(saved.password).toBe("alice-original-password");
  });

  it("keeps new password in the draft when host changes and persists it only on explicit save", async () => {
    const saved = savedMysqlConnection();
    await mountEditDialog(saved);

    setInputValue(findInputByLabel(i18n.global.t("connection.host")), "10.0.0.2");
    await settle();

    backend.testConnectionWithInfo.mockRejectedValueOnce(new Error(EXPIRED_ERROR)).mockResolvedValueOnce({ message: "Connection successful" });
    expiredPasswordPrompt.requestPasswordReset.mockImplementationOnce(async (req: { onSubmit: (pw: string) => Promise<void> }) => {
      await req.onSubmit("other-host-new-password");
      return { newPassword: "other-host-new-password", updateSavedPassword: true };
    });

    findButtonByText(i18n.global.t("connection.test")).click();
    await settle();

    expect(store.updateConnection).not.toHaveBeenCalled();

    // Explicitly saving persists the modified target along with the reset password.
    findButtonByText(i18n.global.t("connection.save")).click();
    await settle();

    expect(store.updateConnection).toHaveBeenCalledTimes(1);
    expect(store.updateConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "mysql-1",
        host: "10.0.0.2",
        username: "alice",
        password: "other-host-new-password",
        save_password: true,
      }),
    );
  });

  it("syncs saved connection password immediately when the tested draft targets the same account", async () => {
    const saved = savedMysqlConnection();
    await mountEditDialog(saved);

    backend.testConnectionWithInfo.mockRejectedValueOnce(new Error(EXPIRED_ERROR)).mockResolvedValueOnce({ message: "Connection successful" });
    expiredPasswordPrompt.requestPasswordReset.mockImplementationOnce(async (req: { onSubmit: (pw: string) => Promise<void> }) => {
      await req.onSubmit("alice-new-password");
      return { newPassword: "alice-new-password", updateSavedPassword: true };
    });

    findButtonByText(i18n.global.t("connection.test")).click();
    await settle();

    expect(store.updateConnection).toHaveBeenCalledTimes(1);
    expect(store.updateConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "mysql-1",
        host: "127.0.0.1",
        port: 3306,
        username: "alice",
        password: "alice-new-password",
        save_password: true,
      }),
    );
  });

  it("does not overwrite saved Oracle connection password when service name changes and edit is cancelled", async () => {
    const savedOracle: ConnectionConfig = {
      id: "oracle-1",
      name: "Primary Oracle",
      db_type: "oracle",
      driver_profile: "oracle",
      driver_label: "Oracle",
      host: "127.0.0.1",
      port: 1521,
      username: "app_user",
      password: "ora-original-password",
      database: "FREEPDB1",
      oracle_connection_type: "service_name",
      save_password: true,
    };
    const dialogState = await mountEditDialog(savedOracle);

    setInputValue(findInputByLabel(i18n.global.t("connection.serviceName")), "ORCLPDB1");
    await settle();

    backend.testConnectionWithInfo.mockRejectedValueOnce(new Error(ORACLE_EXPIRED_ERROR)).mockResolvedValueOnce({ message: "Connection successful" });
    expiredPasswordPrompt.requestPasswordReset.mockImplementationOnce(async (req: { onSubmit: (pw: string) => Promise<void> }) => {
      await req.onSubmit("orclpdb1-new-password");
      return { newPassword: "orclpdb1-new-password", updateSavedPassword: true };
    });

    findButtonByText(i18n.global.t("connection.test")).click();
    await settle();

    expect(backend.changeExpiredPassword).toHaveBeenCalledTimes(1);
    expect(backend.changeExpiredPassword).toHaveBeenCalledWith(expect.objectContaining({ db_type: "oracle", database: "ORCLPDB1", username: "app_user" }), "orclpdb1-new-password");
    expect(store.updateConnection).not.toHaveBeenCalled();

    document.querySelector<HTMLButtonElement>('[data-testid="dismiss-dialog"]')!.click();
    await settle();

    expect(dialogState.open).toBe(false);
    expect(store.updateConnection).not.toHaveBeenCalled();
    expect(savedOracle.password).toBe("ora-original-password");
  });
});
