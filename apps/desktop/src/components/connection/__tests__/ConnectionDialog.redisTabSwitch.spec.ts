// @vitest-environment happy-dom

import { createApp, h, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ConnectionConfig } from "@/types/database";
import type { ConnectionDeepLinkDraft } from "@/lib/connection/connectionDeepLink";
import { TooltipProvider } from "@/components/ui/tooltip";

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
      redisValuePreviewLimitKiB: 64,
    },
    rememberedDatabaseForConnection: vi.fn(() => ""),
    persistEditorSettings: vi.fn(),
    updateEditorSettings: vi.fn(),
    updateEditorSettingsAndPersist: vi.fn(),
  },
  backend: {
    connectDb: vi.fn(),
    disconnectDb: vi.fn(),
    testConnectionWithInfo: vi.fn().mockResolvedValue({ ok: true, message: "Connected successfully" }),
    listDatabases: vi.fn().mockResolvedValue([]),
    listPlugins: vi.fn().mockResolvedValue([]),
    listJdbcDrivers: vi.fn().mockResolvedValue([]),
    listJdbcMavenBundles: vi.fn().mockResolvedValue([]),
    listJdbcLocalBundles: vi.fn().mockResolvedValue([]),
    listSshConfigHosts: vi.fn().mockResolvedValue([]),
    listInstalledAgentsLocal: vi.fn().mockResolvedValue([]),
    listenAgentInstallProgress: vi.fn(),
    redisListDatabases: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => store, CONNECTION_ATTEMPT_CANCELLED_MESSAGE: "cancelled" }));
vi.mock("@/stores/settingsStore", async (original) => ({ ...(await original<typeof import("@/stores/settingsStore")>()), useSettingsStore: () => settings }));
vi.mock("@/stores/tunnelProfileStore", () => ({ useTunnelProfileStore: () => ({ profiles: [], profileById: () => undefined, init: vi.fn() }) }));
vi.mock("@/lib/backend/api", async (original) => ({ ...(await original<typeof import("@/lib/backend/api")>()), ...backend }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

import ConnectionDialog from "../ConnectionDialog.vue";

describe("ConnectionDialog Redis editing (#13826)", () => {
  let app: App | null = null;
  let container: HTMLDivElement | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    app?.unmount();
    container?.remove();
    app = null;
    container = null;
  });

  async function mountDialog(config?: ConnectionConfig, prefillConfig?: ConnectionDeepLinkDraft) {
    store.getConfig.mockReturnValue(config);
    container = document.createElement("div");
    document.body.appendChild(container);
    app = createApp({
      setup() {
        return () => h(TooltipProvider, () => h(ConnectionDialog, { open: true, editConfig: config, prefillConfig }));
      },
    });
    app.use(i18n);
    app.mount(container);
    await nextTick();
    await nextTick();
  }

  it("starts a new Redis connection with no authentication visibly selected", async () => {
    await mountDialog(undefined, {
      name: "New Redis",
      dbType: "redis",
      driverProfile: "redis",
      driverLabel: "Redis",
      host: "127.0.0.1",
      port: 6379,
      username: "",
    });
    const data = document.querySelector('[role="group"][aria-label="Data node authentication"]')!;
    expect(data.querySelector('button[aria-pressed="true"]')?.textContent).toContain("No authentication");
    expect(data.querySelector('input[type="password"]')).toBeNull();
  });

  it("switches tabs between basic, advanced, and transport and saves redis connection with undefined username", async () => {
    const config: ConnectionConfig = {
      id: "redis-edit-1",
      name: "Redis Production",
      db_type: "redis",
      driver_profile: "redis",
      driver_label: "Redis",
      host: "127.0.0.1",
      port: 6379,
      database: "0",
      // Notice username is omitted/undefined (Redis 5 default without ACL)
    };

    await mountDialog(config);

    const triggers = () => [...document.querySelectorAll('[data-slot="tabs-trigger"]')];

    // Find and switch to "Advanced" tab
    const advancedTrigger = triggers().find((t) => t.textContent?.includes("高级") || t.textContent?.toLowerCase().includes("advanced"));
    expect(advancedTrigger).toBeTruthy();
    advancedTrigger!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    await nextTick();
    await nextTick();

    expect(document.querySelector('[data-slot="tabs-trigger"][data-state="active"]')?.textContent).toContain("Advanced");

    // Find and switch to "SSH Tunnel" tab
    const transportTrigger = triggers().find((t) => t.textContent?.includes("隧道") || t.textContent?.toLowerCase().includes("tunnel"));
    expect(transportTrigger).toBeTruthy();
    transportTrigger!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    await nextTick();
    await nextTick();

    expect(document.querySelector('[data-slot="tabs-trigger"][data-state="active"]')?.textContent).toContain("Tunnel");

    // Switch back to "Basic" (Connection) tab
    const connectionTrigger = triggers().find((t) => t.textContent?.includes("基础") || t.textContent?.toLowerCase().includes("connection"));
    expect(connectionTrigger).toBeTruthy();
    connectionTrigger!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    await nextTick();
    await nextTick();

    expect(document.querySelector('[data-slot="tabs-trigger"][data-state="active"]')?.textContent).toContain("Connection");

    // Click "Save" button
    const saveButton = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Save") || b.textContent?.includes("保存"));
    expect(saveButton).toBeTruthy();
    saveButton!.click();

    await vi.waitFor(() => expect(store.updateConnection).toHaveBeenCalledOnce());
    expect(store.updateConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "redis-edit-1",
        name: "Redis Production",
        db_type: "redis",
        host: "127.0.0.1",
        port: 6379,
        redis_auth_mode: undefined,
        redis_password_provided: undefined,
      }),
    );
  });

  it("saves an intentional empty Sentinel password independently of data node authentication", async () => {
    await mountDialog({
      id: "redis-sentinel",
      name: "Redis Sentinel",
      db_type: "redis",
      driver_profile: "redis",
      host: "127.0.0.1",
      port: 26379,
      database: "0",
      redis_connection_mode: "sentinel",
      redis_sentinel_master: "mymaster",
    });
    const button = (group: Element, label: string) => [...group.querySelectorAll("button")].find((element) => element.textContent?.trim() === label);
    const sentinel = document.querySelector('[role="group"][aria-label="Sentinel authentication"]')!;
    const data = document.querySelector('[role="group"][aria-label="Data node authentication"]')!;
    button(sentinel, "Password")!.click();
    button(data, "No authentication")!.click();
    await nextTick();
    const emptyPassword = [...sentinel.querySelectorAll("label")].find((label) => label.textContent?.includes("Use an empty password"));
    emptyPassword!.querySelector("input")!.click();
    await nextTick();
    [...document.querySelectorAll("button")].find((element) => element.textContent?.trim() === "Save")!.click();

    await vi.waitFor(() =>
      expect(store.updateConnection).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          redis_auth_mode: "none",
          redis_password_provided: undefined,
          redis_sentinel_auth_mode: "password",
          redis_sentinel_password: "",
          redis_sentinel_password_provided: true,
        }),
      ),
    );
  });

  it("shows the inferred legacy credentials without opting the saved connection into a mode", async () => {
    await mountDialog({
      id: "redis-legacy",
      name: "Legacy",
      db_type: "redis",
      driver_profile: "redis",
      host: "127.0.0.1",
      port: 6379,
      database: "0",
      username: "legacy-user",
      password: "legacy-password",
    });
    const data = document.querySelector('[role="group"][aria-label="Data node authentication"]')!;
    expect(data.querySelector('button[aria-pressed="true"]')?.textContent).toContain("Username and password");
    expect(data.textContent).toContain("existing authentication behavior");
    [...document.querySelectorAll("button")].find((element) => element.textContent?.trim() === "Save")!.click();
    await vi.waitFor(() =>
      expect(store.updateConnection).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          redis_auth_mode: undefined,
          username: "legacy-user",
          password: "legacy-password",
        }),
      ),
    );
  });

  it("keeps independent unsaved password drafts when switching between Redis modes", async () => {
    await mountDialog({
      id: "redis-drafts",
      name: "Drafts",
      db_type: "redis",
      driver_profile: "redis",
      host: "127.0.0.1",
      port: 6379,
      database: "0",
      username: "acl-user",
      password: "acl-password",
      redis_auth_mode: "username_password",
    });
    const data = document.querySelector('[role="group"][aria-label="Data node authentication"]')!;
    const button = (label: string) => [...data.querySelectorAll("button")].find((element) => element.textContent?.trim() === label)!;
    button("Password").click();
    await nextTick();
    const input = data.querySelector<HTMLInputElement>('input[type="password"]')!;
    input.value = "only-password";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    button("Username and password").click();
    await nextTick();
    expect(data.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe("acl-password");
    button("Password").click();
    await nextTick();
    expect(data.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe("only-password");
  });

  it("switches tabs without recursive update loop when editing redis connection with saved database_info (#13826)", async () => {
    const configWithDbInfo: ConnectionConfig = {
      id: "redis-existing",
      name: "Existing Redis",
      db_type: "redis",
      driver_profile: "redis",
      driver_label: "Redis",
      host: "127.0.0.1",
      port: 6379,
      database: "0",
      database_info: {
        serverVersion: "7.2.4",
        productName: "Redis",
      },
    };

    await mountDialog(configWithDbInfo);

    const triggers = () => [...document.querySelectorAll('[data-slot="tabs-trigger"]')];
    const advancedTrigger = triggers().find((t) => t.textContent?.includes("Advanced") || t.textContent?.includes("高级"));
    expect(advancedTrigger).toBeTruthy();

    advancedTrigger!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    await nextTick();
    await nextTick();

    expect(document.querySelector('[data-slot="tabs-trigger"][data-state="active"]')?.textContent).toContain("Advanced");

    // Click Test while on Advanced tab
    const testButton = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Test" || b.textContent?.trim() === "测试");
    expect(testButton).toBeTruthy();
    testButton!.click();
    await vi.waitFor(() => expect(backend.testConnectionWithInfo).toHaveBeenCalledOnce());

    // Switch back to Basic tab
    const basicTrigger = triggers().find((t) => t.textContent?.includes("Connection") || t.textContent?.includes("基础"));
    expect(basicTrigger).toBeTruthy();
    basicTrigger!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    await nextTick();
    await nextTick();

    expect(document.querySelector('[data-slot="tabs-trigger"][data-state="active"]')?.textContent).toContain("Connection");

    // Switch to Tunnel tab
    const tunnelTrigger = triggers().find((t) => t.textContent?.includes("Tunnel") || t.textContent?.includes("隧道"));
    expect(tunnelTrigger).toBeTruthy();
    tunnelTrigger!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    await nextTick();
    await nextTick();

    expect(document.querySelector('[data-slot="tabs-trigger"][data-state="active"]')?.textContent).toContain("Tunnel");

    // Click Save while on Tunnel tab
    const saveButton = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Save" || b.textContent?.trim() === "保存");
    expect(saveButton).toBeTruthy();
    saveButton!.click();

    await vi.waitFor(() => expect(store.updateConnection).toHaveBeenCalledOnce());
  });

  it("tests connection without crashing when username is undefined", async () => {
    const config: ConnectionConfig = {
      id: "redis-test-1",
      name: "Redis Standalone",
      db_type: "redis",
      driver_profile: "redis",
      driver_label: "Redis",
      host: "127.0.0.1",
      port: 6379,
      database: "0",
    };

    await mountDialog(config);

    const testButton = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Test" || b.textContent?.trim() === "测试");
    expect(testButton).toBeTruthy();
    testButton!.click();

    await vi.waitFor(() => expect(backend.testConnectionWithInfo).toHaveBeenCalledOnce());
  });
});
