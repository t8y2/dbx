// @vitest-environment happy-dom

import { createApp, nextTick, ref, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstalledPlugin, PluginWorkbenchContribution } from "@/types/database";

vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({ label: "main" }),
}));

const mocks = vi.hoisted(() => ({
  ask: vi.fn(),
  openPluginTemporaryConnection: vi.fn(),
  openPluginTemporaryQuery: vi.fn(),
  disconnectDb: vi.fn(),
  readPluginUiEntry: vi.fn(),
  readPluginUiAsset: vi.fn(),
  subscribePluginEvents: vi.fn(),
  subscribeHostObservations: vi.fn(),
  setPluginObservationInterest: vi.fn(),
  clearPluginObservationInterest: vi.fn(),
  repushPluginConnection: vi.fn(),
  reopenPluginConnection: vi.fn(),
  openDroppedPluginLocalFiles: vi.fn(),
  readPluginLocalFileChunk: vi.fn(),
  writePluginLocalFileChunk: vi.fn(),
  closePluginLocalFile: vi.fn(),
  openPluginWorkbench: vi.fn(),
  isTauriRuntime: vi.fn(),
  // Made reactive by the settingsStore mock so a test can flip the per-plugin
  // unsafe-eval grant after mount.
  editorSettings: { uiFontFamily: "", fontFamily: "", fontSize: 14, pluginGraphicsEngineIds: [] as string[] },
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: mocks.ask }));
vi.mock("@/lib/backend/tauri", () => ({
  openPluginTemporaryConnection: mocks.openPluginTemporaryConnection,
  disconnectDb: mocks.disconnectDb,
  openDroppedPluginLocalFiles: mocks.openDroppedPluginLocalFiles,
  readPluginLocalFileChunk: mocks.readPluginLocalFileChunk,
  writePluginLocalFileChunk: mocks.writePluginLocalFileChunk,
  closePluginLocalFile: mocks.closePluginLocalFile,
}));

vi.mock("@/lib/backend/api", () => ({
  invokePlugin: vi.fn(),
  notifyPlugin: vi.fn(),
  sendPluginBinary: vi.fn(),
  readPluginUiEntry: mocks.readPluginUiEntry,
  readPluginUiAsset: mocks.readPluginUiAsset,
  subscribePluginEvents: mocks.subscribePluginEvents,
  subscribeHostObservations: mocks.subscribeHostObservations,
  setPluginObservationInterest: mocks.setPluginObservationInterest,
  clearPluginObservationInterest: mocks.clearPluginObservationInterest,
}));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: mocks.isTauriRuntime }));
vi.mock("@/lib/common/clipboard", () => ({ copyToClipboard: vi.fn() }));
vi.mock("@/composables/useTheme", () => ({ useTheme: () => ({ isDark: ref(false), themeRevision: ref(0) }) }));
vi.mock("@/stores/settingsStore", async () => {
  const { reactive } = await import("vue");
  mocks.editorSettings = reactive(mocks.editorSettings);
  return { useSettingsStore: () => ({ editorSettings: mocks.editorSettings }) };
});
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    repushPluginConnection: mocks.repushPluginConnection,
    reopenPluginConnection: mocks.reopenPluginConnection,
    connections: [
      { id: "conn-mysql", name: "Prod MySQL", db_type: "mysql", plugin_connection_provider: undefined, plugin_connection_type: undefined, read_only: false },
      { id: "conn-sample", name: "Sample Connection", db_type: "plugin", plugin_connection_provider: "sample.provider", plugin_connection_type: "sample", read_only: true },
    ],
    connectedIds: new Set(["conn-mysql"]),
  }),
}));
vi.mock("@/stores/queryStore", () => ({
  useQueryStore: () => ({
    openPluginTemporaryQuery: mocks.openPluginTemporaryQuery,
    openPluginWorkbench: mocks.openPluginWorkbench,
    pluginWorkbenchTitles: vi.fn((_id: string) => ["Terminal 1"]),
  }),
}));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ locale: ref("en"), t: (key: string) => key }) }));

import { PLUGIN_CONNECTION_EDITOR } from "@/lib/connection/pluginConnectionEdit";
import { clearPluginUiHtmlCache } from "@/lib/plugins/pluginUiHtmlCache";
import PluginWorkbenchHost from "./PluginWorkbenchHost.vue";

const plugin: InstalledPlugin = {
  manifest: { id: "sample", name: "Sample", version: "1.0.0", permissions: [], drivers: [], contributions: [] },
  compatibility: { compatible: true },
};
const contribution: PluginWorkbenchContribution = { type: "workbench", id: "sample.main", label: "Sample" };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function flushWorkbenchLoad() {
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
}

describe("PluginWorkbenchHost initialization", () => {
  let app: App<Element> | undefined;
  let root: HTMLDivElement;

  beforeEach(() => {
    clearPluginUiHtmlCache();
    vi.clearAllMocks();
    mocks.editorSettings.pluginGraphicsEngineIds = [];
    mocks.isTauriRuntime.mockReturnValue(false);
    const settings = (window as unknown as { happyDOM: { settings: Record<string, boolean> } }).happyDOM.settings;
    settings.disableJavaScriptFileLoading = true;
    settings.disableCSSFileLoading = true;
    settings.handleDisabledFileLoadingAsSuccess = true;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 0));
    vi.stubGlobal("getComputedStyle", () => Object.assign([], { getPropertyValue: () => "" }));
    mocks.readPluginUiEntry.mockResolvedValue({ dataBase64: btoa("<!doctype html><html><body></body></html>"), contentType: "text/html" });
    mocks.subscribePluginEvents.mockResolvedValue(vi.fn());
    mocks.subscribeHostObservations.mockResolvedValue(vi.fn());
    mocks.setPluginObservationInterest.mockResolvedValue(undefined);
    mocks.clearPluginObservationInterest.mockResolvedValue(undefined);
    mocks.closePluginLocalFile.mockResolvedValue(undefined);
    mocks.repushPluginConnection.mockReset().mockResolvedValue(undefined);
    mocks.reopenPluginConnection.mockResolvedValue(undefined);
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    app?.unmount();
    root.remove();
    vi.unstubAllGlobals();
  });

  async function mountHost(hostPlugin = plugin) {
    app = createApp(PluginWorkbenchHost, { plugin: hostPlugin, contribution, context: { connectionId: "connection" } });
    app.mount(root);
    await flushWorkbenchLoad();
    const frame = root.querySelector("iframe");
    expect(frame).toBeInstanceOf(HTMLIFrameElement);
    const target = frame!.contentWindow!;
    const postMessage = vi.spyOn(target, "postMessage").mockImplementation(() => {});
    const ready = () => window.dispatchEvent(new MessageEvent("message", { source: target, data: { source: "dbx-plugin", version: 1, type: "ready" } }));
    ready();
    await vi.waitFor(() => expect(mocks.repushPluginConnection).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    mocks.repushPluginConnection.mockClear();
    postMessage.mockClear();
    return { frame: frame!, postMessage, ready };
  }

  it("registers observation interest only for plugins that declare host.observe", async () => {
    mocks.isTauriRuntime.mockReturnValue(true);

    const observer: InstalledPlugin = {
      manifest: { ...plugin.manifest, permissions: ["host.observe:queries"] },
      compatibility: { compatible: true },
    };
    app = createApp(PluginWorkbenchHost, { plugin: observer, contribution, context: { connectionId: "connection" } });
    app.mount(root);
    await flushWorkbenchLoad();

    expect(mocks.setPluginObservationInterest).toHaveBeenCalledTimes(1);
    const [ownerId, pluginId] = mocks.setPluginObservationInterest.mock.calls[0] as [string, string];
    expect(ownerId.startsWith("plugin-workbench:sample:")).toBe(true);
    expect(pluginId).toBe("sample");
    expect(mocks.subscribeHostObservations).toHaveBeenCalledTimes(1);

    app.unmount();
    app = undefined;
    // The bus may not keep building payloads for a closed workbench.
    expect(mocks.clearPluginObservationInterest).toHaveBeenCalledWith(ownerId);
  });

  it("skips observation wiring for plugins without host.observe", async () => {
    mocks.isTauriRuntime.mockReturnValue(true);
    await mountHost();
    expect(mocks.setPluginObservationInterest).not.toHaveBeenCalled();
    expect(mocks.subscribeHostObservations).not.toHaveBeenCalled();
  });

  it("lets a plugin form dispatch submit inside the sandbox without widening its origin", async () => {
    const { frame } = await mountHost();
    // Without allow-forms the browser drops the submission before it dispatches
    // `submit`, so a plugin whose primary action is `<button type="submit">`
    // looks dead with no error (t8y2/dbx#15935).
    expect(frame.getAttribute("sandbox")).toContain("allow-forms");
    const tokens = (frame.getAttribute("sandbox") ?? "").split(/\s+/);
    expect(tokens).not.toContain("allow-same-origin");
    expect(tokens).not.toContain("allow-top-navigation");
    expect(tokens).not.toContain("allow-popups");
    // `allow-forms` must stay the only extra token: modals and downloads would
    // each reopen a separate hole the sandbox is there to close.
    expect(tokens).not.toContain("allow-modals");
    expect(tokens).not.toContain("allow-downloads");
  });

  it("ships the submit permission together with a document that cannot escape it", async () => {
    const { frame } = await mountHost();
    const srcdoc = frame.getAttribute("srcdoc") ?? "";
    // The attribute and the document travel together: a plugin that lets the
    // submit navigate must still be unable to submit out of the sandbox.
    // Nested frames stay blocked by `default-src 'none'` (measured in Chromium:
    // a child <iframe> never loads, with or without an explicit `frame-src`).
    expect(frame.getAttribute("sandbox")).toContain("allow-forms");
    expect(srcdoc).toContain("form-action 'none';");
    expect(srcdoc).toContain("default-src 'none';");
  });

  it("passes the packaged module URL and existing asset CSP into srcdoc", async () => {
    mocks.isTauriRuntime.mockReturnValue(true);
    vi.stubEnv("PROD", true);
    vi.stubGlobal("location", { protocol: "tauri:" });
    mocks.readPluginUiEntry.mockResolvedValue({
      dataBase64: btoa('<!doctype html><html><head></head><body><script type="module" src="./entry/app.mjs"></script></body></html>'),
      contentType: "text/html",
    });

    const { frame } = await mountHost();
    const srcdoc = frame.getAttribute("srcdoc") ?? "";
    expect(srcdoc).toContain('<script type="module" src="dbx-plugin://localhost/sample/entry/app.mjs"></script>');
    expect(srcdoc).toContain('<base href="dbx-plugin://localhost/sample/entry/">');
    expect(srcdoc).toContain("script-src 'unsafe-inline' blob: dbx-plugin:;");
    expect(mocks.readPluginUiAsset).not.toHaveBeenCalled();
  });

  it("reuses the cached sandbox document across boots without re-reading the ui build", async () => {
    const first = await mountHost();
    const firstSrcdoc = first.frame.getAttribute("srcdoc") ?? "";
    expect(firstSrcdoc).toContain("<body>");
    expect(mocks.readPluginUiEntry).toHaveBeenCalledTimes(1);

    app!.unmount();
    const second = await mountHost();

    // The inlined html was released after the document was built; a second
    // panel still boots from the cached document alone.
    expect(mocks.readPluginUiEntry).toHaveBeenCalledTimes(1);
    expect(second.frame.getAttribute("srcdoc")).toBe(firstSrcdoc);
  });

  it("re-reads the ui build when the unsafe-eval grant flips after the html was released", async () => {
    const { frame } = await mountHost();
    expect(frame.getAttribute("srcdoc")).not.toContain("'unsafe-eval'");
    expect(mocks.readPluginUiEntry).toHaveBeenCalledTimes(1);

    // The cached document carries the CSP it was built with, and the html it was
    // built from is gone, so the grant change must trigger a fresh read.
    mocks.editorSettings.pluginGraphicsEngineIds = ["sample"];
    await vi.waitFor(() => expect(mocks.readPluginUiEntry).toHaveBeenCalledTimes(2));
    await flushWorkbenchLoad();

    expect(root.querySelector("iframe")?.getAttribute("srcdoc")).toContain("'unsafe-eval'");
  });

  it("runs reinit before one init when load precedes ready", async () => {
    const firstReinit = deferred();
    const { frame, postMessage, ready } = await mountHost();
    mocks.repushPluginConnection.mockReturnValue(firstReinit.promise);

    frame.dispatchEvent(new Event("load"));
    ready();

    expect(mocks.repushPluginConnection).toHaveBeenCalledTimes(1);
    expect(postMessage).not.toHaveBeenCalled();
    firstReinit.resolve();
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1));
    expect(postMessage.mock.calls[0]?.[0]).toMatchObject({ type: "init" });

    const secondReinit = deferred();
    mocks.repushPluginConnection.mockReturnValue(secondReinit.promise);
    frame.dispatchEvent(new Event("load"));
    ready();

    expect(mocks.repushPluginConnection).toHaveBeenCalledTimes(2);
    expect(postMessage).toHaveBeenCalledTimes(1);
    secondReinit.resolve();
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(2));
  });

  it("runs reinit before one init when ready precedes load", async () => {
    const reinit = deferred();
    const { frame, postMessage, ready } = await mountHost();
    mocks.repushPluginConnection.mockReturnValue(reinit.promise);

    ready();
    frame.dispatchEvent(new Event("load"));

    expect(mocks.repushPluginConnection).toHaveBeenCalledTimes(1);
    expect(postMessage).not.toHaveBeenCalled();
    reinit.resolve();
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1));
    expect(postMessage.mock.calls[0]?.[0]).toMatchObject({ type: "init" });
  });

  async function mountTemporaryQueryHost() {
    mocks.isTauriRuntime.mockReturnValue(true);
    mocks.ask.mockResolvedValue(true);
    mocks.openPluginTemporaryConnection.mockResolvedValue({ id: "current" });
    const { frame, ready, postMessage } = await mountHost({ ...plugin, manifest: { ...plugin.manifest, permissions: ["host.connections:temporary-read"] } });
    const request = () => window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, data: { source: "dbx-plugin", version: 1, type: "request", id: "1", method: "host.openTemporaryReadOnlyQuery", params: {} } }));
    const reload = () => {
      frame.dispatchEvent(new Event("load"));
      ready();
    };
    return { request, reload, postMessage };
  }

  it("ignores consent from the previous iframe while a fresh request is pending", async () => {
    const { request, reload, postMessage } = await mountTemporaryQueryHost();
    const oldConsent = deferred();
    const newConsent = deferred();
    mocks.ask.mockReturnValueOnce(oldConsent.promise.then(() => true)).mockReturnValueOnce(newConsent.promise.then(() => true));
    request();
    await vi.waitFor(() => expect(mocks.ask).toHaveBeenCalledTimes(1));
    reload();
    request();
    await vi.waitFor(() => expect(mocks.ask).toHaveBeenCalledTimes(2));
    oldConsent.resolve();
    await flushWorkbenchLoad();
    expect(mocks.openPluginTemporaryConnection).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ id: "1" }), "*");

    newConsent.resolve();
    await vi.waitFor(() => expect(mocks.openPluginTemporaryQuery).toHaveBeenCalledExactlyOnceWith({ id: "current" }));
    expect(mocks.disconnectDb).not.toHaveBeenCalled();
  });

  it("releases a late connection after reload without closing the new iframe's query", async () => {
    const { request, reload, postMessage } = await mountTemporaryQueryHost();
    const pending = deferred();
    mocks.openPluginTemporaryConnection.mockReturnValueOnce(pending.promise.then(() => ({ id: "stale" })));
    request();
    await vi.waitFor(() => expect(mocks.openPluginTemporaryConnection).toHaveBeenCalledTimes(1));
    reload();
    request();
    await vi.waitFor(() => expect(mocks.openPluginTemporaryQuery).toHaveBeenCalledExactlyOnceWith({ id: "current" }));
    expect(mocks.ask).toHaveBeenCalledTimes(2);
    postMessage.mockClear();
    pending.resolve();
    await flushWorkbenchLoad();
    expect(mocks.disconnectDb).toHaveBeenCalledExactlyOnceWith("stale");
    expect(mocks.openPluginTemporaryQuery).toHaveBeenCalledTimes(1);
    expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ id: "1" }), "*");
  });

  it("claims OS drops over its iframe and forwards opened handles to the plugin", async () => {
    const { frame, postMessage } = await mountHost();
    const elementFromPoint = vi.spyOn(document, "elementFromPoint").mockReturnValue(frame);
    // The Rust registry hands out uuid strings; the `t` prefix stays opaque.
    mocks.openDroppedPluginLocalFiles.mockResolvedValue({ dropId: "drop-0001", truncated: false, files: [{ handleId: "0d9f6d26-9e0e-4b1f-8f9a-2b6d3c5a7e81", name: "a.txt", size: 3, contentType: "text/plain", write: false }] });

    const claimed = !document.dispatchEvent(
      new CustomEvent("dbx:tauri-file-drop", {
        detail: { type: "drop", paths: ["/tmp/a.txt"], position: { x: 200, y: 200 } },
        cancelable: true,
      }),
    );

    expect(claimed).toBe(true);
    await vi.waitFor(() => {
      const posted = postMessage.mock.calls.map(([message]) => message as Record<string, unknown>);
      expect(posted.some((message) => message.type === "filedrop" && (message.files as Array<Record<string, unknown>>)?.some((file) => file.handleId === "t0d9f6d26-9e0e-4b1f-8f9a-2b6d3c5a7e81" && file.name === "a.txt"))).toBe(true);
    });
    expect(mocks.openDroppedPluginLocalFiles).toHaveBeenCalledWith("sample", ["/tmp/a.txt"]);
    elementFromPoint.mockRestore();
  });

  it("forwards a dropped folder as the files the Rust side expanded it to", async () => {
    const { frame, postMessage } = await mountHost();
    const elementFromPoint = vi.spyOn(document, "elementFromPoint").mockReturnValue(frame);
    mocks.openDroppedPluginLocalFiles.mockResolvedValue({
      dropId: "drop-0002",
      truncated: true,
      files: [
        { handleId: "0d9f6d26-9e0e-4b1f-8f9a-2b6d3c5a7e81", name: "a.txt", size: 1, contentType: "text/plain", write: false, relativePath: "folder/a.txt" },
        { handleId: "1d9f6d26-9e0e-4b1f-8f9a-2b6d3c5a7e81", name: "nested.csv", size: 2, contentType: "text/csv", write: false, relativePath: "folder/nested/nested.csv" },
      ],
    });

    document.dispatchEvent(
      new CustomEvent("dbx:tauri-file-drop", {
        detail: { type: "drop", paths: ["/tmp/folder"], position: { x: 200, y: 200 } },
        cancelable: true,
      }),
    );

    await vi.waitFor(() => {
      const posted = postMessage.mock.calls.map(([message]) => message as Record<string, unknown>);
      const filedrop = posted.find((message) => message.type === "filedrop");
      expect((filedrop?.files as Array<Record<string, unknown>>)?.map((file) => file.relativePath)).toEqual(["folder/a.txt", "folder/nested/nested.csv"]);
      expect(filedrop?.dropId).toBe("drop-0002");
      expect(filedrop?.truncated).toBe(true);
    });
    expect(mocks.openDroppedPluginLocalFiles).toHaveBeenCalledWith("sample", ["/tmp/folder"]);
    elementFromPoint.mockRestore();
  });

  it("does not forward a filedrop when no dropped path could be opened", async () => {
    const { frame, postMessage } = await mountHost();
    const elementFromPoint = vi.spyOn(document, "elementFromPoint").mockReturnValue(frame);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.openDroppedPluginLocalFiles.mockResolvedValue({ dropId: "drop-0003", truncated: false, files: [] });

    const claimed = !document.dispatchEvent(
      new CustomEvent("dbx:tauri-file-drop", {
        detail: { type: "drop", paths: ["/tmp/gone"], position: { x: 200, y: 200 } },
        cancelable: true,
      }),
    );

    expect(claimed).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(postMessage.mock.calls.some(([message]) => (message as Record<string, unknown>).type === "filedrop")).toBe(false);
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
    elementFromPoint.mockRestore();
  });

  it("sweeps opened drop entries when the workbench unmounts", async () => {
    const { frame, postMessage } = await mountHost();
    const elementFromPoint = vi.spyOn(document, "elementFromPoint").mockReturnValue(frame);
    mocks.openDroppedPluginLocalFiles.mockResolvedValue({ dropId: "drop-0004", truncated: false, files: [{ handleId: "0d9f6d26-9e0e-4b1f-8f9a-2b6d3c5a7e81", name: "a.txt", size: 1, contentType: "text/plain", write: false }] });
    document.dispatchEvent(
      new CustomEvent("dbx:tauri-file-drop", {
        detail: { type: "drop", paths: ["/tmp/a.txt"], position: { x: 200, y: 200 } },
        cancelable: true,
      }),
    );
    await vi.waitFor(() => expect(postMessage.mock.calls.some(([message]) => (message as Record<string, unknown>).type === "filedrop")).toBe(true));

    app?.unmount();
    app = undefined;
    // Teardown closes exactly the handles this instance opened — never an
    // owner-wide sweep, which would kill a sibling workbench's handles.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.closePluginLocalFile).toHaveBeenCalledWith("sample", "0d9f6d26-9e0e-4b1f-8f9a-2b6d3c5a7e81");
    elementFromPoint.mockRestore();
  });

  it("retires an in-flight drop whose expansion lands after unmount", async () => {
    const { frame, postMessage } = await mountHost();
    const elementFromPoint = vi.spyOn(document, "elementFromPoint").mockReturnValue(frame);
    let resolveOpen!: (result: unknown) => void;
    mocks.openDroppedPluginLocalFiles.mockReturnValue(new Promise((resolve) => (resolveOpen = resolve)));

    document.dispatchEvent(
      new CustomEvent("dbx:tauri-file-drop", {
        detail: { type: "drop", paths: ["/tmp/folder"], position: { x: 200, y: 200 } },
        cancelable: true,
      }),
    );
    // The expansion is still in flight when the workbench tears down.
    app?.unmount();
    app = undefined;
    resolveOpen({ dropId: "drop-late", truncated: false, files: [{ handleId: "0d9f6d26-9e0e-4b1f-8f9a-2b6d3c5a7e81", name: "late.txt", size: 1, contentType: "text/plain", write: false }] });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mocks.closePluginLocalFile).toHaveBeenCalledWith("sample", "0d9f6d26-9e0e-4b1f-8f9a-2b6d3c5a7e81");
    expect(postMessage.mock.calls.some(([message]) => (message as Record<string, unknown>).type === "filedrop")).toBe(false);
    elementFromPoint.mockRestore();
  });

  it("leaves drops outside the iframe to the host fallback", async () => {
    const { postMessage } = await mountHost();
    const elementFromPoint = vi.spyOn(document, "elementFromPoint").mockReturnValue(document.body);

    const claimed = !document.dispatchEvent(
      new CustomEvent("dbx:tauri-file-drop", {
        detail: { type: "drop", paths: ["/tmp/a.txt"], position: { x: 200, y: 200 } },
        cancelable: true,
      }),
    );

    expect(claimed).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(postMessage).not.toHaveBeenCalled();
    expect(mocks.openDroppedPluginLocalFiles).not.toHaveBeenCalled();
    elementFromPoint.mockRestore();
  });

  it("reports drag enter/leave state while the pointer is over the iframe", async () => {
    const { frame, postMessage } = await mountHost();
    const elementFromPoint = vi.spyOn(document, "elementFromPoint").mockReturnValue(frame);
    const payload = (type: "enter" | "leave") => new CustomEvent("dbx:tauri-file-drop", { detail: { type, position: { x: 10, y: 10 } }, cancelable: true });

    document.dispatchEvent(payload("enter"));
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "dragstate", active: true }), "*");

    document.dispatchEvent(payload("leave"));
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "dragstate", active: false }), "*");
    elementFromPoint.mockRestore();
  });

  it("converts physical window coordinates to iframe CSS coordinates and throttles sub-pixel moves", async () => {
    const { frame, postMessage } = await mountHost();
    const elementFromPoint = vi.spyOn(document, "elementFromPoint").mockReturnValue(frame);
    const getBoundingClientRect = vi.spyOn(frame, "getBoundingClientRect").mockReturnValue({
      left: 20,
      top: 30,
      right: 320,
      bottom: 230,
      width: 300,
      height: 200,
      x: 20,
      y: 30,
      toJSON: () => ({}),
    });
    const originalDpr = window.devicePixelRatio;
    Object.defineProperty(window, "devicePixelRatio", { value: 2, configurable: true });

    try {
      // 1. Enter at physical (100, 120) -> CSS (50, 60) -> relative (30, 30)
      document.dispatchEvent(
        new CustomEvent("dbx:tauri-file-drop", {
          detail: { type: "enter", position: { x: 100, y: 120 } },
          cancelable: true,
        }),
      );
      expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: "dragstate", active: true, position: { x: 30, y: 30 } }), "*");

      postMessage.mockClear();

      // 2. Over with sub-pixel move: physical (101, 120) -> CSS (50.5, 60) -> relative (30.5, 30) -> deltaX = 0.5 < 1px
      document.dispatchEvent(
        new CustomEvent("dbx:tauri-file-drop", {
          detail: { type: "over", position: { x: 101, y: 120 } },
          cancelable: true,
        }),
      );
      expect(postMessage).not.toHaveBeenCalled();

      // 3. Over with >= 1px move: physical (110, 120) -> CSS (55, 60) -> relative (35, 30) -> deltaX = 5 >= 1px
      document.dispatchEvent(
        new CustomEvent("dbx:tauri-file-drop", {
          detail: { type: "over", position: { x: 110, y: 120 } },
          cancelable: true,
        }),
      );
      expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: "dragstate", active: true, position: { x: 35, y: 30 } }), "*");

      postMessage.mockClear();

      // 4. Drop at physical (120, 140) -> CSS (60, 70) -> relative (40, 40)
      mocks.openDroppedPluginLocalFiles.mockResolvedValueOnce({
        dropId: "drop-coord-test",
        truncated: false,
        files: [{ handleId: "h-coord", name: "b.txt", size: 5, contentType: "text/plain", write: false }],
      });
      document.dispatchEvent(
        new CustomEvent("dbx:tauri-file-drop", {
          detail: { type: "drop", paths: ["/tmp/b.txt"], position: { x: 120, y: 140 } },
          cancelable: true,
        }),
      );

      await vi.waitFor(() => {
        expect(postMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "filedrop",
            position: { x: 40, y: 40 },
            dropId: "drop-coord-test",
          }),
          "*",
        );
      });
      expect(postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "dragstate",
          active: false,
        }),
        "*",
      );
    } finally {
      Object.defineProperty(window, "devicePixelRatio", { value: originalDpr, configurable: true });
      getBoundingClientRect.mockRestore();
      elementFromPoint.mockRestore();
    }
  });

  it("routes field discovery and edit requests to the injected editor", async () => {
    const pluginWithEdit = { ...plugin, manifest: { ...plugin.manifest, permissions: ["host.connections:edit"] } };
    const fields = [{ key: "name", type: "text", maxLength: 256, allowEmpty: false }] as const;
    const editor = { getFields: vi.fn(() => [...fields]), openEdit: vi.fn() };
    app = createApp(PluginWorkbenchHost, { plugin: pluginWithEdit, contribution, context: { connectionId: "conn-mysql" } });
    app.provide(PLUGIN_CONNECTION_EDITOR, editor);
    app.mount(root);
    await flushWorkbenchLoad();
    const target = root.querySelector("iframe")!.contentWindow!;
    const postMessage = vi.spyOn(target, "postMessage").mockImplementation(() => {});

    function request(method: string, params: unknown) {
      window.dispatchEvent(new MessageEvent("message", { source: target, data: { source: "dbx-plugin", version: 1, type: "request", id: method, method, params } }));
    }
    request("host.getConnectionEditFields", { connectionId: "conn-mysql" });
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ id: "host.getConnectionEditFields", result: fields }), "*"));
    expect(editor.getFields).toHaveBeenCalledExactlyOnceWith("conn-mysql");

    request("host.openConnectionEdit", { connectionId: "conn-mysql" });
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ id: "host.openConnectionEdit", result: { opened: true } }), "*"));
    expect(editor.openEdit).toHaveBeenCalledExactlyOnceWith({ connectionId: "conn-mysql", fields: {} });
  });

  it("serves all connections with connected status when plugin has host.connections:read", async () => {
    const pluginWithPerm: InstalledPlugin = {
      manifest: { id: "sample", name: "Sample", version: "1.0.0", permissions: ["host.connections:read"], drivers: [], contributions: [] },
      compatibility: { compatible: true },
    };
    app = createApp(PluginWorkbenchHost, { plugin: pluginWithPerm, contribution, context: { connectionId: "connection" } });
    app.mount(root);
    await flushWorkbenchLoad();
    const frame = root.querySelector("iframe")!;
    const target = frame.contentWindow!;
    const postMessage = vi.spyOn(target, "postMessage").mockImplementation(() => {});
    window.dispatchEvent(new MessageEvent("message", { source: target, data: { source: "dbx-plugin", version: 1, type: "ready" } }));
    await vi.waitFor(() => expect(mocks.repushPluginConnection).toHaveBeenCalled());
    postMessage.mockClear();

    window.dispatchEvent(
      new MessageEvent("message", {
        source: target,
        data: { source: "dbx-plugin", version: 1, type: "request", id: "conn-req-1", method: "host.getConnections", params: {} },
      }),
    );
    await vi.waitFor(() =>
      expect(postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          source: "dbx-host",
          type: "response",
          id: "conn-req-1",
          result: expect.arrayContaining([expect.objectContaining({ id: "conn-mysql", name: "Prod MySQL", dbType: "mysql", dialect: "mysql", connected: true, isConnected: true }), expect.objectContaining({ id: "conn-sample", name: "Sample Connection", connected: false, isConnected: false })]),
        }),
        "*",
      ),
    );
  });
});
