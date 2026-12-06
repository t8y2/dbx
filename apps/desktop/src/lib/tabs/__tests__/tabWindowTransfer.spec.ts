// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  consumeDetachedTabTransfer,
  createTabWindowGroupTransfer,
  createDetachedTabWindow,
  decodeTabWindowTransfer,
  encodeTabWindowTransfer,
  isDetachedTabWindow,
  listenForTabWindowTransfer,
  listenForTabWindowInfoRequest,
  listenForTabWindowInfoResponse,
  otherTabWindowsMayUseSchema,
  storeDetachedTabTransfer,
  tabWindowTransferEntries,
  tabsUseSchema,
  type TabWindowInfoRequest,
  type TabWindowTransferPayload,
} from "@/lib/tabs/tabWindowTransfer";
import type { QueryTab } from "@/types/database";

const bridge = vi.hoisted(() => ({
  listen: vi.fn(async (_event: string, _handler: (event: { payload: unknown }) => void) => () => {}),
  invoke: vi.fn(async (_command: string, _args: unknown) => null),
  emit: vi.fn(async (_event: string, _label: string) => {}),
  emitTo: vi.fn(async (_target: { label: string }, _event: string, _payload: TabWindowInfoRequest) => {}),
  getAllWindows: vi.fn(async () => [{ label: "main" }, { label: "dbx-tab-query" }, { label: "detached-tab-table" }, { label: "dbx-tab-drag-preview" }, { label: "settings" }]),
  created: vi.fn(),
  monitor: vi.fn(),
}));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: bridge.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ emit: bridge.emit, emitTo: bridge.emitTo }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: "main" }),
  getAllWindows: bridge.getAllWindows,
  cursorPosition: async () => ({ x: 2980, y: 1800 }),
  monitorFromPoint: bridge.monitor,
  currentMonitor: async () => null,
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({ listen: bridge.listen }),
  WebviewWindow: class {
    constructor(label: string, options: unknown) {
      bridge.created(label, options);
    }
    async once(event: string, callback: () => void) {
      if (event === "tauri://created") queueMicrotask(callback);
      return () => {};
    }
  },
}));

const transfer: TabWindowTransferPayload = {
  transferId: "detached-transfer",
  sourceWindowLabel: "main",
  tab: {
    id: "tab-1",
    title: "Query 1",
    connectionId: "connection-1",
    database: "db",
    sql: "select 1",
  },
};

beforeEach(() => {
  bridge.monitor.mockResolvedValue({ scaleFactor: 2, position: { x: 0, y: 0 }, size: { width: 3024, height: 1964 }, workArea: { position: { x: 0, y: 48 }, size: { width: 3024, height: 1800 } } });
});

afterEach(() => {
  window.history.replaceState(null, "", "/");
  window.localStorage.clear();
  window.sessionStorage.clear();
  bridge.invoke.mockReset();
  bridge.emit.mockClear();
  bridge.emitTo.mockReset();
  bridge.created.mockClear();
});

describe("detached tab window role", () => {
  it("announces a newly created workspace and clamps its placement before showing it", async () => {
    expect(await createDetachedTabWindow(transfer, { x: 1490, y: 900 })).toBe(true);
    expect(bridge.created).toHaveBeenCalledWith(`dbx-tab-${transfer.transferId}`, expect.objectContaining({ x: 300, y: 112, width: 1200, height: 800 }));
    await vi.waitFor(() => expect(bridge.emit).toHaveBeenCalledWith("dbx:workspace-windows-changed", `dbx-tab-${transfer.transferId}`));
  });
  it("lets the OS place the window when no monitor bounds are available", async () => {
    bridge.monitor.mockResolvedValue(null);
    expect(await createDetachedTabWindow(transfer, { x: 5000, y: 5000 })).toBe(true);
    expect(bridge.created.mock.calls[0][1]).not.toHaveProperty("x");
    expect(bridge.created.mock.calls[0][1]).not.toHaveProperty("y");
  });
  it("survives consuming the one-time transfer URL token", async () => {
    await storeDetachedTabTransfer(transfer);
    window.history.replaceState(null, "", `/?dbxTransfer=${transfer.transferId}`);

    expect(isDetachedTabWindow()).toBe(true);
    expect((await consumeDetachedTabTransfer())?.transferId).toBe(transfer.transferId);
    expect(window.location.search).not.toContain("dbxTransfer");
    expect(isDetachedTabWindow()).toBe(true);
  });
});

describe("window transfer event routing", () => {
  it.each([
    ["dbx:tab-window-transfer", listenForTabWindowTransfer],
    ["dbx:tab-window-info-request", listenForTabWindowInfoRequest],
    ["dbx:tab-window-info-response", listenForTabWindowInfoResponse],
  ] as const)("scopes %s to the receiving WebView", async (eventName, subscribe) => {
    bridge.listen.mockClear();
    const handler = vi.fn();
    await subscribe(handler);
    expect(bridge.listen).toHaveBeenCalledWith(eventName, expect.any(Function));
    const listener = bridge.listen.mock.calls[0][1];
    listener({ payload: transfer });
    expect(handler).toHaveBeenCalledWith(transfer);
  });

  it("uses the native handoff when separate WebViews do not share localStorage", async () => {
    bridge.invoke.mockImplementation(async (command) => {
      if (command === "load_detached_tab_handoff") return transfer;
      return null;
    });
    window.localStorage.clear();
    window.history.replaceState(null, "", `/?dbxTransfer=${transfer.transferId}`);
    expect((await consumeDetachedTabTransfer())?.transferId).toBe(transfer.transferId);
    expect(bridge.invoke).toHaveBeenCalledWith("load_detached_tab_handoff", { tabId: `dbx-tab-window-transfer:${transfer.transferId}` });
  });
});

describe("schema checks in other windows", () => {
  const scope = { connectionId: "pg", database: "app", schema: "public" };

  it("checks the actual execution target of a multi-database result", () => {
    const tab = {
      connectionId: "editor",
      database: "different",
      schema: "scratch",
      resultRuns: [{ multiDbExecution: { target: scope } }],
    } as QueryTab;
    expect(tabsUseSchema([tab], scope)).toBe(true);
    expect(tabsUseSchema([tab], { ...scope, connectionId: "other" })).toBe(false);
    expect(tabsUseSchema([tab], { ...scope, database: "other" })).toBe(false);
    expect(tabsUseSchema([tab], { ...scope, schema: "other" })).toBe(false);
  });

  it.each([true, false, undefined])("blocks unless each workspace confirms the schema is clear (%j)", async (schemaInUse) => {
    const unlisten = vi.fn();
    bridge.listen.mockImplementationOnce(async (_event, handler) => {
      bridge.emitTo.mockImplementation(async ({ label }, _event, request) => {
        const reply = { requestId: request.requestId, windowLabel: label, activeTabTitle: "Query" };
        handler({ payload: { ...reply, requestId: "different-request", schemaInUse: true } });
        handler({ payload: { ...reply, schemaInUse: label === "detached-tab-table" ? schemaInUse : false } });
      });
      return unlisten;
    });

    expect(await otherTabWindowsMayUseSchema(scope)).toBe(schemaInUse !== false);
    expect(bridge.emitTo.mock.calls.map(([target]) => target.label)).toEqual(["dbx-tab-query", "detached-tab-table"]);
    expect(bridge.emitTo).toHaveBeenCalledWith({ kind: "WebviewWindow", label: "dbx-tab-query" }, "dbx:tab-window-info-request", expect.objectContaining({ sourceWindowLabel: "main", schemaScope: scope }));
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("blocks when a new workspace opens while previous windows are replying", async () => {
    bridge.getAllWindows.mockResolvedValueOnce([{ label: "main" }, { label: "dbx-tab-query" }]);
    bridge.listen.mockImplementationOnce(async (_event, handler) => {
      bridge.emitTo.mockImplementation(async ({ label }, _name, request) => handler({ payload: { requestId: request.requestId, windowLabel: label, schemaInUse: false } }));
      return () => {};
    });
    // The default second enumeration includes a new detached table window.
    expect(await otherTabWindowsMayUseSchema(scope)).toBe(true);
  });

  it("blocks when a live workspace does not reply and removes its listener", async () => {
    vi.useFakeTimers();
    const unlisten = vi.fn();
    try {
      bridge.listen.mockResolvedValueOnce(unlisten);
      const usage = otherTabWindowsMayUseSchema(scope);
      await vi.waitFor(() => expect(bridge.emitTo).toHaveBeenCalledTimes(2));
      await vi.runAllTimersAsync();
      expect(await usage).toBe(true);
      expect(unlisten).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("group window transfers", () => {
  const first = { ...transfer.tab, mode: "query", originalSql: "", createdAt: 1 } as QueryTab;
  const second = { ...first, id: "tab-2", title: "Query 2", sql: "select 2", pinned: true } as QueryTab;

  it("round-trips ordered tabs and the active tab through the shared transfer", async () => {
    const payload = createTabWindowGroupTransfer([first, second, first], "main", second.id)!;
    const decoded = decodeTabWindowTransfer(encodeTabWindowTransfer(payload))!;
    expect(tabWindowTransferEntries(decoded).map((entry) => entry.tab.id)).toEqual([first.id, second.id]);
    expect(decoded.activeTabId).toBe(second.id);
    expect(decoded.additionalTabs?.[0].liveTab?.sql).toBe(second.sql);
    expect(decoded.additionalTabs?.[0].tab.pinned).toBe(true);
    await storeDetachedTabTransfer(payload);
    window.history.replaceState(null, "", `/?dbxTransfer=${payload.transferId}`);
    expect((await consumeDetachedTabTransfer())?.additionalTabs).toEqual(payload.additionalTabs);
  });

  it("does not create an empty transfer and defaults selection to a group member", () => {
    expect(createTabWindowGroupTransfer([], "main")).toBeNull();
    expect(createTabWindowGroupTransfer([first, second], "main", "other-tab")?.activeTabId).toBe(first.id);
  });

  it.each([{ additionalTabs: [{ tab: { id: "tab-1" } }] }, { additionalTabs: [{ tab: {} }] }, { additionalTabs: "invalid" }, { additionalTabs: [{ tab: { id: "tab-2" }, liveTab: { id: "wrong-tab" } }] }, { additionalTabs: [{ tab: { id: "tab-2" } }], activeTabId: "unrelated-tab" }])(
    "rejects incomplete or ambiguous group payloads: %j",
    (patch) => {
      expect(decodeTabWindowTransfer(JSON.stringify({ ...transfer, ...patch }))).toBeNull();
    },
  );
});
