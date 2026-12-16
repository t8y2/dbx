// @vitest-environment happy-dom

import { runInNewContext } from "node:vm";
import { createApp, ref } from "vue";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import PluginWorkbenchHost from "../../apps/desktop/src/components/plugins/PluginWorkbenchHost.vue";
import { pluginSdkSource } from "../../apps/desktop/src/lib/plugins/pluginHostBridge.ts";
import type { InstalledPlugin } from "../../apps/desktop/src/types/database.ts";

const mocks = vi.hoisted(() => ({
  ask: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  openQuery: vi.fn(),
}));

vi.mock("@tauri-apps/api/webviewWindow", () => ({ getCurrentWebviewWindow: () => ({ label: "main" }) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: mocks.ask }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/backend/tauri", () => ({ openPluginTemporaryConnection: mocks.connect, disconnectDb: mocks.disconnect }));
vi.mock("@/lib/backend/api", () => ({
  invokePlugin: vi.fn(),
  notifyPlugin: vi.fn(),
  sendPluginBinary: vi.fn(),
  readPluginUiAsset: vi.fn(),
  readPluginUiEntry: async () => ({ dataBase64: btoa("<html></html>"), contentType: "text/html" }),
  subscribePluginEvents: async () => vi.fn(),
  subscribeHostObservations: vi.fn(),
}));
vi.mock("@/composables/useTheme", () => ({ useTheme: () => ({ isDark: ref(false), themeRevision: ref(0) }) }));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: { pluginGraphicsEngineIds: [] } }) }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: vi.fn() }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({ openPluginTemporaryQuery: mocks.openQuery }) }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ locale: ref("en"), t: (key: string) => key }) }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

interface TemporaryQuerySdk {
  ready: Promise<unknown>;
  capabilities: { temporaryReadOnlyQuery: boolean };
  connections: { openTemporaryReadOnlyQuery(params: unknown): Promise<unknown> };
}

async function mountHost(permitted = true) {
  const plugin: InstalledPlugin = {
    manifest: { id: "sample", name: "Sample", version: "1.0.0", permissions: permitted ? ["host.connections:temporary-read"] : [], drivers: [], contributions: [] },
    compatibility: { compatible: true },
  };
  mocks.ask.mockResolvedValue(true);
  mocks.connect.mockResolvedValue({ id: "current" });
  vi.stubGlobal("getComputedStyle", () => []);
  const root = document.body.appendChild(document.createElement("div"));
  const app = createApp(PluginWorkbenchHost, { plugin, contribution: { type: "workbench", id: "sample.main", label: "Sample" } });
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  const frame = await vi.waitUntil(() => root.querySelector("iframe"));
  const target = frame.contentWindow!;
  const post = vi.spyOn(target, "postMessage");

  // Each load starts a fresh SDK with request ID 1, but keeps the same iframe window.
  async function load() {
    const parent = { postMessage: (data: unknown) => window.dispatchEvent(new MessageEvent("message", { source: target, data })) };
    const sdk = {} as { dbxPlugin: TemporaryQuerySdk };
    const addEventListener = (type: string, listener: (event: { source: typeof parent; data: unknown }) => void) => {
      if (type === "message") post.mockImplementation((data) => listener({ source: parent, data }));
    };
    frame.dispatchEvent(new Event("load"));
    runInNewContext(pluginSdkSource(), { window: sdk, parent, addEventListener, document: target.document, CustomEvent });
    await sdk.dbxPlugin.ready;
    expect(sdk.dbxPlugin.capabilities.temporaryReadOnlyQuery).toBe(permitted);
    return () => sdk.dbxPlugin.connections.openTemporaryReadOnlyQuery({ assetId: "sample-asset" });
  }

  return { load, post };
}

test.each([true, false])("temporary query SDK enforces manifest permission (%s)", async (permitted) => {
  const host = await mountHost(permitted);
  const request = await host.load();
  if (permitted) {
    await expect(request()).resolves.toEqual({ opened: true });
    expect(mocks.connect).toHaveBeenCalledExactlyOnceWith("sample", { assetId: "sample-asset" });
  } else {
    await expect(request()).rejects.toThrow("host.connections:temporary-read");
    expect(mocks.ask).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
  }
});

test("temporary query ignores stale consent while the new iframe awaits consent", async () => {
  const host = await mountHost();
  const oldConsent = Promise.withResolvers<boolean>();
  const newConsent = Promise.withResolvers<boolean>();
  mocks.ask.mockReturnValueOnce(oldConsent.promise).mockReturnValueOnce(newConsent.promise);
  const request = await host.load();
  void request();
  await vi.waitFor(() => expect(mocks.ask).toHaveBeenCalledTimes(1));
  const freshRequest = await host.load();
  const result = freshRequest();
  await vi.waitFor(() => expect(mocks.ask).toHaveBeenCalledTimes(2));
  oldConsent.resolve(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(mocks.connect).not.toHaveBeenCalled();
  expect(host.post).not.toHaveBeenCalledWith(expect.objectContaining({ id: "1" }), "*");
  newConsent.resolve(true);
  await expect(result).resolves.toEqual({ opened: true });
  expect(mocks.openQuery).toHaveBeenCalledExactlyOnceWith({ id: "current" });
  expect(mocks.disconnect).not.toHaveBeenCalled();
});

test("temporary query releases a late connection exactly once after iframe reload", async () => {
  const host = await mountHost();
  const pending = Promise.withResolvers<{ id: string }>();
  mocks.connect.mockReturnValueOnce(pending.promise);
  const request = await host.load();
  void request();
  await vi.waitFor(() => expect(mocks.connect).toHaveBeenCalledTimes(1));
  const freshRequest = await host.load();
  await expect(freshRequest()).resolves.toEqual({ opened: true });
  expect(mocks.ask).toHaveBeenCalledTimes(2);
  host.post.mockClear();
  pending.resolve({ id: "stale" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(mocks.disconnect).toHaveBeenCalledExactlyOnceWith("stale");
  expect(mocks.openQuery).toHaveBeenCalledExactlyOnceWith({ id: "current" });
  expect(host.post).not.toHaveBeenCalledWith(expect.objectContaining({ id: "1" }), "*");
});
