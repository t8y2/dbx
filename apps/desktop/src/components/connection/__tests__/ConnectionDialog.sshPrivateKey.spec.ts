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

function sshLayer(extras: Partial<SshTunnelConfig> = {}): TransportLayerConfig {
  return {
    type: "ssh",
    id: "ssh-1",
    name: "Bastion",
    host: "bastion.example.com",
    port: 22,
    user: "deploy",
    enabled: true,
    auth_method: "key",
    key_path: "~/.ssh/id_rsa",
    ...extras,
  };
}

function tunnelledConnection(layer: TransportLayerConfig): ConnectionConfig {
  return {
    id: "pg-ssh-inline",
    name: "Postgres via SSH",
    db_type: "postgres",
    driver_profile: "postgres",
    driver_label: "PostgreSQL",
    host: "db.internal",
    port: 5432,
    username: "app",
    password: "db-password",
    database: "app",
    save_password: true,
    transport_layers: [layer],
  };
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
  return container;
}

function clickSaveButton(container: HTMLElement) {
  const saveLabel = i18n.global.t("connection.save");
  const button = Array.from(container.querySelectorAll("button")).find((el) => el.textContent?.trim() === saveLabel);
  if (!button) throw new Error(`Save button "${saveLabel}" not found`);
  button.click();
}

beforeEach(() => {
  store.updateConnection.mockReset().mockResolvedValue(undefined);
  store.addConnection.mockReset().mockResolvedValue(undefined);
  store.stopEditing.mockReset();
  backend.listPlugins.mockResolvedValue([]);
  backend.listJdbcDrivers.mockResolvedValue([]);
  backend.listJdbcMavenBundles.mockResolvedValue([]);
  backend.listJdbcLocalBundles.mockResolvedValue([]);
  backend.listSshConfigHosts.mockResolvedValue([]);
  backend.listInstalledAgentsLocal.mockResolvedValue([]);
  backend.listenAgentInstallProgress.mockResolvedValue(() => {});
});

afterEach(() => {
  while (mountedApps.length) mountedApps.pop()!.unmount();
  document.body.innerHTML = "";
});

describe("ConnectionDialog inline SSH private key", () => {
  it("switches from Key File to Paste Key, clears key_path, sanitizes invisible chars, and saves private_key", async () => {
    const container = await mountDialog(tunnelledConnection(sshLayer({ key_path: "~/.ssh/id_rsa", private_key: "" })));

    const fileBtn = container.querySelector<HTMLButtonElement>('[data-ssh-key-source="file"]')!;
    const inlineBtn = container.querySelector<HTMLButtonElement>('[data-ssh-key-source="inline"]')!;
    expect(fileBtn.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector("[data-password-textarea]")).toBeNull();

    inlineBtn.click();
    await settle();
    expect(inlineBtn.getAttribute("aria-pressed")).toBe("true");

    const textarea = container.querySelector<HTMLTextAreaElement>("[data-password-textarea]")!;
    expect(textarea).not.toBeNull();
    textarea.value = "\uFEFF-----BEGIN OPENSSH PRIVATE KEY-----\nPASTE\u200B-BODY\n-----END OPENSSH PRIVATE KEY-----";
    textarea.dispatchEvent(new Event("input"));
    await settle();

    clickSaveButton(container);
    await settle();

    expect(store.updateConnection).toHaveBeenCalledTimes(1);
    const saved = store.updateConnection.mock.calls[0][0] as ConnectionConfig;
    const savedSsh = saved.transport_layers?.[0];
    expect(savedSsh?.type).toBe("ssh");
    if (savedSsh?.type === "ssh") {
      expect(savedSsh.key_path).toBe("");
      expect(savedSsh.private_key).toBe("-----BEGIN OPENSSH PRIVATE KEY-----\nPASTE-BODY\n-----END OPENSSH PRIVATE KEY-----");
    }
  });

  it("opens redacted saved inline key in inline mode, preserves it when untouched, and clears it when switching back to Key File", async () => {
    const savedRef = "__DBX_SAVED_CREDENTIAL__:mock-ref";
    const container = await mountDialog(tunnelledConnection(sshLayer({ key_path: "", private_key: savedRef })));

    const inlineBtn = container.querySelector<HTMLButtonElement>('[data-ssh-key-source="inline"]')!;
    expect(inlineBtn.getAttribute("aria-pressed")).toBe("true");

    const textarea = container.querySelector<HTMLTextAreaElement>("[data-password-textarea]")!;
    expect(textarea.value).toBe("");
    expect(textarea.placeholder).toBe(i18n.global.t("connection.sshPrivateKeySavedPlaceholder"));

    // Saving untouched preserves the redacted reference for backend restoration.
    clickSaveButton(container);
    await settle();
    const preserved = store.updateConnection.mock.calls[0][0] as ConnectionConfig;
    expect(preserved.transport_layers?.[0]).toMatchObject({ type: "ssh", private_key: savedRef, key_path: "" });

    // Re-open and switch back to Key File mode -> clears the inline private key.
    store.updateConnection.mockClear();
    const container2 = await mountDialog(tunnelledConnection(sshLayer({ key_path: "", private_key: savedRef })));
    const fileBtn = container2.querySelector<HTMLButtonElement>('[data-ssh-key-source="file"]')!;
    fileBtn.click();
    await settle();

    const keyPathInput = container2.querySelector<HTMLInputElement>('input[placeholder="~/.ssh/id_rsa"]')!;
    keyPathInput.value = "~/.ssh/id_ed25519";
    keyPathInput.dispatchEvent(new Event("input"));
    await settle();

    clickSaveButton(container2);
    await settle();
    const switched = store.updateConnection.mock.calls[0][0] as ConnectionConfig;
    expect(switched.transport_layers?.[0]).toMatchObject({ type: "ssh", private_key: "", key_path: "~/.ssh/id_ed25519" });
  });
});
