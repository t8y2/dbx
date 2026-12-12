// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { reactive, readonly } from "vue";
import { MAX_CONCURRENT_PLUGIN_DATA_QUERIES, PLUGIN_CLIPBOARD_AUDIT_CAPACITY, PluginHostBridge, clipboardReadGateAllows, createClipboardReadGate, pluginSandboxDocument, pluginSdkSource, recordClipboardRead } from "./pluginHostBridge";
import type { InstalledPlugin, PluginResultViewContribution, PluginWorkbenchContribution } from "@/types/database";
import type { PluginConnectionSummary } from "@/types/pluginConnection";

function plugin(permissions: string[] = [], contributions: InstalledPlugin["manifest"]["contributions"] = []): InstalledPlugin {
  return {
    manifest: { id: "sample", name: "Sample", version: "1.0.0", permissions, drivers: [], contributions },
    compatibility: { compatible: true },
  };
}

const workbench: PluginWorkbenchContribution = { type: "workbench", id: "sample.main", label: "Sample" };
const resultView: PluginResultViewContribution = { type: "result-view", id: "sample.graph", label: "Graph" };

describe("PluginHostBridge", () => {
  it("host.folderWriteBinary accepts the documented 8 MiB base64 boundary and rejects more", async () => {
    const messages: Array<{ id?: string; error?: string; result?: unknown }> = [];
    const target = { postMessage: (message: unknown) => messages.push(message as { id?: string; error?: string; result?: unknown }) } as unknown as Window;
    const folderWriteBinary = vi.fn(async () => undefined);
    const bridge = new PluginHostBridge(plugin(["host.workbench"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      folderWriteBinary,
    });

    const limit = 8 * 1024 * 1024;
    const request = (id: string, dataBase64: string) => {
      messages.length = 0;
      bridge.handleWindowMessage({
        source: target,
        data: { source: "dbx-plugin", version: 1, type: "request", id, method: "host.folderWriteBinary", params: { folderHandleId: "handle-1", relativePath: "out/big.bin", dataBase64 } },
      } as MessageEvent);
    };

    // Exactly at the documented ceiling: the request reaches the backend.
    request("20", "A".repeat(limit));
    await vi.waitFor(() => expect(folderWriteBinary).toHaveBeenCalledTimes(1));
    expect(messages[0]?.error).toBeUndefined();

    // One character over the ceiling is rejected by the bridge validator.
    request("21", "A".repeat(limit + 4));
    await vi.waitFor(() => expect(messages.some((message) => message.id === "21")).toBe(true));
    const rejected = messages.find((message) => message.id === "21");
    expect(rejected?.error).toContain("base64");
    expect(folderWriteBinary).toHaveBeenCalledTimes(1);
  });

  it("host.listConnections returns a read-only secret-free list scoped to the calling plugin", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const listConnections = vi.fn((_pluginId?: string, _options?: { all?: boolean }): PluginConnectionSummary[] => [{ id: "conn-1", name: "Prod", dbType: "sample", dialect: "sample", connected: true, isConnected: true, providerId: "sample.connection", connectionType: "sample", readOnly: true }]);
    const contributions = [
      { type: "connection-provider", id: "sample.connection", label: "Sample", database_type: "sample", fields: [] },
      { type: "workbench", id: "sample.main", label: "Sample" },
    ] as InstalledPlugin["manifest"]["contributions"];
    const bridge = new PluginHostBridge(plugin(["host.workbench"], contributions), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      listConnections,
    });

    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "9", method: "host.listConnections", params: {} },
    } as MessageEvent);
    await vi.waitFor(() => expect(listConnections).toHaveBeenCalledWith("sample"));
    expect(messages[0]).toMatchObject({ source: "dbx-host", type: "response", id: "9", result: [{ id: "conn-1", name: "Prod", providerId: "sample.connection", readOnly: true }] });
  });

  it("host.getConnections and host.listConnections require host.connections:read for all connections", async () => {
    const messages: any[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const listAllConnections = vi.fn(() => [
      { id: "conn-1", name: "MySQL Main", dbType: "mysql", dialect: "mysql", connected: true, isConnected: true, readOnly: false },
      { id: "conn-2", name: "PG Replica", dbType: "postgres", dialect: "postgres", connected: false, isConnected: false, readOnly: true },
    ]);
    const bridge = new PluginHostBridge(plugin(["host.connections:read"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      listAllConnections,
    });

    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "10", method: "host.getConnections", params: {} },
    } as MessageEvent);
    await vi.waitFor(() => expect(listAllConnections).toHaveBeenCalled());
    expect(messages[0]).toMatchObject({
      source: "dbx-host",
      type: "response",
      id: "10",
      result: [
        { id: "conn-1", name: "MySQL Main", dbType: "mysql", dialect: "mysql", connected: true, isConnected: true },
        { id: "conn-2", name: "PG Replica", dbType: "postgres", dialect: "postgres", connected: false, isConnected: false },
      ],
    });

    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "11", method: "host.listConnections", params: {} },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages.length).toBe(2));
    expect(messages[1]).toMatchObject({
      source: "dbx-host",
      type: "response",
      id: "11",
      result: [
        { id: "conn-1", name: "MySQL Main" },
        { id: "conn-2", name: "PG Replica" },
      ],
    });
  });

  it("host.getConnections accepts host.connections::read alias", async () => {
    const messages: any[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const listAllConnections = vi.fn(() => [{ id: "c1", name: "Test", dbType: "sqlite", dialect: "sqlite", connected: true, isConnected: true, readOnly: false }]);
    const bridge = new PluginHostBridge(plugin(["host.connections::read"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      listAllConnections,
    });

    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "alias-1", method: "host.getConnections", params: {} },
    } as MessageEvent);
    await vi.waitFor(() => expect(listAllConnections).toHaveBeenCalled());
    expect(messages[0]).toMatchObject({ source: "dbx-host", type: "response", id: "alias-1", result: [{ id: "c1", name: "Test" }] });
  });

  it("rejects host.getConnections when host.connections:read is not declared", async () => {
    const messages: any[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const bridge = new PluginHostBridge(plugin(["host.workbench"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      listAllConnections: vi.fn(),
    });

    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "err-1", method: "host.getConnections", params: {} },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages.length).toBe(1));
    expect(messages[0]).toMatchObject({
      source: "dbx-host",
      type: "response",
      id: "err-1",
      error: expect.stringContaining("host.connections:read"),
    });
  });

  it.each([
    { permissions: ["host.connections:read"], available: true, error: /host\.connections:edit/ },
    { permissions: ["host.connections:edit"], available: false, error: /unavailable/ },
  ])("rejects edit requests without the permission and a dialog host ($permissions, $available)", async ({ permissions, available, error }) => {
    const postMessage = vi.fn();
    const target = { postMessage } as unknown as Window;
    const editor = { getFields: vi.fn(), openEdit: vi.fn() };
    const bridge = new PluginHostBridge(plugin(permissions), workbench, {}, () => target, { invoke: vi.fn(), notify: vi.fn(), sendBinary: vi.fn(), readAsset: vi.fn(), connectionEditor: available ? editor : undefined });
    bridge.sendInit();
    expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ capabilities: expect.objectContaining({ connectionEditApi: false }) }), "*");
    for (const method of ["host.getConnectionEditFields", "host.openConnectionEdit"]) {
      bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "request", id: method, method, params: { connectionId: "conn-1" } } } as MessageEvent);
      await vi.waitFor(() => expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ id: method, error: expect.stringMatching(error) }), "*"));
    }
    expect(editor.getFields).not.toHaveBeenCalled();
    expect(editor.openEdit).not.toHaveBeenCalled();
  });

  it.each([
    { connectionId: "", fields: { password: "fresh-secret" } },
    { connectionId: "conn-1", fields: [] },
    { connectionId: "conn-1", fields: new Map([["password", "fresh-secret"]]) },
    { connectionId: "conn-1", fields: { password: "fresh-secret", host: "https://elsewhere.test" } },
    { connectionId: "conn-1", fields: { port: 65536 } },
    { connectionId: "conn-1", fields: { read_only: false } },
    { connectionId: "conn-1", fields: { password: "__DBX_SAVED_CREDENTIAL__:fresh-secret" } },
    { connectionId: "conn-1", fields: { username: 42, password: "fresh-secret" } },
    { connectionId: "conn-1", fields: { password: "fresh-secret".repeat(400) } },
    { connectionId: "conn-1", fields: { password: "fresh-secret" }, autoSave: true },
  ])("rejects malformed or out-of-scope connection edits without exposing credentials (%#)", async (params) => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const editor = { getFields: vi.fn(), openEdit: vi.fn() };
    const bridge = new PluginHostBridge(plugin(["host.connections:edit"]), workbench, {}, () => target, { invoke: vi.fn(), notify: vi.fn(), sendBinary: vi.fn(), readAsset: vi.fn(), connectionEditor: editor });
    bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "request", id: "invalid-edit", method: "host.openConnectionEdit", params } } as MessageEvent);
    await vi.waitFor(() => expect(messages[0]).toMatchObject({ id: "invalid-edit", error: expect.any(String) }));
    expect(editor.openEdit).not.toHaveBeenCalled();
    expect(JSON.stringify(messages)).not.toContain("fresh-secret");
  });

  it("streams downloads under the owning plugin, scopes cancellation and reports native capability", async () => {
    const messages: any[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    let finish!: (value: null) => void;
    const downloadFile = vi.fn((_pluginId, _request, onProgress) => {
      onProgress({ downloadId: "download-1", sent: 300 * 1024 * 1024 });
      return new Promise<null>((resolve) => {
        finish = resolve;
      });
    });
    const cancelDownload = vi.fn().mockResolvedValue(undefined);
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      downloadFile,
      cancelDownload,
    });
    const send = (id: string, method: string, params: unknown) => bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "request", id, method, params } } as MessageEvent);
    bridge.sendInit();
    expect(messages[0].capabilities.downloadFile).toBe(true);
    send("open", "host.downloadFile", { downloadId: "download-1", fileName: "report.bin", params: { uri: "s3://bucket/report.bin" }, pluginId: "other" });
    await vi.waitFor(() => expect(downloadFile).toHaveBeenCalledOnce());
    expect(downloadFile.mock.calls[0][0]).toBe("sample");
    expect(messages.some((message) => message.method === "host.download.progress" && message.params.sent === 300 * 1024 * 1024)).toBe(true);
    send("other", "host.cancelDownload", { downloadId: "someone-else" });
    expect(cancelDownload).not.toHaveBeenCalled();
    send("cancel", "host.cancelDownload", { downloadId: "download-1" });
    await vi.waitFor(() => expect(cancelDownload).toHaveBeenCalledWith("sample", "download-1"));
    finish(null);
    await vi.waitFor(() => expect(messages.some((message) => message.id === "open" && message.result === null)).toBe(true));
  });

  it("cancels unfinished native downloads when the workbench is disposed", async () => {
    const target = { postMessage: vi.fn() } as unknown as Window;
    const cancelDownload = vi.fn().mockResolvedValue(undefined);
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      downloadFile: vi.fn(() => new Promise<null>(() => {})),
      cancelDownload,
    });
    bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "request", id: "open", method: "host.downloadFile", params: { downloadId: "owned", params: {} } } } as MessageEvent);
    bridge.dispose();
    expect(cancelDownload).toHaveBeenCalledWith("sample", "owned");
  });

  it("does not advertise native downloads on legacy or web hosts", async () => {
    const messages: any[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, { invoke: vi.fn(), notify: vi.fn(), sendBinary: vi.fn(), readAsset: vi.fn() });
    bridge.sendInit();
    expect(messages[0].capabilities.downloadFile).toBe(false);
    bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "request", id: "open", method: "host.downloadFile", params: {} } } as MessageEvent);
    await vi.waitFor(() => expect(messages[1].error).toContain("desktop host"));
  });
  it("opens the built-in AI conversation only with the declared permission and host-owned identity", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const openAiConversation = vi.fn().mockResolvedValue(undefined);
    const api = { invoke: vi.fn(), notify: vi.fn(), sendBinary: vi.fn(), readAsset: vi.fn(), openAiConversation };
    const request = { source: "dbx-plugin", version: 1, type: "request", id: "ai", method: "host.ai.openConversation", params: { title: "自选分析", prompt: "分析", context: { snapshotId: "s1" }, send: true, pluginId: "forged" } };
    const denied = new PluginHostBridge(plugin(), workbench, {}, () => target, api);
    denied.handleWindowMessage({ source: target, data: request } as MessageEvent);
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0]).toMatchObject({ error: "Plugin has not declared permission 'host.ai'" });
    expect(openAiConversation).not.toHaveBeenCalled();

    const allowed = new PluginHostBridge(plugin(["host.ai"]), workbench, {}, () => target, api);
    allowed.handleWindowMessage({ source: target, data: request } as MessageEvent);
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(openAiConversation).toHaveBeenCalledWith({ context: { pluginId: "sample", pluginName: "Sample", title: "自选分析", capturedAt: expect.any(String), data: { snapshotId: "s1" } }, prompt: "分析", send: true });
    expect(messages[1]).toMatchObject({ id: "ai", result: null });
    expect(api.invoke).not.toHaveBeenCalled();
  });

  it("advertises the ai capability group in the init message", () => {
    const messages: any[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const withAi = new PluginHostBridge(plugin(["host.ai"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      openAiConversation: vi.fn().mockResolvedValue(undefined),
    });
    withAi.sendInit();
    expect(messages[0].capabilities.ai).toBe(true);

    messages.length = 0;
    const withoutAdapter = new PluginHostBridge(plugin(["host.ai"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
    });
    withoutAdapter.sendInit();
    expect(messages[0].capabilities.ai).toBe(false);
  });

  it("does not publish recommendation defaults without the host.ai permission", () => {
    const updates: unknown[] = [];
    const target = { postMessage: vi.fn() } as unknown as Window;
    const contribution = {
      ...workbench,
      ai: { recommendations: [{ id: "health", label: "Health", prompt: "Check health" }] },
    } as PluginWorkbenchContribution;
    new PluginHostBridge(plugin([], [contribution]), contribution, { workbenchId: "wb-1" }, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      setAiRecommendations: (update) => updates.push(update),
    });
    expect(updates).toHaveLength(0);
  });

  it("publishes manifest and runtime AI recommendations per workbench instance", async () => {
    const messages: any[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const updates: any[] = [];
    const contribution = {
      ...workbench,
      ai: { recommendations: [{ id: "health", label: "Inspect {{resource.name}}", prompt: "Check {{resource.name}}", order: 1 }] },
    } as PluginWorkbenchContribution;
    const bridge = new PluginHostBridge(plugin(["host.ai"], [contribution]), contribution, { workbenchId: "wb-1", connectionId: "conn-1", resource: { name: "orders" } }, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      openAiConversation: vi.fn().mockResolvedValue(undefined),
      setAiRecommendations: (update) => updates.push(update),
    });

    expect(updates[0]).toMatchObject({ workbenchId: "wb-1", items: [{ label: "Inspect orders", prompt: "Check orders" }] });
    bridge.handleWindowMessage({
      source: target,
      data: {
        source: "dbx-plugin",
        version: 1,
        type: "request",
        id: "set",
        method: "host.ai.setRecommendations",
        params: { context: { connectionId: "other-connection", resource: { name: "customers" } }, items: [{ id: "custom", label: "Review {{resource.name}}", prompt: "Review {{resource.name}}" }] },
      },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages.some((message) => message.id === "set" && message.result === null)).toBe(true));
    expect(updates[updates.length - 1]).toMatchObject({
      pluginId: "sample",
      pluginName: "Sample",
      workbenchId: "wb-1",
      context: { connectionId: "conn-1", resource: { name: "customers" } },
      items: [{ label: "Review customers", prompt: "Review customers" }],
    });

    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "clear", method: "host.ai.clearRecommendations", params: {} },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages.some((message) => message.id === "clear" && message.result === null)).toBe(true));
    expect(updates[updates.length - 1]).toMatchObject({ workbenchId: "wb-1", items: [] });
  });

  it("rejects malformed runtime recommendation placeholders", async () => {
    const messages: any[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const bridge = new PluginHostBridge(plugin(["host.ai"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      openAiConversation: vi.fn().mockResolvedValue(undefined),
      setAiRecommendations: vi.fn(),
    });
    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "bad", method: "host.ai.setRecommendations", params: { context: {}, items: [{ id: "bad", label: "Inspect {{resource..name}}", prompt: "Check" }] } },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages[0]?.error).toContain("invalid placeholder"));
  });

  it("binds backend calls to the owning plugin identity", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const invoke = vi.fn().mockResolvedValue({ ok: true });
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, {
      invoke,
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
    });

    expect(
      bridge.handleWindowMessage({
        source: target,
        data: { source: "dbx-plugin", version: 1, type: "request", id: "1", method: "backend.invoke", params: { method: "sample/hello", params: { name: "DBX" } } },
      } as MessageEvent),
    ).toBe(true);
    await vi.waitFor(() => expect(messages).toHaveLength(1));

    expect(invoke).toHaveBeenCalledWith("sample", "sample/hello", { name: "DBX" }, undefined);
    expect(messages[0]).toMatchObject({ source: "dbx-host", type: "response", id: "1", result: { ok: true } });
  });

  it("sends the current DBX locale in the init message", () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const bridge = new PluginHostBridge(
      plugin(),
      workbench,
      { connectionId: "connection" },
      () => target,
      {
        invoke: vi.fn(),
        notify: vi.fn(),
        sendBinary: vi.fn(),
        readAsset: vi.fn(),
      },
      "zh-CN",
    );

    bridge.sendInit();

    expect(messages[0]).toMatchObject({ source: "dbx-host", type: "init", locale: "zh-CN", context: { connectionId: "connection" } });
  });

  it("runs onReinit before the init message when the iframe reloads", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
    });
    const ready = () => bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "ready" } } as MessageEvent);

    const order: string[] = [];
    bridge.onReinit = () =>
      new Promise<void>((resolve) => {
        order.push("reinit");
        setTimeout(resolve, 5);
      });
    const originalPost = target.postMessage.bind(target);
    (target as { postMessage: (m: unknown) => void }).postMessage = (message: unknown) => {
      if ((message as { type?: string }).type === "init") order.push("init");
      originalPost(message);
    };

    expect(ready()).toBe(true);
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(order).toEqual(["reinit", "init"]);
  });

  it("initializes only once when ready is repeated for the same bridge", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
    });
    const onReinit = vi.fn();
    bridge.onReinit = onReinit;
    const ready = () => bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "ready" } } as MessageEvent);

    ready();
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    ready();

    expect(onReinit).toHaveBeenCalledTimes(1);
    expect(messages).toHaveLength(1);
  });

  it("snapshots nested Vue reactive context values before sending them to the plugin", () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const context = {
      connectionId: "connection",
      values: reactive({ path: "/tmp", options: readonly({ recursive: true }) }),
    };
    const bridge = new PluginHostBridge(plugin(), workbench, context, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
    });

    bridge.sendInit();

    expect(messages[0]).toMatchObject({
      type: "init",
      context: { connectionId: "connection", values: { path: "/tmp", options: { recursive: true } } },
    });
    expect((messages[0] as { context: typeof context }).context).not.toBe(context);
  });

  it("reports unsupported plugin context values", () => {
    expect(
      () =>
        new PluginHostBridge(plugin(), workbench, { value: () => undefined }, () => null, {
          invoke: vi.fn(),
          notify: vi.fn(),
          sendBinary: vi.fn(),
          readAsset: vi.fn(),
        }),
    ).toThrow("Plugin workbench context contains an unsupported value");
  });

  it("rejects circular and oversized plugin contexts", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(
      () =>
        new PluginHostBridge(plugin(), workbench, circular, () => null, {
          invoke: vi.fn(),
          notify: vi.fn(),
          sendBinary: vi.fn(),
          readAsset: vi.fn(),
        }),
    ).toThrow("circular reference");

    expect(
      () =>
        new PluginHostBridge(plugin(), workbench, { value: "x".repeat(2 * 1024 * 1024) }, () => null, {
          invoke: vi.fn(),
          notify: vi.fn(),
          sendBinary: vi.fn(),
          readAsset: vi.fn(),
        }),
    ).toThrow("exceeds");
  });

  it("sends the opened contribution id for a result-view surface in the init message", () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    // The plugin has a single UI entrypoint, so the contribution id is the only
    // signal telling its UI which declared surface was opened.
    const bridge = new PluginHostBridge(plugin(), resultView, { connectionId: "connection", sql: "SELECT 1" }, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
    });

    bridge.sendInit();

    expect(messages[0]).toMatchObject({ source: "dbx-host", type: "init", pluginId: "sample", contributionId: "sample.graph", context: { connectionId: "connection", sql: "SELECT 1" } });
  });

  it("rejects privileged host calls without manifest permission", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      openWorkbench: vi.fn(),
    });
    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "2", method: "host.openWorkbench", params: { contributionId: "sample.other" } },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0]).toMatchObject({ id: "2", error: "Plugin has not declared permission 'host.workbench'" });
  });

  it("passes forceNew through host.openWorkbench and defaults it to false", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const openWorkbench = vi.fn();
    const bridge = new PluginHostBridge(plugin(["host.workbench"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      openWorkbench,
    });
    const request = (id: string, params: unknown) =>
      bridge.handleWindowMessage({
        source: target,
        data: { source: "dbx-plugin", version: 1, type: "request", id, method: "host.openWorkbench", params },
      } as MessageEvent);

    request("new", { contributionId: "sample.other", context: { connectionId: "c1" }, forceNew: true });
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(openWorkbench).toHaveBeenNthCalledWith(1, "sample", "sample.other", { connectionId: "c1" }, { forceNew: true });
    expect(messages[0]).toMatchObject({ id: "new", result: null });

    request("default", { contributionId: "sample.other" });
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(openWorkbench).toHaveBeenNthCalledWith(2, "sample", "sample.other", undefined, { forceNew: false });
  });

  it("rejects host.setTitle and host.getTitle without host.workbench permission", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      setTitle: vi.fn(),
      getTitle: vi.fn(),
    });

    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "t1", method: "host.setTitle", params: { title: "Custom Title" } },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0]).toMatchObject({ id: "t1", error: "Plugin has not declared permission 'host.workbench'" });

    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "t2", method: "host.getTitle" },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(messages[1]).toMatchObject({ id: "t2", error: "Plugin has not declared permission 'host.workbench'" });
  });

  it("handles host.setTitle and host.getTitle with host.workbench permission", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const setTitle = vi.fn();
    const getTitle = vi.fn(() => "Current Title");
    const bridge = new PluginHostBridge(plugin(["host.workbench"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      setTitle,
      getTitle,
    });

    const request = (id: string, method: string, params?: unknown) =>
      bridge.handleWindowMessage({
        source: target,
        data: { source: "dbx-plugin", version: 1, type: "request", id, method, params },
      } as MessageEvent);

    request("set-1", "host.setTitle", { title: "  My Tab  " });
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(setTitle).toHaveBeenLastCalledWith("My Tab");
    expect(messages[0]).toMatchObject({ id: "set-1", result: null });

    request("set-2", "host.setTitle", { title: null });
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(setTitle).toHaveBeenLastCalledWith(null);

    request("set-3", "host.setTitle", { title: "   " });
    await vi.waitFor(() => expect(messages).toHaveLength(3));
    expect(setTitle).toHaveBeenLastCalledWith(null);

    request("get-1", "host.getTitle");
    await vi.waitFor(() => expect(messages).toHaveLength(4));
    expect(getTitle).toHaveBeenCalled();
    expect(messages[3]).toMatchObject({ id: "get-1", result: "Current Title" });
  });

  it("routes host.executeCommand to the surface handler scoped to the calling plugin", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const executeCommand = vi.fn(() => ({ error: "Command 'sample.open-panel' is disabled by enablement" }));
    const bridge = new PluginHostBridge(plugin(["host.workbench"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      executeCommand,
    });
    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "3", method: "host.executeCommand", params: { commandId: "open-panel", context: { connectionId: "c1" } } },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(executeCommand).toHaveBeenCalledWith("sample", "open-panel", { connectionId: "c1" });
    // Expected business outcomes resolve as a result (no rejection) so webviews
    // can surface a notice instead of catching.
    expect(messages[0]).toMatchObject({ id: "3", result: { error: "Command 'sample.open-panel' is disabled by enablement" } });
  });

  it("normalizes a void executeCommand handler to an empty result object", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const executeCommand = vi.fn();
    const bridge = new PluginHostBridge(plugin(["host.workbench"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      executeCommand,
    });
    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "4", method: "host.executeCommand", params: { commandId: "open-panel" } },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(executeCommand).toHaveBeenCalledWith("sample", "open-panel", undefined);
    expect(messages[0]).toMatchObject({ id: "4", result: {} });
  });

  it("host.executeCommand requires the host.workbench permission", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const executeCommand = vi.fn();
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      executeCommand,
    });
    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "5", method: "host.executeCommand", params: { commandId: "open-panel" } },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0]).toMatchObject({ id: "5", error: "Plugin has not declared permission 'host.workbench'" });
    expect(executeCommand).not.toHaveBeenCalled();
  });

  it("reopens a plugin connection through host.reopenConnection", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const reopenConnection = vi.fn().mockResolvedValue(undefined);
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      reopenConnection,
    });
    const request = (id: string, params: unknown) =>
      bridge.handleWindowMessage({
        source: target,
        data: { source: "dbx-plugin", version: 1, type: "request", id, method: "host.reopenConnection", params },
      } as MessageEvent);

    request("reopen", { connectionId: "9f1c2a34-0000-4000-8000-abcdef012345" });
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(reopenConnection).toHaveBeenCalledWith("sample", "9f1c2a34-0000-4000-8000-abcdef012345");
    expect(messages[0]).toMatchObject({ id: "reopen", result: { ok: true } });

    // Missing/invalid connectionId is rejected before reaching the host.
    request("missing", {});
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(messages[1]).toMatchObject({ id: "missing" });
    expect((messages[1] as { error?: string }).error).toContain("connectionId");

    // Host-side failures (connection missing, not plugin-backed, connect
    // failed) surface as the request error so the plugin can show them.
    reopenConnection.mockRejectedValueOnce(new Error("Connection is not plugin-backed"));
    request("not-plugin", { connectionId: "mysql-1" });
    await vi.waitFor(() => expect(messages).toHaveLength(3));
    expect(messages[2]).toMatchObject({ id: "not-plugin", error: "Connection is not plugin-backed" });
  });

  // --- Plugin plan Host API (#9675) ----------------------------------------

  const planCapabilities = {
    dbType: "postgres",
    dbVersion: "15.19",
    supports: { estimatedPlan: true },
    limits: { maxTimeoutMs: 60_000, maxPlanBytes: 4 * 1024 * 1024 },
  };

  function planCall(bridge: PluginHostBridge, target: Window, method: string, params: unknown, id: string): void {
    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id, method, params },
    } as MessageEvent);
  }

  function planHost() {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const getPlanCapabilities = vi.fn().mockResolvedValue(planCapabilities);
    const explainPlan = vi.fn().mockResolvedValue({
      dbType: "postgres",
      format: "json",
      rawPlan: [{ Plan: { "Node Type": "Seq Scan" } }],
      truncated: false,
      warnings: [],
    });
    return { messages, target, getPlanCapabilities, explainPlan };
  }

  it("requires host.plans:read before any plan call", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const getPlanCapabilities = vi.fn();
    const explainPlan = vi.fn();
    // Permission is the only gate: an undeclared plugin must not reach the host
    // even when the host could serve the request.
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      getPlanCapabilities,
      explainPlan,
    });

    planCall(bridge, target, "host.getPlanCapabilities", { connectionId: "c1" }, "caps");
    planCall(bridge, target, "host.explainPlan", { connectionId: "c1", sql: "SELECT 1", mode: "estimated" }, "plan");
    await vi.waitFor(() => expect(messages).toHaveLength(2));

    expect(messages[0]).toMatchObject({ id: "caps", error: "Plugin has not declared permission 'host.plans:read'" });
    expect(messages[1]).toMatchObject({ id: "plan", error: "Plugin has not declared permission 'host.plans:read'" });
    expect(getPlanCapabilities).not.toHaveBeenCalled();
    expect(explainPlan).not.toHaveBeenCalled();
  });

  it("dispatches an estimated plan request and returns the raw plan", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const getPlanCapabilities = vi.fn().mockResolvedValue(planCapabilities);
    const explainPlan = vi.fn().mockResolvedValue({
      dbType: "postgres",
      format: "json",
      rawPlan: [{ Plan: { "Node Type": "Seq Scan" } }],
      truncated: true,
      warnings: ["plan_truncated"],
    });
    const bridge = new PluginHostBridge(plugin(["host.plans:read"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      getPlanCapabilities,
      explainPlan,
    });

    planCall(bridge, target, "host.getPlanCapabilities", { connectionId: "  c1  " }, "caps");
    planCall(bridge, target, "host.explainPlan", { connectionId: "c1", database: "app", schema: "  ", sql: "  SELECT * FROM orders  ", mode: "estimated", timeoutMs: 1_500.4 }, "plan");
    await vi.waitFor(() => expect(messages).toHaveLength(2));

    expect(getPlanCapabilities).toHaveBeenCalledWith("c1");
    // The plugin never sends EXPLAIN text: the host receives the source SQL,
    // trimmed, with blank scopes dropped rather than forwarded as empty strings.
    expect(explainPlan).toHaveBeenCalledWith({ connectionId: "c1", database: "app", sql: "SELECT * FROM orders", mode: "estimated", timeoutMs: 1_500 });
    expect(messages[0]).toMatchObject({ id: "caps", result: planCapabilities });
    expect(messages[1]).toMatchObject({
      id: "plan",
      result: { dbType: "postgres", format: "json", truncated: true, warnings: ["plan_truncated"] },
    });
  });

  it("refuses every plan mode other than estimated", async () => {
    const { messages, target, explainPlan } = planHost();
    const bridge = new PluginHostBridge(plugin(["host.plans:read"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      explainPlan,
    });

    // Actual plans execute the statement, so an unexpected mode is refused
    // rather than silently downgraded to an estimated one.
    for (const [id, mode] of [
      ["actual", "actual"],
      ["analyze", "analyze"],
      ["case", "Estimated"],
      ["missing", undefined],
    ] as const) {
      planCall(bridge, target, "host.explainPlan", { connectionId: "c1", sql: "SELECT 1", mode }, id);
    }
    await vi.waitFor(() => expect(messages).toHaveLength(4));

    for (const message of messages) {
      expect(message).toMatchObject({ error: 'host.explainPlan serves mode "estimated" only' });
    }
    expect(explainPlan).not.toHaveBeenCalled();
  });

  it("rejects malformed plan requests before they reach the host", async () => {
    const { messages, target, getPlanCapabilities, explainPlan } = planHost();
    const bridge = new PluginHostBridge(plugin(["host.plans:read"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      getPlanCapabilities,
      explainPlan,
    });

    const cases: [string, string, unknown, string][] = [
      ["caps-missing", "host.getPlanCapabilities", {}, "connectionId"],
      ["caps-blank", "host.getPlanCapabilities", { connectionId: "   " }, "connectionId"],
      ["caps-type", "host.getPlanCapabilities", { connectionId: 7 }, "connectionId"],
      ["caps-long", "host.getPlanCapabilities", { connectionId: "c".repeat(257) }, "connectionId"],
      ["sql-missing", "host.explainPlan", { connectionId: "c1", mode: "estimated" }, "sql"],
      ["sql-blank", "host.explainPlan", { connectionId: "c1", sql: "  \n ", mode: "estimated" }, "sql"],
      ["sql-long", "host.explainPlan", { connectionId: "c1", sql: "x".repeat(200_001), mode: "estimated" }, "sql"],
      ["scope-type", "host.explainPlan", { connectionId: "c1", sql: "SELECT 1", mode: "estimated", database: 1 }, "database"],
      ["timeout-type", "host.explainPlan", { connectionId: "c1", sql: "SELECT 1", mode: "estimated", timeoutMs: "soon" }, "timeoutMs"],
      ["timeout-nan", "host.explainPlan", { connectionId: "c1", sql: "SELECT 1", mode: "estimated", timeoutMs: Number.NaN }, "timeoutMs"],
    ];
    for (const [id, method, params] of cases) planCall(bridge, target, method, params, id);
    planCall(bridge, target, "host.explainPlan", "not an object", "params-object");
    await vi.waitFor(() => expect(messages).toHaveLength(cases.length + 1));

    cases.forEach(([id, , , expected], index) => {
      expect(messages[index]).toMatchObject({ id });
      expect((messages[index] as { error?: string }).error).toContain(expected);
    });
    expect(messages[cases.length]).toMatchObject({ id: "params-object", error: "host.explainPlan params must be an object" });
    expect(getPlanCapabilities).not.toHaveBeenCalled();
    expect(explainPlan).not.toHaveBeenCalled();
  });

  it("clamps the requested plan timeout to the host ceiling", async () => {
    const { messages, target, explainPlan } = planHost();
    const bridge = new PluginHostBridge(plugin(["host.plans:read"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      explainPlan,
    });

    planCall(bridge, target, "host.explainPlan", { connectionId: "c1", sql: "SELECT 1", mode: "estimated", timeoutMs: 10 * 60_000 }, "huge");
    planCall(bridge, target, "host.explainPlan", { connectionId: "c1", sql: "SELECT 1", mode: "estimated", timeoutMs: -5 }, "tiny");
    planCall(bridge, target, "host.explainPlan", { connectionId: "c1", sql: "SELECT 1", mode: "estimated" }, "absent");
    await vi.waitFor(() => expect(messages).toHaveLength(3));

    expect(explainPlan.mock.calls[0][0].timeoutMs).toBe(60_000);
    expect(explainPlan.mock.calls[1][0].timeoutMs).toBe(1);
    // No timeout is a host decision; the bridge must not invent one.
    expect(explainPlan.mock.calls[2][0]).not.toHaveProperty("timeoutMs");
  });

  it("advertises the plan API only when the host can serve it", async () => {
    const messages: any[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const base = { invoke: vi.fn(), notify: vi.fn(), sendBinary: vi.fn(), readAsset: vi.fn() };

    const capable = new PluginHostBridge(plugin(["host.plans:read"]), workbench, {}, () => target, {
      ...base,
      getPlanCapabilities: vi.fn().mockResolvedValue(planCapabilities),
      explainPlan: vi.fn().mockResolvedValue({ dbType: "postgres", format: "json", rawPlan: {}, truncated: false, warnings: [] }),
    });
    capable.sendInit();
    expect(messages[0].capabilities).toMatchObject({ planApi: true });

    // An older host omits the adapters: the plugin must see planApi false and
    // get an explicit failure instead of a silent no-op.
    const legacy = new PluginHostBridge(plugin(["host.plans:read"]), workbench, {}, () => target, { ...base });
    legacy.sendInit();
    expect(messages[1].capabilities).toMatchObject({ planApi: false });
    planCall(legacy, target, "host.getPlanCapabilities", { connectionId: "c1" }, "legacy");
    await vi.waitFor(() => expect(messages).toHaveLength(3));
    expect(messages[2]).toMatchObject({ id: "legacy", error: "Host plan API is unavailable" });
  });

  it("requires host.schema:read, normalizes table identity, and serves narrow metadata", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const getTableMetadata = vi.fn().mockResolvedValue({
      columns: [{ name: "id", dataType: "integer", nullable: false }],
      fieldCapabilities: { length: "unknown", precision: "unknown", scale: "unknown", default: "unknown" },
    });
    const base = { invoke: vi.fn(), notify: vi.fn(), sendBinary: vi.fn(), readAsset: vi.fn(), getTableMetadata };

    const denied = new PluginHostBridge(plugin(), workbench, {}, () => target, base);
    planCall(denied, target, "host.getTableMetadata", { connectionId: "c1", table: "users" }, "denied");
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0]).toMatchObject({ id: "denied", error: "Plugin has not declared permission 'host.schema:read'" });
    expect(getTableMetadata).not.toHaveBeenCalled();

    const allowed = new PluginHostBridge(plugin(["host.schema:read"]), workbench, {}, () => target, base);
    allowed.sendInit();
    planCall(allowed, target, "host.getTableMetadata", { connectionId: "  c1  ", database: " app ", schema: "   ", table: " users " }, "metadata");
    await vi.waitFor(() => expect(messages).toHaveLength(3));

    expect(getTableMetadata).toHaveBeenCalledWith({ connectionId: "c1", database: "app", table: "users" });
    expect(messages[2]).toMatchObject({ id: "metadata", result: expect.objectContaining({ columns: expect.any(Array) }) });
  });

  it("rejects malformed table metadata contexts and advertises the adapter capability", async () => {
    const messages: any[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const getTableMetadata = vi.fn();
    const bridge = new PluginHostBridge(plugin(["host.schema:read"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      getTableMetadata,
    });
    bridge.sendInit();
    expect(messages[0].capabilities).toMatchObject({ schemaMetadataApi: true });

    const cases: [string, unknown, string][] = [
      ["missing-connection", { table: "users" }, "connectionId"],
      ["blank-connection", { connectionId: " ", table: "users" }, "connectionId"],
      ["missing-table", { connectionId: "c1" }, "table"],
      ["table-type", { connectionId: "c1", table: 7 }, "table"],
      ["identifier-long", { connectionId: "c1", table: "x".repeat(257) }, "table"],
      ["scope-type", { connectionId: "c1", table: "users", schema: 1 }, "schema"],
    ];
    for (const [id, params] of cases) planCall(bridge, target, "host.getTableMetadata", params, id);
    planCall(bridge, target, "host.getTableMetadata", "not an object", "params-object");
    await vi.waitFor(() => expect(messages).toHaveLength(cases.length + 2));

    cases.forEach(([id, , expected], index) => {
      expect(messages[index + 1]).toMatchObject({ id });
      expect(messages[index + 1].error).toContain(expected);
    });
    expect(messages[messages.length - 1]).toMatchObject({ id: "params-object", error: "host.getTableMetadata params must be an object" });
    expect(getTableMetadata).not.toHaveBeenCalled();

    const legacyMessages: any[] = [];
    const legacyTarget = { postMessage: (message: unknown) => legacyMessages.push(message) } as unknown as Window;
    const legacy = new PluginHostBridge(plugin(["host.schema:read"]), workbench, {}, () => legacyTarget, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
    });
    legacy.sendInit();
    expect(legacyMessages[0].capabilities).toMatchObject({ schemaMetadataApi: false });
    planCall(legacy, legacyTarget, "host.getTableMetadata", { connectionId: "c1", table: "users" }, "legacy");
    await vi.waitFor(() => expect(legacyMessages).toHaveLength(2));
    expect(legacyMessages[1]).toMatchObject({ id: "legacy", error: "Host schema metadata API is unavailable" });
  });

  it.each(["Connection session is not open for the requested database", "Query canceled", "metadata provider denied", "DBX metadata pool is busy; please retry"])("forwards schema metadata failures without retrying: %s", async (error) => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const getTableMetadata = vi.fn().mockRejectedValue(new Error(error));
    const bridge = new PluginHostBridge(plugin(["host.schema:read"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      getTableMetadata,
    });
    planCall(bridge, target, "host.getTableMetadata", { connectionId: "c1", table: "users" }, "failure");
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0]).toMatchObject({ id: "failure", error });
    expect(getTableMetadata).toHaveBeenCalledTimes(1);
  });

  it("opens only the owning plugin filesystem with explicit permission", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const openFilesystem = vi.fn();
    const bridge = new PluginHostBridge(plugin(["host.filesystem"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      openFilesystem,
    });
    bridge.handleWindowMessage({
      source: target,
      data: {
        source: "dbx-plugin",
        version: 1,
        type: "request",
        id: "filesystem",
        method: "host.openFilesystem",
        params: { providerId: "sample.files", context: { connectionId: "connection" } },
      },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages).toHaveLength(1));

    expect(openFilesystem).toHaveBeenCalledWith("sample", "sample.files", { connectionId: "connection" });
    expect(messages[0]).toMatchObject({ id: "filesystem", result: null });
  });

  it("forwards events and binary traffic only with declared permissions", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const sendBinary = vi.fn().mockResolvedValue(undefined);
    const bridge = new PluginHostBridge(plugin(["host.events", "host.binary"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary,
      readAsset: vi.fn(),
    });

    bridge.forwardEvent({ pluginId: "sample", method: "sample/progress", params: { value: 50 } });
    bridge.forwardBinary({ pluginId: "sample", channel: "pty", dataBase64: "AQI=" });
    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "3", method: "backend.sendBinary", params: { channel: "pty", dataBase64: "AQI=" } },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages).toHaveLength(3));

    expect(messages[0]).toMatchObject({ type: "event", method: "sample/progress" });
    expect(messages[1]).toMatchObject({ type: "binary", channel: "pty" });
    expect(sendBinary).toHaveBeenCalledWith("sample", "pty", "AQI=");
    expect(messages[2]).toMatchObject({ type: "response", id: "3", result: null });
  });

  it("returns delayed responses to the iframe that issued the request", async () => {
    const firstMessages: unknown[] = [];
    const secondMessages: unknown[] = [];
    const first = { postMessage: (message: unknown) => firstMessages.push(message) } as unknown as Window;
    const second = { postMessage: (message: unknown) => secondMessages.push(message) } as unknown as Window;
    let current = first;
    let resolveInvoke: (value: unknown) => void = () => {};
    const invoke = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveInvoke = resolve;
        }),
    );
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => current, {
      invoke,
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
    });

    bridge.handleWindowMessage({
      source: first,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "4", method: "backend.invoke", params: { method: "sample/slow" } },
    } as MessageEvent);
    current = second;
    resolveInvoke({ ok: true });
    await vi.waitFor(() => expect(firstMessages).toHaveLength(1));

    expect(firstMessages[0]).toMatchObject({ type: "response", id: "4", result: { ok: true } });
    expect(secondMessages).toHaveLength(0);
  });

  it("pushes context and locale updates without rebuilding the iframe", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const bridge = new PluginHostBridge(plugin(), workbench, { connectionId: "first" }, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
    });

    bridge.updateContext({ connectionId: "second", values: { path: "/tmp" } });
    bridge.updateLocale("ja");

    expect(messages[0]).toMatchObject({ source: "dbx-host", type: "context", context: { connectionId: "second" } });
    expect(messages[1]).toMatchObject({ source: "dbx-host", type: "env", locale: "ja" });

    bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "request", id: "ctx", method: "host.getContext" } } as MessageEvent);
    await vi.waitFor(() => expect(messages).toHaveLength(3));
    expect(messages[2]).toMatchObject({ type: "response", id: "ctx", result: { connectionId: "second", values: { path: "/tmp" } } });
  });

  it("accepts zero-copy binary requests and forwards binary frames as raw buffers", async () => {
    const messages: unknown[] = [];
    const target = {
      postMessage: (message: unknown, _origin?: string, _transfer?: Transferable[]) => messages.push(message),
    } as unknown as Window;
    const sendBinary = vi.fn().mockResolvedValue(undefined);
    const bridge = new PluginHostBridge(plugin(["host.binary"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary,
      readAsset: vi.fn(),
    });

    bridge.forwardBinary({ pluginId: "sample", channel: "pty", dataBase64: "AQID" });
    expect(messages[0]).toMatchObject({ type: "binary", channel: "pty" });
    expect((messages[0] as { data: ArrayBuffer }).data).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(new Uint8Array((messages[0] as { data: ArrayBuffer }).data))).toEqual([1, 2, 3]);

    const bytes = new Uint8Array([4, 5, 6]).buffer;
    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "bin", method: "backend.sendBinary", params: { channel: "pty" }, data: bytes },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(sendBinary).toHaveBeenCalledWith("sample", "pty", "BAUG");
    expect(messages[1]).toMatchObject({ type: "response", id: "bin", result: null });
  });

  it("rejects binary transfer requests without the host.binary permission", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
    });
    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "denied", method: "backend.sendBinary", params: { channel: "pty" }, data: new Uint8Array([1]).buffer },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0]).toMatchObject({ id: "denied", error: "Plugin has not declared permission 'host.binary'" });
  });

  it("injects the SDK, the official UI kit, and a restrictive sandbox CSP", () => {
    const document = pluginSandboxDocument("<html><head></head><body>Hello</body></html>");
    expect(document).toContain("window.dbxPlugin");
    expect(document).toContain("get locale() { return locale; }");
    expect(document).toContain("openFilesystem");
    expect(document).toContain("saveFile");
    expect(document).toContain("copy");
    expect(document).toContain("document.dispatchEvent(new CustomEvent('dbx-plugin-env'");
    expect(document).toContain("shortcut: 'closeTab'");
    expect(document).toContain("connect-src 'none'");
    expect(document).toContain(".dbx-btn");
    expect(document).toContain("var(--color-background");
  });

  it("keeps form-action 'none' while declared network origins stay in connect-src", () => {
    // `allow-forms` restores `submit` dispatch for `<form>` handlers (which call
    // `preventDefault()`); `host.network:` origins are connect-src only and must
    // never be mirrored into `form-action`, or a form could navigate the frame
    // to a remote origin for real.
    const closed = pluginSandboxDocument("<html><head></head><body></body></html>");
    expect(closed).toContain("form-action 'none';");

    const allowed = pluginSandboxDocument("<html><head></head><body></body></html>", ["host.network:https://api.vendor.com", "host.network:https://metrics.vendor.com:8443"]);
    expect(allowed).toContain("form-action 'none';");
    expect(allowed).toContain("connect-src https://api.vendor.com https://metrics.vendor.com:8443;");
    expect(allowed).not.toContain("form-action https://");
  });

  it("bootstraps the initial theme before the plugin document paints", () => {
    const document = pluginSandboxDocument("<html><head></head><body></body></html>", [], {
      appearance: "dark",
      tokens: { "--color-background": "rgb(19 20 22)", "--color-destructive": "rgb(243 98 95)" },
    });

    expect(document).toContain('root.dataset.dbxTheme = theme.appearance === "dark" ? "dark" : "light"');
    expect(document).toContain('root.style.colorScheme = theme.appearance === "dark" ? "dark" : "light"');
    expect(document).toContain('"--color-background":"rgb(19 20 22)"');
    expect(document).toContain('"--color-destructive":"rgb(243 98 95)"');
  });

  it("forwards the plugin close-tab shortcut to the host", () => {
    const target = { postMessage: vi.fn() } as unknown as Window;
    const closeTab = vi.fn();
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      closeTab,
    });

    expect(
      bridge.handleWindowMessage({
        source: target,
        data: { source: "dbx-plugin", version: 1, type: "shortcut", shortcut: "closeTab" },
      } as MessageEvent),
    ).toBe(true);
    expect(closeTab).toHaveBeenCalledOnce();
  });

  it("opens connect-src only for declared host.network origins", () => {
    const allowed = pluginSandboxDocument("<html><head></head><body></body></html>", ["host.events", "host.network:https://api.vendor.com", "host.network:https://metrics.vendor.com:8443", "host.network:http://insecure.vendor.com", "host.network:https://evil.vendor.com/path"]);
    expect(allowed).toContain("connect-src https://api.vendor.com https://metrics.vendor.com:8443;");
    expect(allowed).not.toContain("insecure.vendor.com");
    expect(allowed).not.toContain("evil.vendor.com");

    const closed = pluginSandboxDocument("<html><head></head><body></body></html>", ["host.events"]);
    expect(closed).toContain("connect-src 'none';");
    expect(closed).toContain("host.stream.chunk");
  });

  it("keeps every declared origin beyond the old eight-entry cap", () => {
    // A bookmark collection legitimately tracks dozens of origins
    // (t8y2/dbx#14299); the manifest validator owns the bound now.
    const permissions = Array.from({ length: 12 }, (_, index) => `host.network:https://api${index}.vendor.com`);
    const allowed = pluginSandboxDocument("<html><head></head><body></body></html>", permissions);
    for (let index = 0; index < 12; index++) {
      expect(allowed).toContain(`https://api${index}.vendor.com`);
    }
  });

  it("injects a <base> and widens resource CSP sources for the plugin asset origin", () => {
    const document = pluginSandboxDocument('<html><head></head><body><script type="module" src="dbx-plugin://localhost/io.github.t8y2.s3/entry/app.mjs"></script><script type="module" src="https://cdn.example.test/app.mjs"></script></body></html>', [], undefined, {
      baseUrl: "dbx-plugin://localhost/io.github.t8y2.s3/assets/",
    });
    expect(document).toContain('<base href="dbx-plugin://localhost/io.github.t8y2.s3/assets/">');
    expect(document).toContain("script-src 'unsafe-inline' blob: dbx-plugin:;");
    expect(document).toContain("font-src data: blob: dbx-plugin:;");
    expect(document).toContain('src="dbx-plugin://localhost/io.github.t8y2.s3/entry/app.mjs"');
    const scriptPolicy = document.match(/script-src[^;]+;/)?.[0] ?? "";
    expect(scriptPolicy).not.toContain("https://cdn.example.test");
    // <base> leads the head injection so inlined CSS url() resolves against it.
    expect(document.indexOf("<base ")).toBeLessThan(document.indexOf("<style>"));
  });

  it("allows the WebView2-mapped asset origin exactly", () => {
    const document = pluginSandboxDocument('<html><head></head><body><script type="module" src="http://dbx-plugin.localhost/io.github.t8y2.s3/entry/app.mjs"></script></body></html>', [], undefined, { baseUrl: "http://dbx-plugin.localhost/io.github.t8y2.s3/assets/" });
    expect(document).toContain("script-src 'unsafe-inline' blob: http://dbx-plugin.localhost;");
    expect(document).toContain('<base href="http://dbx-plugin.localhost/io.github.t8y2.s3/assets/">');
    expect(document).toContain('src="http://dbx-plugin.localhost/io.github.t8y2.s3/entry/app.mjs"');
  });

  it("rejects malformed asset base URLs without touching the CSP", () => {
    const document = pluginSandboxDocument("<html><head></head><body></body></html>", [], undefined, { baseUrl: "javascript:alert(1)" });
    expect(document).not.toContain("<base ");
    expect(document).toContain("script-src 'unsafe-inline' blob:;");
  });

  it("keeps the sandbox CSP untouched without an asset base URL", () => {
    const document = pluginSandboxDocument("<html><head></head><body></body></html>");
    expect(document).toContain("script-src 'unsafe-inline' blob:;");
    expect(document).toContain("font-src data: blob:;");
    expect(document).not.toContain("<base ");
  });

  it("adds unsafe-eval to script-src only for the granted plugin", () => {
    const granted = pluginSandboxDocument("<html><head></head><body></body></html>", [], undefined, {
      baseUrl: "http://dbx-plugin.localhost/io.github.t8y2.s3/assets/",
      allowUnsafeEval: true,
    });
    expect(granted).toContain("script-src 'unsafe-inline' 'unsafe-eval' blob: http://dbx-plugin.localhost;");
    // The grant is scoped to script-src; no other directive picks it up.
    expect(granted).toContain("style-src 'unsafe-inline' blob:;");
    expect(granted).not.toContain("img-src data: blob: http://dbx-plugin.localhost 'unsafe-eval'");

    const withheld = pluginSandboxDocument("<html><head></head><body></body></html>", [], undefined, {
      baseUrl: "http://dbx-plugin.localhost/io.github.t8y2.s3/assets/",
    });
    expect(withheld).not.toContain("unsafe-eval");
  });

  it("pre-seeds the current theme as the sandbox first paint", () => {
    const themed = pluginSandboxDocument("<html><head></head><body></body></html>", ["host.events"], { appearance: "dark", tokens: { "--color-background": "#131416", "--color-foreground": "rgb(215 215 219)" } });
    expect(themed).toContain("color-scheme: dark");
    expect(themed).toContain("--color-background: #131416");
    expect(themed).toContain("--color-foreground: rgb(215 215 219)");
    expect(themed.indexOf("<style>:root{")).toBeGreaterThan(themed.indexOf(".dbx-btn"));

    const unthemed = pluginSandboxDocument("<html><head></head><body></body></html>");
    expect(unthemed).not.toContain("color-scheme: dark");
    expect(unthemed).not.toContain("--color-background: #131416");
  });

  it("drops boot theme declarations that could break out of the style element", () => {
    const hostile = pluginSandboxDocument("<html><head></head><body></body></html>", [], {
      appearance: "dark",
      tokens: { "--color-background": "#131416", color: "red", "--evil": "red}</style><script>alert(1)</script>", "--empty": " " },
    });
    expect(hostile).toContain("--color-background: #131416");
    expect(hostile).not.toContain("--bad-name");
    expect(hostile).not.toContain("--evil");
    expect(hostile).not.toContain("--empty");
    expect((hostile.match(/<script\b/gi) ?? []).length).toBe(1);
  });

  it("sends the theme in init and pushes theme updates through env messages", () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const theme = { appearance: "dark" as const, tokens: { "--color-background": "#09090b" } };
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, { invoke: vi.fn(), notify: vi.fn(), sendBinary: vi.fn(), readAsset: vi.fn() }, "en", theme);

    bridge.sendInit();
    expect(messages[0]).toMatchObject({ type: "init", theme: { appearance: "dark", tokens: { "--color-background": "#09090b" } } });

    bridge.updateTheme({ appearance: "light", tokens: {} });
    expect(messages[1]).toMatchObject({ type: "env", locale: "en", theme: { appearance: "light", tokens: {} } });

    // The structured editor snapshot rides along on every theme push.
    const editor = { fontFamily: "Fira Code", fontSize: 13, theme: "one-dark" };
    bridge.updateTheme({ appearance: "light", tokens: {}, editor });
    expect(messages[2]).toMatchObject({ type: "env", locale: "en", theme: { appearance: "light", tokens: {}, editor } });
  });

  it("routes host.saveFile transfers through the host save dialog and reports cancellation", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const saveFile = vi.fn().mockResolvedValueOnce({ path: "/tmp/report.csv" }).mockResolvedValueOnce(null);
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      saveFile,
    });

    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "save1", method: "host.saveFile", params: { fileName: "report.csv", contentType: "text/csv" }, data: new Uint8Array([1, 2, 3]).buffer },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(saveFile).toHaveBeenCalledWith("sample", { fileName: "report.csv", contentType: "text/csv" }, new Uint8Array([1, 2, 3]));
    expect(messages[0]).toMatchObject({ type: "response", id: "save1", result: { path: "/tmp/report.csv" } });

    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "save2", method: "host.saveFile", params: { dataBase64: "AQID" } },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(saveFile).toHaveBeenLastCalledWith("sample", {}, new Uint8Array([1, 2, 3]));
    expect(messages[1]).toMatchObject({ type: "response", id: "save2", result: null });
  });

  it("routes host.copy through the host clipboard and rejects bad payloads", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const copyText = vi.fn().mockResolvedValue(undefined);
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      copyText,
    });

    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "copy1", method: "host.copy", params: { text: "https://example.com/share?sig=1" } },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(copyText).toHaveBeenCalledWith("sample", "https://example.com/share?sig=1");
    expect(messages[0]).toMatchObject({ type: "response", id: "copy1", result: { success: true } });

    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "copy2", method: "host.copy", params: { text: "" } },
    } as MessageEvent);
    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "copy3", method: "host.copy", params: { text: "x".repeat(2 * 1024 * 1024 + 1) } },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages).toHaveLength(3));
    const byId = new Map(messages.map((message) => [(message as { id?: string }).id, message]));
    expect(byId.get("copy2")).toMatchObject({ id: "copy2", error: "host.copy requires text" });
    // Oversized text is stopped by the generic bridge payload guard before the handler cap.
    expect(String((byId.get("copy3") as { error?: string }).error)).toMatch(/too large|exceeds/);
  });

  it("rejects host.copy when the host has no clipboard support", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
    });

    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "nocopy", method: "host.copy", params: { text: "hello" } },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0]).toMatchObject({ id: "nocopy", error: "Host clipboard is unavailable" });
  });

  it("serves host.clipboardRead only with the declared host.clipboard:read permission", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const clipboardRead = vi.fn().mockResolvedValue("pasted text");
    const send = (bridge: PluginHostBridge, id: string, method: string) => bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "request", id, method } } as MessageEvent);

    // Without the permission the read is refused before the host clipboard is touched.
    const denied = new PluginHostBridge(plugin(), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      clipboardRead,
    });
    denied.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "read-denied", method: "host.clipboardRead" },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(clipboardRead).not.toHaveBeenCalled();
    expect(messages[0]).toMatchObject({ id: "read-denied", error: "Plugin has not declared permission 'host.clipboard:read'" });

    // With the permission (and session consent granted) the call is scoped to
    // the owning plugin and unwraps to { text }.
    const allowed = new PluginHostBridge(plugin(["host.clipboard:read"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      clipboardRead,
      confirmClipboardRead: vi.fn().mockResolvedValue(true),
    });
    allowed.sendInit();
    expect((messages[1] as { capabilities?: { clipboardRead?: boolean } }).capabilities?.clipboardRead).toBe(true);
    send(allowed, "read-ok", "host.clipboardRead");
    await vi.waitFor(() => expect(messages.some((message) => (message as { id?: string }).id === "read-ok")).toBe(true));
    expect(clipboardRead).toHaveBeenCalledWith("sample");
    const byId = new Map(messages.map((message) => [(message as { id?: string }).id, message]));
    expect(byId.get("read-ok")).toMatchObject({ id: "read-ok", result: { text: "pasted text" } });
  });

  it("rejects host.clipboardRead when the host cannot read the clipboard and caps oversized reads", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const send = (bridge: PluginHostBridge, id: string, method: string) => bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "request", id, method } } as MessageEvent);

    // Legacy or web host: no clipboardRead in the API surface.
    const noRead = new PluginHostBridge(plugin(["host.clipboard:read"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      confirmClipboardRead: vi.fn().mockResolvedValue(true),
    });
    send(noRead, "read-missing", "host.clipboardRead");
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0]).toMatchObject({ id: "read-missing", error: "Host clipboard read is unavailable" });

    // An oversized clipboard read is clamped to the bridge payload bound.
    const clipboardRead = vi.fn().mockResolvedValue("x".repeat(2 * 1024 * 1024 + 1));
    const clamping = new PluginHostBridge(plugin(["host.clipboard:read"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      clipboardRead,
      confirmClipboardRead: vi.fn().mockResolvedValue(true),
    });
    send(clamping, "read-huge", "host.clipboardRead");
    await vi.waitFor(() => expect(messages.some((message) => (message as { id?: string }).id === "read-huge")).toBe(true));
    expect(clipboardRead).toHaveBeenCalled();
    const byId = new Map(messages.map((message) => [(message as { id?: string }).id, message]));
    const result = (byId.get("read-huge") as { result?: { text?: string } }).result;
    expect(result?.text).toHaveLength(2 * 1024 * 1024);
  });

  it("shares clipboard consent with image reads and validates the image payload", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const send = (bridge: PluginHostBridge, id: string, method: string, params?: unknown) => bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "request", id, method, params } } as MessageEvent);
    const clipboardReadImage = vi.fn().mockResolvedValue({ contentType: "image/png", dataBase64: "AQIDBA==", width: 1, height: 1 });
    const bridge = new PluginHostBridge(plugin(["host.clipboard:read"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      clipboardReadImage,
      confirmClipboardRead: vi.fn().mockResolvedValue(true),
    });
    send(bridge, "image-ok", "host.clipboardReadImage");
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(clipboardReadImage).toHaveBeenCalledWith("sample");
    expect(messages[0]).toMatchObject({ id: "image-ok", result: { contentType: "image/png", dataBase64: "AQIDBA==", width: 1, height: 1 } });
  });

  it("opens and revokes plugin-scoped media URLs", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const send = (bridge: PluginHostBridge, id: string, method: string, params?: unknown) => bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "request", id, method, params } } as MessageEvent);
    const openMedia = vi.fn().mockResolvedValue("550e8400-e29b-41d4-a716-446655440000");
    const closeMedia = vi.fn().mockResolvedValue(undefined);
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      openMedia,
      closeMedia,
    });
    send(bridge, "media-open", "host.mediaOpen", { method: "filesystem/media/read", params: { uri: "s3://bucket/video.mp4" } });
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(openMedia).toHaveBeenCalledWith("sample", "filesystem/media/read", { uri: "s3://bucket/video.mp4" });
    send(bridge, "media-close", "host.mediaClose", { token: "550e8400-e29b-41d4-a716-446655440000" });
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(closeMedia).toHaveBeenCalledWith("sample", "550e8400-e29b-41d4-a716-446655440000");
  });

  it("asks session consent before the first clipboard read and remembers a denial for the bridge lifetime", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const send = (bridge: PluginHostBridge, id: string, method: string) => bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "request", id, method } } as MessageEvent);

    // Denial on the consent prompt: the read rejects and the host clipboard is never touched.
    const clipboardRead = vi.fn().mockResolvedValue("secret");
    const deny = new PluginHostBridge(plugin(["host.clipboard:read"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      clipboardRead,
      confirmClipboardRead: vi.fn().mockResolvedValue(false),
    });
    send(deny, "consent-denied", "host.clipboardRead");
    await vi.waitFor(() => expect(messages.some((message) => (message as { id?: string }).id === "consent-denied")).toBe(true));
    expect(clipboardRead).not.toHaveBeenCalled();
    const denialById = new Map(messages.map((message) => [(message as { id?: string }).id, message]));
    expect(denialById.get("consent-denied")).toMatchObject({ id: "consent-denied", error: "Clipboard read was denied for this plugin session" });
    expect(deny.clipboardAudit).toEqual([{ at: expect.any(Number), outcome: "denied", length: 0 }]);

    // A denial is remembered: a second read rejects without asking again.
    const confirm = (deny as unknown as { api: { confirmClipboardRead: ReturnType<typeof vi.fn> } }).api.confirmClipboardRead;
    send(deny, "consent-denied-2", "host.clipboardRead");
    await vi.waitFor(() => expect(messages.some((message) => (message as { id?: string }).id === "consent-denied-2")).toBe(true));
    expect(confirm).toHaveBeenCalledTimes(1);

    // Consent: the read proceeds, and later reads skip the prompt for the session.
    const allow = new PluginHostBridge(plugin(["host.clipboard:read"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      clipboardRead,
      confirmClipboardRead: vi.fn().mockResolvedValue(true),
    });
    send(allow, "consent-1", "host.clipboardRead");
    await vi.waitFor(() => expect(messages.some((message) => (message as { id?: string }).id === "consent-1" && (message as { result?: { text?: string } }).result).valueOf()).toBe(true));
    // The rate gate demands PLUGIN_CLIPBOARD_READ_MIN_INTERVAL_MS between reads.
    await new Promise((resolve) => setTimeout(resolve, 1_050));
    send(allow, "consent-2", "host.clipboardRead");
    await vi.waitFor(() => expect(messages.some((message) => (message as { id?: string }).id === "consent-2" && (message as { result?: { text?: string } }).result).valueOf()).toBe(true));
    const allowConfirm = (allow as unknown as { api: { confirmClipboardRead: ReturnType<typeof vi.fn> } }).api.confirmClipboardRead;
    expect(allowConfirm).toHaveBeenCalledTimes(1);
    // Shared mock: the deny bridge never reached the clipboard, the allow bridge read twice.
    expect(clipboardRead).toHaveBeenCalledTimes(2);
    expect(readTextFromSharedBridgeAudit(allow)).toEqual(["granted", "granted"]);
  });

  function readTextFromSharedBridgeAudit(bridge: PluginHostBridge) {
    return bridge.clipboardAudit.map((entry) => entry.outcome);
  }

  function dataApi(overrides: Record<string, unknown> = {}) {
    return {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      queryData: vi.fn().mockResolvedValue({ dbType: "postgres", columns: [{ name: "id" }], rows: [[1]], truncated: false, elapsedMs: 3 }),
      hasDataGrant: vi.fn().mockResolvedValue(false),
      confirmDataAccess: vi.fn().mockResolvedValue(true),
      grantDataAccess: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    };
  }

  function dataHarness(permissions: string[], api: ReturnType<typeof dataApi>) {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const bridge = new PluginHostBridge(plugin(permissions), workbench, {}, () => target, api);
    const query = async (id: string, params: unknown) => {
      bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "request", id, method: "host.queryData", params } } as MessageEvent);
      await vi.waitFor(() => expect(messages.some((message) => (message as { id?: string }).id === id)).toBe(true));
      return messages.find((message) => (message as { id?: string }).id === id) as { result?: unknown; error?: string };
    };
    return { bridge, messages, query };
  }

  it("serves host.queryData only with host.data:read and after the user's consent", async () => {
    const withoutPermission = dataHarness([], dataApi());
    expect(await withoutPermission.query("no-permission", { connectionId: "conn-1", sql: "SELECT 1" })).toMatchObject({ error: "Plugin has not declared permission 'host.data:read'" });

    const api = dataApi();
    const { query } = dataHarness(["host.data:read"], api);
    const first = await query("first", { connectionId: " conn-1 ", sql: " SELECT id FROM users ", maxRows: 99_999, database: " " });
    expect(first).toMatchObject({ result: { rows: [[1]] } });
    expect(api.confirmDataAccess).toHaveBeenCalledWith("sample", expect.any(String), "conn-1");
    expect(api.grantDataAccess).toHaveBeenCalledWith("sample", "conn-1");
    // Bound to the owning plugin, trimmed, and pre-clamped to the host row cap.
    expect(api.queryData).toHaveBeenCalledWith("sample", { connectionId: "conn-1", sql: "SELECT id FROM users", maxRows: 5_000 });

    // The consent is remembered for this connection; another connection asks again.
    await query("second", { connectionId: "conn-1", sql: "SELECT 2" });
    expect(api.confirmDataAccess).toHaveBeenCalledTimes(1);
    expect(api.hasDataGrant).toHaveBeenCalledTimes(1);
    await query("other-connection", { connectionId: "conn-2", sql: "SELECT 3" });
    expect(api.confirmDataAccess).toHaveBeenCalledTimes(2);
  });

  it("skips the prompt for an existing grant and asks again after the backend reports a revocation", async () => {
    const api = dataApi({
      hasDataGrant: vi.fn().mockResolvedValue(true),
      queryData: vi
        .fn()
        .mockResolvedValueOnce({ dbType: "mysql", columns: [], rows: [], truncated: false, elapsedMs: 1 })
        .mockRejectedValueOnce(new Error("PLUGIN_DATA_ACCESS_NOT_GRANTED: the user has not granted this plugin access to the connection"))
        .mockResolvedValue({ dbType: "mysql", columns: [], rows: [], truncated: false, elapsedMs: 1 }),
    });
    const { query } = dataHarness(["host.data:read"], api);
    await query("granted", { connectionId: "conn-1", sql: "SELECT 1" });
    expect(api.confirmDataAccess).not.toHaveBeenCalled();
    expect(await query("revoked", { connectionId: "conn-1", sql: "SELECT 1" })).toMatchObject({ error: expect.stringContaining("PLUGIN_DATA_ACCESS_NOT_GRANTED") });
    await query("after-revoke", { connectionId: "conn-1", sql: "SELECT 1" });
    expect(api.hasDataGrant).toHaveBeenCalledTimes(2);
  });

  it("remembers a declined data access and never queries without consent", async () => {
    const api = dataApi({ confirmDataAccess: vi.fn().mockResolvedValue(false) });
    const { query } = dataHarness(["host.data:read"], api);
    expect(await query("declined", { connectionId: "conn-1", sql: "SELECT 1" })).toMatchObject({ error: "Data access to this connection was denied" });
    expect(await query("declined-again", { connectionId: "conn-1", sql: "SELECT 1" })).toMatchObject({ error: "Data access to this connection was denied for this plugin session" });
    expect(api.confirmDataAccess).toHaveBeenCalledTimes(1);
    expect(api.grantDataAccess).not.toHaveBeenCalled();
    expect(api.queryData).not.toHaveBeenCalled();

    // A host without a consent surface denies instead of granting silently.
    const noSurface = dataApi({ confirmDataAccess: undefined });
    const { query: queryWithoutSurface } = dataHarness(["host.data:read"], noSurface);
    expect(await queryWithoutSurface("no-surface", { connectionId: "conn-1", sql: "SELECT 1" })).toMatchObject({ error: "Data access to this connection was denied" });
    expect(noSurface.queryData).not.toHaveBeenCalled();
  });

  it("caps concurrent data queries per bridge so a plugin cannot occupy the shared pool", async () => {
    const pending: Array<(value: unknown) => void> = [];
    const api = dataApi({
      hasDataGrant: vi.fn().mockResolvedValue(true),
      queryData: vi.fn().mockImplementation(() => new Promise((resolve) => pending.push(resolve))),
    });
    const { bridge, messages } = dataHarness(["host.data:read"], api);
    const target = (bridge as unknown as { targetWindow: () => Window }).targetWindow();
    const start = (id: string) => bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "request", id, method: "host.queryData", params: { connectionId: "conn-1", sql: "SELECT 1" } } } as MessageEvent);
    for (let index = 0; index < MAX_CONCURRENT_PLUGIN_DATA_QUERIES; index += 1) start(`running-${index}`);
    await vi.waitFor(() => expect(api.queryData).toHaveBeenCalledTimes(MAX_CONCURRENT_PLUGIN_DATA_QUERIES));
    start("over-limit");
    await vi.waitFor(() => expect(messages.some((message) => (message as { id?: string }).id === "over-limit")).toBe(true));
    expect(messages.find((message) => (message as { id?: string }).id === "over-limit")).toMatchObject({ error: expect.stringContaining("data queries may run at once") });

    // A finished query frees its slot.
    pending.shift()?.({ dbType: "postgres", columns: [], rows: [], truncated: false, elapsedMs: 1 });
    await vi.waitFor(() => expect(messages.some((message) => (message as { id?: string }).id === "running-0")).toBe(true));
    start("after-slot");
    await vi.waitFor(() => expect(api.queryData).toHaveBeenCalledTimes(MAX_CONCURRENT_PLUGIN_DATA_QUERIES + 1));
  });

  it("rejects malformed data requests and advertises dataApi only with a complete consent surface", async () => {
    const api = dataApi();
    const { query, bridge, messages } = dataHarness(["host.data:read"], api);
    expect(await query("no-sql", { connectionId: "conn-1" })).toMatchObject({ error: "host.queryData requires sql" });
    expect(await query("blank-sql", { connectionId: "conn-1", sql: "  " })).toMatchObject({ error: "host.queryData requires a non-empty sql" });
    expect(await query("no-connection", { sql: "SELECT 1" })).toMatchObject({ error: "connectionId must be a string" });
    expect(await query("huge-sql", { connectionId: "conn-1", sql: "x".repeat(100_001) })).toMatchObject({ error: "sql must be at most 100000 characters" });
    expect(api.queryData).not.toHaveBeenCalled();

    bridge.sendInit();
    const init = messages.find((message) => (message as { type?: string }).type === "init") as { capabilities?: Record<string, boolean> };
    expect(init.capabilities?.dataApi).toBe(true);

    const partial = dataHarness(["host.data:read"], dataApi({ grantDataAccess: undefined }));
    partial.bridge.sendInit();
    const partialInit = partial.messages.find((message) => (message as { type?: string }).type === "init") as { capabilities?: Record<string, boolean> };
    expect(partialInit.capabilities?.dataApi).toBe(false);
  });

  it("denies clipboard reads on hosts without a consent surface and rate-limits repeated reads", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const send = (bridge: PluginHostBridge, id: string, method: string) => bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "request", id, method } } as MessageEvent);

    // No consent surface: deny rather than silently allow (option-a hardening).
    const noSurface = new PluginHostBridge(plugin(["host.clipboard:read"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      clipboardRead: vi.fn().mockResolvedValue("secret"),
    });
    send(noSurface, "no-surface", "host.clipboardRead");
    await vi.waitFor(() => expect(messages.some((message) => (message as { id?: string }).id === "no-surface")).toBe(true));
    const noSurfaceById = new Map(messages.map((message) => [(message as { id?: string }).id, message]));
    expect(noSurfaceById.get("no-surface")).toMatchObject({ error: "Clipboard read was denied for this plugin session" });

    // Rate gate: two back-to-back reads — the second is refused with a retry hint
    // and recorded as rate-limited without touching the clipboard.
    const clipboardRead = vi.fn().mockResolvedValue("text");
    const readBridge = new PluginHostBridge(plugin(["host.clipboard:read"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      clipboardRead,
      confirmClipboardRead: vi.fn().mockResolvedValue(true),
    });
    send(readBridge, "rate-1", "host.clipboardRead");
    await vi.waitFor(() => expect(messages.some((message) => (message as { id?: string }).id === "rate-1" && (message as { result?: unknown }).result).valueOf()).toBe(true));
    send(readBridge, "rate-2", "host.clipboardRead");
    await vi.waitFor(() => expect(messages.some((message) => (message as { id?: string }).id === "rate-2")).toBe(true));
    const rateById = new Map(messages.map((message) => [(message as { id?: string }).id, message]));
    expect(String((rateById.get("rate-2") as { error?: string }).error)).toContain("rate limit");
    expect(readBridge.clipboardAudit.map((entry) => entry.outcome)).toEqual(["granted", "rate-limited"]);
    expect(clipboardRead).toHaveBeenCalledTimes(1);
  });

  it("caps the clipboard read audit trail and exposes the pure rate helpers", () => {
    expect(PLUGIN_CLIPBOARD_AUDIT_CAPACITY).toBeLessThanOrEqual(500);
    const gate = createClipboardReadGate();
    for (let index = 0; index < PLUGIN_CLIPBOARD_AUDIT_CAPACITY + 20; index += 1) {
      recordClipboardRead(gate, index * 10_000, "granted", index);
    }
    expect(gate.audit).toHaveLength(PLUGIN_CLIPBOARD_AUDIT_CAPACITY);
    expect(gate.audit[0].length).toBe(20);
    // Exactly one read per min interval passes; within the window the gate refuses.
    expect(clipboardReadGateAllows(gate, gate.audit[PLUGIN_CLIPBOARD_AUDIT_CAPACITY - 1].at + 999)).toBe(false);
    expect(clipboardReadGateAllows(gate, gate.audit[PLUGIN_CLIPBOARD_AUDIT_CAPACITY - 1].at + 1_000)).toBe(true);
    // A fresh gate (never read) always allows the first read.
    expect(clipboardReadGateAllows(createClipboardReadGate(), 0)).toBe(true);
  });

  it("exposes clipboard image reads and plugin media URLs in the sandbox SDK", () => {
    const source = pluginSdkSource();
    expect(source).toContain("clipboard: Object.freeze({");
    expect(source).toContain("writeText: (text) => request('host.copy', { text })");
    expect(source).toContain("request('host.clipboardRead')");
    expect(source).toContain("readImage: async () => request('host.clipboardReadImage')");
    expect(source).toContain("request('host.mediaOpen', { method, params })");
    expect(source).toContain("request('host.mediaClose', { token })");
  });

  it("routes host.storage through the owning plugin, caps values, and needs the declared permission", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const storageGet = vi.fn().mockResolvedValue({ mode: "dark" });
    const storageSet = vi.fn().mockResolvedValue(undefined);
    const storageDelete = vi.fn().mockResolvedValue(undefined);
    const send = (bridge: PluginHostBridge, id: string, method: string, params: unknown) => bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "request", id, method, params } } as MessageEvent);

    // No declared host.storage permission: every call is refused up front.
    const denied = new PluginHostBridge(plugin(), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      storageGet,
      storageSet,
      storageDelete,
    });
    send(denied, "denied", "host.storageGet", { key: "theme" });
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0]).toMatchObject({ id: "denied", error: "Plugin has not declared permission 'host.storage'" });
    expect(storageGet).not.toHaveBeenCalled();

    const bridge = new PluginHostBridge(plugin(["host.storage"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      storageGet,
      storageSet,
      storageDelete,
    });
    bridge.sendInit();
    expect((messages[1] as { capabilities?: { storage?: boolean } }).capabilities?.storage).toBe(true);

    send(bridge, "get", "host.storageGet", { key: "theme" });
    await vi.waitFor(() => expect(storageGet).toHaveBeenCalledWith("sample", "theme"));
    await vi.waitFor(() => expect(messages[2]).toMatchObject({ id: "get", result: { mode: "dark" } }));

    send(bridge, "set", "host.storageSet", { key: "theme", value: { mode: "light" } });
    await vi.waitFor(() => expect(storageSet).toHaveBeenCalledWith("sample", "theme", { mode: "light" }));
    await vi.waitFor(() => expect(messages[3]).toMatchObject({ id: "set", result: null }));

    send(bridge, "delete", "host.storageDelete", { key: "theme" });
    await vi.waitFor(() => expect(storageDelete).toHaveBeenCalledWith("sample", "theme"));

    // `undefined` values normalize to null so the entry round-trips as JSON.
    send(bridge, "nullish", "host.storageSet", { key: "empty", value: null });
    await vi.waitFor(() => expect(storageSet).toHaveBeenLastCalledWith("sample", "empty", null));

    send(bridge, "badkey", "host.storageGet", { key: "" });
    send(bridge, "bigvalue", "host.storageSet", { key: "blob", value: "x".repeat(256 * 1024 + 1) });
    await vi.waitFor(() => expect(messages).toHaveLength(8));
    const byId = new Map(messages.map((message) => [(message as { id?: string }).id, message]));
    expect(byId.get("badkey")).toMatchObject({ id: "badkey", error: "storage key is invalid" });
    expect(String((byId.get("bigvalue") as { error?: string }).error)).toMatch(/value exceeds/);
  });

  it("does not advertise or serve host.storage without the host implementation", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const bridge = new PluginHostBridge(plugin(["host.storage"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
    });
    bridge.sendInit();
    expect((messages[0] as { capabilities?: { storage?: boolean } }).capabilities?.storage).toBe(false);
    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "nostorage", method: "host.storageGet", params: { key: "theme" } },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(messages[1]).toMatchObject({ id: "nostorage", error: "Host storage is unavailable" });
  });

  it("rejects host.saveFile without payload or host support", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
    });

    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "empty", method: "host.saveFile", params: { fileName: "x.bin" } },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0]).toMatchObject({ id: "empty", error: "host.saveFile requires transferred binary data or dataBase64" });

    bridge.handleWindowMessage({
      source: target,
      data: { source: "dbx-plugin", version: 1, type: "request", id: "unsupported", method: "host.saveFile", params: { dataBase64: "AQID" } },
    } as MessageEvent);
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(messages[1]).toMatchObject({ id: "unsupported", error: "Host file saving is unavailable" });
  });
});

describe("plugin SDK source", () => {
  interface SdkWindow {
    dbxPlugin?: {
      ready: Promise<unknown>;
      contributionId?: string;
      context?: Record<string, unknown>;
      onInit: (listener: (context: unknown) => void) => () => void;
      invoke: (method: string, params?: unknown, options?: { timeoutMs?: number }) => Promise<unknown>;
      getPlanCapabilities: (connectionId: string) => Promise<unknown>;
      explainPlan: (request: unknown) => Promise<unknown>;
      getTableMetadata: (context: unknown) => Promise<unknown>;
      connections: { getEditFields: (connectionId: string) => Promise<unknown>; openEdit: (request: unknown) => Promise<unknown> };
      setTitle: (title: string | null) => Promise<unknown>;
      getTitle: () => Promise<unknown>;
      workbench: {
        setTitle: (title: string | null) => Promise<unknown>;
        getTitle: () => Promise<unknown>;
      };
      fileTransfer: {
        onDragState: (listener: (active: boolean, position?: { x: number; y: number }) => void) => () => void;
        onDrop: (listener: (files: unknown[], drop: unknown) => void) => () => void;
      };
    };
    document: {
      dispatchEvent: ReturnType<typeof vi.fn>;
    };
    receiveHostMessage: (message: unknown) => void;
  }

  function loadSdk(posted: unknown[], initialTheme?: { appearance: "dark" | "light"; tokens: Record<string, string> }): SdkWindow {
    const sandbox = {} as SdkWindow;
    const document = {
      documentElement: {
        dataset: {} as Record<string, string>,
        style: { colorScheme: "", setProperty: vi.fn() },
      },
      dispatchEvent: vi.fn(),
    } as unknown as Document;
    sandbox.document = document as unknown as SdkWindow["document"];
    let onMessage: ((event: MessageEvent) => void) | undefined;
    const parent = { postMessage: (message: unknown) => posted.push(message) };
    const addEventListener = (type: string, listener: (event: MessageEvent) => void) => {
      if (type === "message") onMessage = listener;
    };
    // The SDK IIFE only touches window and the bare-global addEventListener at
    // boot; parent.postMessage is captured for later request() calls, so a
    // stub window/parent is enough here.
    new Function("window", "parent", "addEventListener", "document", pluginSdkSource(initialTheme))(sandbox, parent, addEventListener, document);
    sandbox.receiveHostMessage = (message) => {
      if (!onMessage) throw new Error("SDK did not register its host-message listener");
      onMessage({ source: parent, data: message } as unknown as MessageEvent);
    };
    return sandbox;
  }

  /** The SDK posts a `ready` message at boot; the first request follows it. */
  function firstRequest(posted: unknown[]): { type: string; method: string; params: { method: string; params: Record<string, unknown> } } {
    const request = posted.find((message) => (message as { type: string }).type === "request");
    if (!request) throw new Error("SDK posted no request message");
    return request as { type: string; method: string; params: { method: string; params: Record<string, unknown> } };
  }

  it("discovers edit field descriptors and sends explicit draft fields through the SDK", async () => {
    const sdkMessages: unknown[] = [];
    const sdk = loadSdk(sdkMessages);
    const postMessage = vi.fn(sdk.receiveHostMessage);
    const target = { postMessage } as unknown as Window;
    const fields = [{ key: "port", type: "integer", min: 1, max: 65535 }] as const;
    const editor = { getFields: vi.fn(() => [...fields]), openEdit: vi.fn() };
    const bridge = new PluginHostBridge(plugin(["host.connections:edit"]), workbench, {}, () => target, { invoke: vi.fn(), notify: vi.fn(), sendBinary: vi.fn(), readAsset: vi.fn(), connectionEditor: editor });
    bridge.sendInit();
    await sdk.dbxPlugin!.ready;
    expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ capabilities: expect.objectContaining({ connectionEditApi: true }) }), "*");

    const discovered = sdk.dbxPlugin!.connections.getEditFields("conn-1");
    expect(bridge.handleWindowMessage({ source: target, data: firstRequest(sdkMessages) } as MessageEvent)).toBe(true);
    await expect(discovered).resolves.toEqual(fields);
    expect(editor.getFields).toHaveBeenCalledExactlyOnceWith("conn-1");
    sdkMessages.length = 0;

    const request = { connectionId: "conn-1", fields: { name: "Updated name", port: 15432, username: "", password: " fresh-secret+& " } };
    const result = sdk.dbxPlugin!.connections.openEdit(request);
    expect(bridge.handleWindowMessage({ source: target, data: firstRequest(sdkMessages) } as MessageEvent)).toBe(true);
    await expect(result).resolves.toEqual({ opened: true });
    expect(editor.openEdit).toHaveBeenCalledExactlyOnceWith(request);
    expect(JSON.stringify(postMessage.mock.calls)).not.toContain("fresh-secret");
  });

  it("plainifies reactive (Proxy) params before postMessage", () => {
    const posted: unknown[] = [];
    const { dbxPlugin } = loadSdk(posted);
    expect(dbxPlugin).toBeDefined();

    // Vue reactive arrays/objects are Proxies; structured clone rejects them
    // with "The object can not be cloned." (WebKit wording) — the SDK must
    // recover the plain data before crossing the postMessage boundary.
    const reactive: string[] = ["session-a", "session-b"];
    const proxy = new Proxy(reactive, {});

    void dbxPlugin!.invoke("ssh/terminal/batchInput", { sessionIds: proxy, command: "ls -la" });

    const message = firstRequest(posted);
    expect(message.method).toBe("backend.invoke");
    expect(message.params.params).toEqual({ sessionIds: ["session-a", "session-b"], command: "ls -la" });
    // The posted sessionIds must not be the incoming Proxy itself.
    expect(message.params.params.sessionIds).not.toBe(proxy);
    expect(JSON.stringify(message.params.params.sessionIds)).toBe(JSON.stringify(["session-a", "session-b"]));
  });

  it("boots successfully when the host provides the initial theme", () => {
    const posted: unknown[] = [];
    const { dbxPlugin } = loadSdk(posted, { appearance: "dark", tokens: { "--color-background": "#131416" } });

    expect(dbxPlugin).toBeDefined();
    expect(posted[0]).toMatchObject({ source: "dbx-plugin", type: "ready" });
  });

  it("exposes the opened contribution after ready when init was already delivered and context is empty", async () => {
    const sdkMessages: unknown[] = [];
    const hostMessages: unknown[] = [];
    const sdk = loadSdk(sdkMessages);
    const probe: PluginWorkbenchContribution = { type: "workbench", id: "sample.probe", label: "Probe" };
    const generation: PluginWorkbenchContribution = { type: "workbench", id: "sample.generation", label: "Generation" };
    const target = { postMessage: (message: unknown) => hostMessages.push(message) } as unknown as Window;
    const bridge = new PluginHostBridge(plugin([], [probe, generation]), generation, {}, () => target, { invoke: vi.fn(), notify: vi.fn(), sendBinary: vi.fn(), readAsset: vi.fn() });

    bridge.sendInit();
    const init = hostMessages[0] as Record<string, unknown>;
    expect(init).toMatchObject({ type: "init", contributionId: "sample.generation", context: {} });
    sdk.receiveHostMessage(init);

    await sdk.dbxPlugin!.ready;

    expect(sdk.dbxPlugin!.contributionId).toBe("sample.generation");
    expect(sdk.dbxPlugin!.contributionId).not.toBe(probe.id);
    expect(sdk.dbxPlugin!.context).toEqual({});
    const lateInit = vi.fn();
    sdk.dbxPlugin!.onInit(lateInit);
    expect(lateInit).toHaveBeenCalledWith({});
  });

  it("sets contribution identity independently of table context before ready and onInit", async () => {
    const sdk = loadSdk([]);
    const hostMessages: unknown[] = [];
    const tableContext = { connectionId: "connection-1", database: "app", schema: "public", table: "orders" };
    const generation: PluginWorkbenchContribution = { type: "workbench", id: "sample.generation", label: "Generation" };
    const target = { postMessage: (message: unknown) => hostMessages.push(message) } as unknown as Window;
    const bridge = new PluginHostBridge(plugin([], [generation]), generation, tableContext, () => target, { invoke: vi.fn(), notify: vi.fn(), sendBinary: vi.fn(), readAsset: vi.fn() });
    let observed: { context: unknown; contributionId?: string } | undefined;
    sdk.dbxPlugin!.onInit((context) => {
      observed = { context, contributionId: sdk.dbxPlugin!.contributionId };
    });

    bridge.sendInit();
    sdk.receiveHostMessage(hostMessages[0]);
    await sdk.dbxPlugin!.ready;

    expect(observed).toEqual({ context: tableContext, contributionId: "sample.generation" });
    expect(sdk.dbxPlugin!.context).toEqual(tableContext);
    expect(sdk.dbxPlugin!.contributionId).toBe("sample.generation");
  });

  it("keeps cloneable values intact and plain scalars by reference", () => {
    const posted: unknown[] = [];
    const { dbxPlugin } = loadSdk(posted);

    const stamp = new Date("2026-09-06T00:00:00Z");
    void dbxPlugin!.invoke("sample/hello", { count: 3, stamp, nested: new Map([["k", "v"]]) });

    const params = firstRequest(posted).params.params as { count: number; stamp: Date; nested: Map<string, string> };
    // structuredClone path: cloneable types keep their identity class.
    expect(params.count).toBe(3);
    expect(params.stamp).toBeInstanceOf(Date);
    expect(params.nested).toBeInstanceOf(Map);
  });

  it("exposes the plan Host API to plugin UI without defaulting the mode", () => {
    const posted: unknown[] = [];
    const { dbxPlugin } = loadSdk(posted);

    void dbxPlugin!.getPlanCapabilities("c1");
    void dbxPlugin!.explainPlan({ connectionId: "c1", sql: "SELECT 1", mode: "estimated" });
    const requests = posted.filter((message) => (message as { type: string }).type === "request") as {
      method: string;
      params: Record<string, unknown>;
    }[];

    expect(requests.map((request) => request.method)).toEqual(["host.getPlanCapabilities", "host.explainPlan"]);
    expect(requests[0].params).toEqual({ connectionId: "c1" });
    // The SDK forwards the mode verbatim: defaulting it would let a plugin reach
    // a plan mode it never asked for.
    expect(requests[1].params).toEqual({ connectionId: "c1", sql: "SELECT 1", mode: "estimated" });
  });

  it("exposes read-only table metadata through the SDK request surface", () => {
    const posted: unknown[] = [];
    const { dbxPlugin } = loadSdk(posted);

    void dbxPlugin!.getTableMetadata({ connectionId: "c1", database: "app", table: "users" });

    const request = firstRequest(posted);
    expect(request.method).toBe("host.getTableMetadata");
    expect(request.params).toEqual({ connectionId: "c1", database: "app", table: "users" });
  });

  it("exposes setTitle and getTitle on window.dbxPlugin and window.dbxPlugin.workbench", () => {
    const posted: unknown[] = [];
    const { dbxPlugin } = loadSdk(posted);

    void dbxPlugin!.setTitle("New Tab Name");
    void dbxPlugin!.getTitle();
    void dbxPlugin!.workbench.setTitle(null);
    void dbxPlugin!.workbench.getTitle();

    const requests = posted.filter((message) => (message as { type: string }).type === "request") as {
      method: string;
      params: Record<string, unknown>;
    }[];

    expect(requests).toHaveLength(4);
    expect(requests[0].method).toBe("host.setTitle");
    expect(requests[0].params).toEqual({ title: "New Tab Name" });
    expect(requests[1].method).toBe("host.getTitle");
    expect(requests[2].method).toBe("host.setTitle");
    expect(requests[2].params).toEqual({ title: null });
    expect(requests[3].method).toBe("host.getTitle");
  });

  it("forwards fileTransfer requests to the host api", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const api = {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      pickFiles: vi.fn().mockResolvedValue([{ handleId: "t1", name: "a.txt", size: 1, contentType: "text/plain" }]),
      readFileChunk: vi.fn().mockResolvedValue({ dataBase64: "YQ==", length: 1, eof: true }),
      beginFileSave: vi.fn().mockResolvedValue({ handleId: "t2", chunkBytes: 4 }),
      writeFileChunk: vi.fn().mockResolvedValue({ written: 2, nextOffset: 2 }),
      finishFileSave: vi.fn().mockResolvedValue(undefined),
      closeFileHandle: vi.fn().mockResolvedValue(undefined),
    };
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, api);

    const request = (id: string, method: string, params: unknown, data?: ArrayBuffer) => {
      bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "request", id, method, params, data } } as MessageEvent);
    };
    request("1", "host.pickFiles", { multiple: true });
    request("2", "host.readFileChunk", { handleId: "t1", offset: 0, length: 10 });
    request("3", "host.beginFileSave", { name: "out.bin" });
    request("4", "host.writeFileChunk", { handleId: "t2", offset: 0 }, new ArrayBuffer(2));
    request("5", "host.finishFileSave", { handleId: "t2" });
    request("6", "host.closeFileHandle", { handleId: "t1" });

    await vi.waitFor(() => expect(messages.filter((message) => (message as { type?: string }).type === "response")).toHaveLength(6));
    expect(api.pickFiles).toHaveBeenCalledWith("sample", { multiple: true });
    expect(api.readFileChunk).toHaveBeenCalledWith("sample", "t1", 0, 10);
    expect(api.beginFileSave).toHaveBeenCalledWith("sample", { name: "out.bin", contentType: undefined, size: undefined });
    expect(api.writeFileChunk).toHaveBeenCalledWith("sample", "t2", 0, expect.any(Uint8Array));
    expect(api.finishFileSave).toHaveBeenCalledWith("sample", "t2");
    expect(api.closeFileHandle).toHaveBeenCalledWith("sample", "t1");
    for (const message of messages) expect((message as { error?: string }).error).toBeUndefined();
  });

  it("resolves a cancelled beginFileSave to null", async () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, { invoke: vi.fn(), notify: vi.fn(), sendBinary: vi.fn(), readAsset: vi.fn(), beginFileSave: vi.fn().mockResolvedValue(null) });

    bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "request", id: "1", method: "host.beginFileSave", params: { name: "out.bin" } } } as MessageEvent);

    await vi.waitFor(() => expect(messages.filter((message) => (message as { type?: string }).type === "response")).toHaveLength(1));
    expect(messages[0]).toMatchObject({ type: "response", id: "1", result: null });
  });

  it("pushes drag state and opened drop handles to the plugin", () => {
    const messages: unknown[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, { invoke: vi.fn(), notify: vi.fn(), sendBinary: vi.fn(), readAsset: vi.fn() });

    bridge.forwardDragState(true, { x: 15, y: 25 });
    bridge.forwardFileDrop([{ handleId: "t1", name: "a.txt", size: 1, contentType: "text/plain" }], { dropId: "d1", truncated: false, position: { x: 15, y: 25 } });

    expect(messages[0]).toMatchObject({ source: "dbx-host", version: 1, type: "dragstate", active: true, position: { x: 15, y: 25 } });
    expect(messages[1]).toMatchObject({ source: "dbx-host", version: 1, type: "filedrop", files: [{ handleId: "t1", name: "a.txt" }], position: { x: 15, y: 25 } });
  });

  it("sdk delivers drag coordinates and drop position to listeners while keeping dbx-plugin-dragstate boolean", () => {
    const posted: unknown[] = [];
    const sdkWindow = loadSdk(posted);
    const { dbxPlugin } = sdkWindow;
    expect(dbxPlugin).toBeDefined();

    const dragEvents: Array<{ active: boolean; position?: { x: number; y: number } }> = [];
    const dropEvents: Array<{ files: unknown[]; drop: unknown }> = [];

    dbxPlugin!.fileTransfer.onDragState((active, position) => {
      dragEvents.push({ active, position });
    });
    dbxPlugin!.fileTransfer.onDrop((files, drop) => {
      dropEvents.push({ files, drop });
    });

    // 1. Drag enter with position
    sdkWindow.receiveHostMessage({
      source: "dbx-host",
      version: 1,
      type: "dragstate",
      active: true,
      position: { x: 100, y: 200 },
    });
    expect(dragEvents).toEqual([{ active: true, position: { x: 100, y: 200 } }]);
    expect(sdkWindow.document.dispatchEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "dbx-plugin-dragstate",
        detail: true,
      }),
    );

    // 2. Drag over with updated position
    sdkWindow.receiveHostMessage({
      source: "dbx-host",
      version: 1,
      type: "dragstate",
      active: true,
      position: { x: 150, y: 250 },
    });
    expect(dragEvents[1]).toEqual({ active: true, position: { x: 150, y: 250 } });

    // 3. Drop with position
    sdkWindow.receiveHostMessage({
      source: "dbx-host",
      version: 1,
      type: "filedrop",
      files: [{ handleId: "h1", name: "test.txt", size: 10 }],
      dropId: "drop-1",
      truncated: false,
      position: { x: 150, y: 250 },
    });
    expect(dropEvents).toEqual([
      {
        files: [{ handleId: "h1", name: "test.txt", size: 10 }],
        drop: { dropId: "drop-1", truncated: false, position: { x: 150, y: 250 } },
      },
    ]);
    expect(sdkWindow.document.dispatchEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "dbx-plugin-filedrop",
        detail: {
          files: [{ handleId: "h1", name: "test.txt", size: 10 }],
          drop: { dropId: "drop-1", truncated: false, position: { x: 150, y: 250 } },
        },
      }),
    );

    // 4. Drag leave without position
    sdkWindow.receiveHostMessage({
      source: "dbx-host",
      version: 1,
      type: "dragstate",
      active: false,
    });
    expect(dragEvents[2]).toEqual({ active: false, position: undefined });
    expect(sdkWindow.document.dispatchEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "dbx-plugin-dragstate",
        detail: false,
      }),
    );
  });

  it("sdk exposes the fileTransfer namespace and drop listeners", () => {
    const source = pluginSdkSource();
    expect(source).toContain("fileTransfer");
    expect(source).toContain("host.pickFiles");
    expect(source).toContain("host.readFileChunk");
    expect(source).toContain("host.beginFileSave");
    expect(source).toContain("host.writeFileChunk");
    expect(source).toContain("host.finishFileSave");
    expect(source).toContain("onDrop");
    expect(source).toContain("onDragState");
    expect(source).toContain("type === 'filedrop'");
    expect(source).toContain("type === 'dragstate'");
  });

  it("sdk wires the workbench/close handshake: onClose listeners, ack and ready feature flag", () => {
    const source = pluginSdkSource();
    expect(source).toContain("workbench.close");
    expect(source).toContain("onClose");
    expect(source).toContain("type === 'workbench/close'");
    expect(source).toContain("'workbench/close-ack'");
  });

  it("requestWorkbenchClose posts the close message and resolves true on the plugin ack", async () => {
    const messages: any[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const bridge = new PluginHostBridge(plugin(), workbench, { workbenchId: "wb-1" }, () => target, { invoke: vi.fn(), notify: vi.fn(), sendBinary: vi.fn(), readAsset: vi.fn() });
    // The new SDK advertises the handshake on ready.
    bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "ready", features: ["workbench.close"] } } as MessageEvent);

    const pending = bridge.requestWorkbenchClose(200);
    expect(messages.some((message) => message.type === "workbench/close" && message.workbenchId === "wb-1")).toBe(true);
    bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "workbench/close-ack", workbenchId: "wb-1" } } as MessageEvent);
    await expect(pending).resolves.toBe(true);
  });

  it("requestWorkbenchClose resolves false after the deadline when the plugin never acks", async () => {
    const messages: any[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, { invoke: vi.fn(), notify: vi.fn(), sendBinary: vi.fn(), readAsset: vi.fn() });
    bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "ready", features: ["workbench.close"] } } as MessageEvent);

    await expect(bridge.requestWorkbenchClose(5)).resolves.toBe(false);
    // A late ack after the deadline is ignored and must not throw.
    expect(() => bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "workbench/close-ack" } } as MessageEvent)).not.toThrow();
  });

  it("requestWorkbenchClose skips the wait for SDKs without the handshake feature", async () => {
    const messages: any[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const bridge = new PluginHostBridge(plugin(), workbench, {}, () => target, { invoke: vi.fn(), notify: vi.fn(), sendBinary: vi.fn(), readAsset: vi.fn() });
    bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "ready" } } as MessageEvent);

    await expect(bridge.requestWorkbenchClose(5000)).resolves.toBe(false);
    expect(messages.some((message) => message.type === "workbench/close")).toBe(true);
  });
});

describe("AI completion bridge", () => {
  it("gates permission, bounds input, strips metadata and binds plugin identity", async () => {
    const messages: any[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const api = { invoke: vi.fn(), notify: vi.fn(), sendBinary: vi.fn(), readAsset: vi.fn(), listAiModels: vi.fn().mockResolvedValue([{ configId: "one", name: "AI", model: "a", isDefault: true, apiKey: "secret" }]), generateAiText: vi.fn().mockResolvedValue("fix: example") };
    let bridge = new PluginHostBridge(plugin([]), workbench, {}, () => target, api);
    const request = async (method: string, params: unknown = {}) => {
      const count = messages.length;
      bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "request", id: String(count), method, params } } as MessageEvent);
      await vi.waitFor(() => expect(messages.length).toBe(count + 1));
      return messages[count];
    };
    expect((await request("host.ai.listModels")).error).toContain("host.ai");
    expect((await request("host.ai.generateText")).error).toContain("host.ai");
    bridge = new PluginHostBridge(plugin(["host.ai"]), workbench, {}, () => target, api);
    expect((await request("host.ai.listModels")).result).toEqual([{ configId: "one", name: "AI", model: "a", isDefault: true }]);
    expect((await request("host.ai.generateText", { configId: "one", model: "a", prompt: "x".repeat(100001) })).error).toContain("Invalid");
    expect(api.generateAiText).not.toHaveBeenCalled();
    expect((await request("host.ai.generateText", { pluginName: "forged", configId: "one", model: "a", prompt: "hi" })).result).toBe("fix: example");
    expect(api.generateAiText).toHaveBeenCalledWith("Sample", { configId: "one", model: "a", prompt: "hi" });
  });
  it("validates the host-owned task enum and forwards known presets only", async () => {
    const messages: any[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const generateAiText = vi.fn().mockResolvedValue("ls -la");
    const bridge = new PluginHostBridge(plugin(["host.ai"]), workbench, {}, () => target, { invoke: vi.fn(), notify: vi.fn(), sendBinary: vi.fn(), readAsset: vi.fn(), generateAiText });
    const request = async (params: unknown) => {
      const count = messages.length;
      bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "request", id: String(count), method: "host.ai.generateText", params } } as MessageEvent);
      await vi.waitFor(() => expect(messages.length).toBe(count + 1));
      return messages[count];
    };
    expect((await request({ configId: "one", model: "a", prompt: "hi", task: "system prompt injection" })).error).toContain("Invalid AI task");
    expect(generateAiText).not.toHaveBeenCalled();
    expect((await request({ configId: "one", model: "a", prompt: "hi", task: 42 })).error).toContain("Invalid AI task");
    expect((await request({ configId: "one", model: "a", prompt: "hi", task: "command-generation" })).result).toBe("ls -la");
    expect(generateAiText).toHaveBeenCalledWith("Sample", { configId: "one", model: "a", prompt: "hi", task: "command-generation" });
    // Absent/null task keeps the exact legacy call shape.
    generateAiText.mockClear();
    expect((await request({ configId: "one", model: "a", prompt: "hi" })).result).toBe("ls -la");
    expect(generateAiText).toHaveBeenCalledWith("Sample", { configId: "one", model: "a", prompt: "hi" });
    expect((await request({ configId: "one", model: "a", prompt: "hi", task: null })).result).toBe("ls -la");
    expect(generateAiText).toHaveBeenLastCalledWith("Sample", { configId: "one", model: "a", prompt: "hi" });
  });
  it("streams generations as requestId-scoped chunk events and resolves with the full text", async () => {
    const messages: any[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    let pushChunk!: (delta: string, done: boolean) => void;
    let settle!: () => void;
    const generateAiTextStream = vi.fn((_pluginName: string, _request: unknown, onChunk: (chunk: { delta: string; done: boolean }) => void) => {
      pushChunk = (delta, done) => onChunk({ delta, done });
      return new Promise<string>((resolve) => {
        settle = () => resolve("ls -la");
      });
    });
    const bridge = new PluginHostBridge(plugin(["host.ai"]), workbench, {}, () => target, { invoke: vi.fn(), notify: vi.fn(), sendBinary: vi.fn(), readAsset: vi.fn(), generateAiTextStream, cancelAiGeneration: vi.fn().mockResolvedValue(true) });
    const send = (id: string, method: string, params: unknown) => bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "request", id, method, params } } as MessageEvent);
    const waitResponse = async (id: string) => {
      await vi.waitFor(() => expect(messages.some((message) => message.type === "response" && message.id === id)).toBe(true));
      return messages.find((message) => message.type === "response" && message.id === id);
    };
    bridge.sendInit();
    expect(messages[0].capabilities.aiCompletionStream).toBe(true);
    send("open", "host.ai.generateTextStream", { configId: "one", model: "a", prompt: "list files", requestId: "gen-1", task: "command-generation" });
    await vi.waitFor(() => expect(generateAiTextStream).toHaveBeenCalledOnce());
    expect(generateAiTextStream.mock.calls[0][0]).toBe("Sample");
    expect(generateAiTextStream.mock.calls[0][1]).toMatchObject({ configId: "one", model: "a", prompt: "list files", requestId: "gen-1", task: "command-generation" });
    pushChunk("ls ", false);
    pushChunk("-la", false);
    await vi.waitFor(() => expect(messages.filter((message) => message.type === "event" && message.method === "host.ai.generationChunk")).toHaveLength(2));
    expect(messages.filter((message) => message.method === "host.ai.generationChunk").map((message) => message.params)).toEqual([
      { requestId: "gen-1", delta: "ls ", done: false },
      { requestId: "gen-1", delta: "-la", done: false },
    ]);
    send("cancel", "host.ai.cancelGeneration", { requestId: "gen-1" });
    await waitResponse("cancel");
    expect(messages.find((message) => message.id === "cancel").result).toEqual({ cancelled: true });
    // The completion emits the final done chunk before its promise resolves.
    pushChunk("", true);
    settle();
    expect((await waitResponse("open")).result).toBe("ls -la");
    // A finished stream is no longer cancellable and unknown ids answer false.
    send("late", "host.ai.cancelGeneration", { requestId: "gen-1" });
    await waitResponse("late");
    expect(messages.find((message) => message.id === "late").result).toEqual({ cancelled: false });
  });
  it("gates streaming, validates requestId and task, and keeps the capability honest", async () => {
    const messages: any[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const baseApi = () => ({ invoke: vi.fn(), notify: vi.fn(), sendBinary: vi.fn(), readAsset: vi.fn() });
    const generateAiTextStream = vi.fn().mockResolvedValue("done");
    const cancelAiGeneration = vi.fn().mockResolvedValue(true);
    // Without both stream and cancel the capability stays off and the call is refused.
    let bridge = new PluginHostBridge(plugin(["host.ai"]), workbench, {}, () => target, { ...baseApi(), generateAiTextStream });
    const send = (b: PluginHostBridge, id: string, method: string, params: unknown) => b.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "request", id, method, params } } as MessageEvent);
    const waitResponse = async (id: string) => {
      await vi.waitFor(() => expect(messages.some((message) => message.type === "response" && message.id === id)).toBe(true));
      return messages.find((message) => message.type === "response" && message.id === id);
    };
    bridge.sendInit();
    expect(messages[messages.length - 1].capabilities.aiCompletionStream).toBe(false);
    send(bridge, "half", "host.ai.generateTextStream", { configId: "one", model: "a", prompt: "hi", requestId: "gen-0" });
    expect((await waitResponse("half")).error).toContain("unavailable");
    // With both methods the capability is advertised, but permission, requestId
    // and the task enum are still enforced.
    bridge = new PluginHostBridge(plugin([]), workbench, {}, () => target, { ...baseApi(), generateAiTextStream, cancelAiGeneration });
    send(bridge, "gate", "host.ai.generateTextStream", { configId: "one", model: "a", prompt: "hi", requestId: "gen-1" });
    expect((await waitResponse("gate")).error).toContain("host.ai");
    bridge = new PluginHostBridge(plugin(["host.ai"]), workbench, {}, () => target, { ...baseApi(), generateAiTextStream, cancelAiGeneration });
    send(bridge, "missing-id", "host.ai.generateTextStream", { configId: "one", model: "a", prompt: "hi" });
    expect((await waitResponse("missing-id")).error).toContain("AI requestId");
    send(bridge, "bad-task", "host.ai.generateTextStream", { configId: "one", model: "a", prompt: "hi", requestId: "gen-2", task: "injected" });
    expect((await waitResponse("bad-task")).error).toContain("Invalid AI task");
    send(bridge, "ok", "host.ai.generateTextStream", { configId: "one", model: "a", prompt: "hi", requestId: "gen-2" });
    expect((await waitResponse("ok")).result).toBe("done");
    expect(generateAiTextStream).toHaveBeenCalledOnce();
    expect(generateAiTextStream.mock.calls[0][1]).toMatchObject({ requestId: "gen-2" });
  });
  it("cancels only its own active streams and stops forwarding after cancellation", async () => {
    const messages: any[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    let pushChunk!: (delta: string, done: boolean) => void;
    const generateAiTextStream = vi.fn((_pluginName: string, _request: unknown, onChunk: (chunk: { delta: string; done: boolean }) => void) => {
      pushChunk = (delta, done) => onChunk({ delta, done });
      return new Promise<string>(() => undefined);
    });
    const cancelAiGeneration = vi.fn().mockResolvedValue(true);
    const bridge = new PluginHostBridge(plugin(["host.ai"]), workbench, {}, () => target, { invoke: vi.fn(), notify: vi.fn(), sendBinary: vi.fn(), readAsset: vi.fn(), generateAiTextStream, cancelAiGeneration });
    const send = (id: string, method: string, params: unknown) => bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "request", id, method, params } } as MessageEvent);
    const waitResponse = async (id: string) => {
      await vi.waitFor(() => expect(messages.some((message) => message.type === "response" && message.id === id)).toBe(true));
      return messages.find((message) => message.type === "response" && message.id === id);
    };
    send("open", "host.ai.generateTextStream", { configId: "one", model: "a", prompt: "hi", requestId: "gen-1" });
    await vi.waitFor(() => expect(generateAiTextStream).toHaveBeenCalledOnce());
    // A request from another workbench (never registered here) cannot cancel.
    send("foreign", "host.ai.cancelGeneration", { requestId: "someone-else" });
    await waitResponse("foreign");
    expect(cancelAiGeneration).not.toHaveBeenCalled();
    expect(messages.find((message) => message.id === "foreign").result).toEqual({ cancelled: false });
    send("cancel", "host.ai.cancelGeneration", { requestId: "gen-1" });
    await waitResponse("cancel");
    expect(cancelAiGeneration).toHaveBeenCalledWith("gen-1");
    expect(messages.find((message) => message.id === "cancel").result).toEqual({ cancelled: true });
    // Chunks after cancellation are no longer forwarded.
    pushChunk("late", false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(messages.some((message) => message.method === "host.ai.generationChunk" && message.params.delta === "late")).toBe(false);
  });
  it("cancels active streams when the workbench is disposed", async () => {
    const target = { postMessage: vi.fn() } as unknown as Window;
    const cancelAiGeneration = vi.fn().mockResolvedValue(true);
    const bridge = new PluginHostBridge(plugin(["host.ai"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      generateAiTextStream: vi.fn(() => new Promise<string>(() => undefined)),
      cancelAiGeneration,
    });
    bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "request", id: "open", method: "host.ai.generateTextStream", params: { configId: "one", model: "a", prompt: "hi", requestId: "gen-1" } } } as MessageEvent);
    await vi.waitFor(() => expect(cancelAiGeneration.mock.calls.length).toBeGreaterThanOrEqual(0));
    bridge.dispose();
    expect(cancelAiGeneration).toHaveBeenCalledWith("gen-1");
  });

  it("exposes connection enumeration in the sandbox SDK and advertises connectionsApi capability", () => {
    const source = pluginSdkSource();
    expect(source).toContain("getConnections: () => request('host.getConnections', {})");
    expect(source).toContain("listConnections: (options) => request('host.listConnections', options || {})");
    expect(source).toContain("connections: Object.freeze({");

    const messages: any[] = [];
    const target = { postMessage: (message: unknown) => messages.push(message) } as unknown as Window;
    const bridge = new PluginHostBridge(plugin(["host.connections:read"]), workbench, {}, () => target, {
      invoke: vi.fn(),
      notify: vi.fn(),
      sendBinary: vi.fn(),
      readAsset: vi.fn(),
      listAllConnections: vi.fn(() => []),
    });
    bridge.handleWindowMessage({ source: target, data: { source: "dbx-plugin", version: 1, type: "ready" } } as MessageEvent);
    expect(messages.some((m) => m.type === "init" && m.capabilities?.connectionsApi === true)).toBe(true);
  });
});

// The plugin-side close shortcut has to cooperate with whatever the plugin's
// focused control already did with the key. A terminal (xterm) turns Ctrl+W
// into a control byte and claims the event; while the host registered its
// listener in the CAPTURE phase it closed the tab before the terminal ever saw
// the key. These tests boot the real injected SDK inside the DOM and dispatch a
// bubbling keydown on a descendant node, because only real event propagation
// shows the capture/bubble difference: a capture-phase listener runs before the
// terminal textarea, a bubble-phase listener after it.
describe("plugin close-tab shortcut vs. terminal key handling", () => {
  const posted: unknown[] = [];
  let booted = false;

  // Boot once: every boot registers another window keydown listener, and stale
  // listeners would answer the next test's keystrokes.
  function bootSdk(): void {
    if (booted) return;
    booted = true;
    const parent = { postMessage: (message: unknown) => posted.push(message) };
    new Function("window", "parent", "addEventListener", "document", pluginSdkSource())(window, parent, window.addEventListener.bind(window), document);
  }

  function shortcuts(): Array<{ source?: string; type?: string; shortcut?: string }> {
    return posted.filter((message) => (message as { type?: string }).type === "shortcut") as Array<{ source?: string; type?: string; shortcut?: string }>;
  }

  function mountTerminal(consume?: (event: { preventDefault: () => void; stopPropagation: () => void }) => void): HTMLTextAreaElement {
    const container = document.createElement("div");
    const textarea = document.createElement("textarea");
    container.appendChild(textarea);
    document.body.appendChild(container);
    if (consume) textarea.addEventListener("keydown", consume);
    return textarea;
  }

  function press(target: EventTarget, init: KeyboardEventInit, overrides?: Record<string, unknown>): KeyboardEvent {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    for (const [name, value] of Object.entries(overrides || {})) Object.defineProperty(event, name, { value, configurable: true });
    target.dispatchEvent(event);
    return event;
  }

  beforeEach(() => {
    bootSdk();
    posted.length = 0;
  });

  it("keeps the tab open when the focused terminal consumes Ctrl+W", () => {
    // xterm's shape: claim the key so the browser and the host both back off.
    const textarea = mountTerminal((event) => {
      event.preventDefault();
      event.stopPropagation();
    });

    const event = press(textarea, { key: "w", ctrlKey: true });

    expect(event.defaultPrevented).toBe(true);
    expect(shortcuts()).toEqual([]);
    textarea.parentElement?.remove();
  });

  it("keeps the tab open when a consumer only calls preventDefault", () => {
    const textarea = mountTerminal((event) => event.preventDefault());

    press(textarea, { key: "w", ctrlKey: true });

    expect(shortcuts()).toEqual([]);
    textarea.parentElement?.remove();
  });

  it("still closes the tab exactly once per unconsumed Ctrl+W or Cmd+W", () => {
    const textarea = mountTerminal();

    press(textarea, { key: "w", ctrlKey: true });
    expect(shortcuts()).toHaveLength(1);
    expect(shortcuts()[0]).toMatchObject({ source: "dbx-plugin", type: "shortcut", shortcut: "closeTab" });

    press(textarea, { key: "w", metaKey: true });
    expect(shortcuts()).toHaveLength(2);
    expect(shortcuts()[1]).toMatchObject({ shortcut: "closeTab" });
    textarea.parentElement?.remove();
  });

  it("leaves Tab, IME composition, and excluded modifier combinations alone", () => {
    const textarea = mountTerminal();

    press(textarea, { key: "Tab", ctrlKey: true });
    press(textarea, { key: "w", ctrlKey: true, shiftKey: true });
    press(textarea, { key: "w", ctrlKey: true, altKey: true });
    press(textarea, { key: "w", ctrlKey: true }, { isComposing: true });
    press(textarea, { key: "w" });

    expect(shortcuts()).toEqual([]);
    textarea.parentElement?.remove();
  });
});
