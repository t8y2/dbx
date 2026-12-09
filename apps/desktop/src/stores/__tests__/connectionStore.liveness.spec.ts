import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ConnectionConfig } from "@/types/database";

const connectionIsOpen = vi.hoisted(() => vi.fn());
const buildTableSelectSql = vi.hoisted(() => vi.fn());
const executeMulti = vi.hoisted(() => vi.fn());

function postgresConfig(id: string): ConnectionConfig {
  return { id, name: id, db_type: "postgres", host: "127.0.0.1", port: 5432, username: "test", password: "", database: "app", query_timeout_secs: 30 };
}

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

/**
 * Backend connection-liveness messages (#4339).
 *
 * The backend publishes `lost` only once a connection has no pools left, but the message is
 * asynchronous: it can be delivered after the user already reconnected. The store therefore
 * confirms with the read-only `connectionIsOpen` before it touches the sidebar, and must never
 * confirm with `checkConnectionHealth` (which removes pools and reconnects).
 *
 * `resync` is sent when the transport dropped messages; those are unrecoverable, so the store
 * re-checks everything it still shows as connected.
 */
describe("connectionStore keepalive liveness", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    installLocalStorage();
    setActivePinia(createPinia());
    i18n.global.locale.value = "en";
    connectionIsOpen.mockReset();
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      connectionIsOpen,
      buildTableSelectSql,
      executeMulti,
      analyzeEditableQueryEditability: vi.fn().mockResolvedValue({ editable: false, reason: "complex-query" }),
      prepareQueryPaginationExecutionPlan: vi.fn().mockResolvedValue({ useAgentResultSession: false }),
      disconnectDb: vi.fn().mockResolvedValue(undefined),
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      listInstalledAgents: vi.fn().mockResolvedValue([]),
      loadSchemaCache: vi.fn().mockResolvedValue(null),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveSchemaCache: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
      saveOpenTabsState: vi.fn().mockResolvedValue(undefined),
      closeClientConnectionSession: vi.fn().mockResolvedValue(undefined),
      closeQuerySession: vi.fn().mockResolvedValue(undefined),
    }));
  });

  async function loadStore() {
    const { useConnectionStore } = await import("@/stores/connectionStore");
    return useConnectionStore();
  }

  it("flips the sidebar offline only once the read-only confirm reports no pool", async () => {
    connectionIsOpen.mockResolvedValue(false);
    const store = await loadStore();
    store.connectedIds.add("c1");

    await store.handleConnectionLivenessMessage({ kind: "lost", connectionId: "c1", failureKind: "probe_failed" });

    expect(connectionIsOpen).toHaveBeenCalledWith("c1");
    expect(store.connectedIds.has("c1")).toBe(false);
  });

  it("keeps the connection when the confirm reports it open again", async () => {
    // A reconnect that finished before the message was delivered: the pool is back, so a late
    // message must not grey out a connection the user is actively using.
    connectionIsOpen.mockResolvedValue(true);
    const store = await loadStore();
    store.connectedIds.add("c1");

    await store.handleConnectionLivenessMessage({ kind: "lost", connectionId: "c1", failureKind: "timed_out" });

    expect(store.connectedIds.has("c1")).toBe(true);
  });

  it("ignores messages for connections this frontend does not consider connected", async () => {
    const store = await loadStore();

    await store.handleConnectionLivenessMessage({
      kind: "lost",
      connectionId: "never-connected",
      failureKind: "probe_failed",
    });

    expect(connectionIsOpen).not.toHaveBeenCalled();
    expect(store.connectedIds.size).toBe(0);
  });

  it("leaves the sidebar untouched when the confirm itself fails", async () => {
    // A failed confirm says nothing about the connection, so the status must not be guessed.
    connectionIsOpen.mockRejectedValue(new Error("ipc unavailable"));
    const store = await loadStore();
    store.connectedIds.add("c1");

    await store.handleConnectionLivenessMessage({ kind: "lost", connectionId: "c1", failureKind: "probe_failed" });

    expect(store.connectedIds.has("c1")).toBe(true);
  });

  it("re-checks every connected connection on a resync instead of keeping a dropped loss", async () => {
    // The transport dropped messages, so the ids whose loss was dropped are unknown: the store
    // has to re-check the whole connected set, or one sidebar stays green indefinitely.
    const store = await loadStore();
    store.connectedIds.add("dead");
    store.connectedIds.add("alive");
    connectionIsOpen.mockImplementation((connectionId: string) => Promise.resolve(connectionId === "alive"));

    await store.handleConnectionLivenessMessage({ kind: "resync" });

    expect(connectionIsOpen).toHaveBeenCalledWith("dead");
    expect(connectionIsOpen).toHaveBeenCalledWith("alive");
    expect(store.connectedIds.has("dead")).toBe(false);
    expect(store.connectedIds.has("alive")).toBe(true);
  });

  it("does not query the backend on a resync when nothing is connected", async () => {
    const store = await loadStore();

    await store.handleConnectionLivenessMessage({ kind: "resync" });

    expect(connectionIsOpen).not.toHaveBeenCalled();
  });

  it("expires only the remotely drained connection's row locator memory even when it already reopened", async () => {
    const store = await loadStore();
    const { captureRowIdLocatorScope, markRowIdLocatorUnsupported, rowIdLocatorUnsupported } = await import("@/lib/table/tableRowIdSupport");
    store.addEphemeralConnection(postgresConfig("c1"));
    store.addEphemeralConnection(postgresConfig("c2"));
    connectionIsOpen.mockResolvedValue(true);
    await store.handleConnectionLivenessMessage({ kind: "invalidated", connectionId: "c1", generation: "9007199254740992" });
    const oldScope = captureRowIdLocatorScope(store, "c1")!;
    const siblingScope = captureRowIdLocatorScope(store, "c2")!;
    markRowIdLocatorUnsupported(oldScope, "before reopen");
    markRowIdLocatorUnsupported(siblingScope, "sibling");

    await store.syncSharedConnectionState("c1");
    await store.handleConnectionLivenessMessage({ kind: "invalidated", connectionId: "c1", generation: "9007199254740993" });

    expect(store.connectedIds.has("c1")).toBe(true);
    expect(store.connectionStateRevision("c1")).toBe(oldScope.revision);
    expect(oldScope.isCurrent()).toBe(false);
    markRowIdLocatorUnsupported(oldScope, "late fallback");
    const newScope = captureRowIdLocatorScope(store, "c1")!;
    expect(rowIdLocatorUnsupported(newScope, "before reopen")).toBe(false);
    expect(rowIdLocatorUnsupported(newScope, "late fallback")).toBe(false);
    expect(rowIdLocatorUnsupported(siblingScope, "sibling")).toBe(true);

    markRowIdLocatorUnsupported(newScope, "after reopen");
    await store.handleConnectionLivenessMessage({ kind: "invalidated", connectionId: "c1", generation: "9007199254740993" });
    await store.handleConnectionLivenessMessage({ kind: "invalidated", connectionId: "c1", generation: "9007199254740992" });
    expect(rowIdLocatorUnsupported(newScope, "after reopen")).toBe(true);
  });

  it("forgets locator memory on a confirmed loss, subscriber lag, and stream reconnect", async () => {
    const store = await loadStore();
    const { captureRowIdLocatorScope, markRowIdLocatorUnsupported, rowIdLocatorUnsupported } = await import("@/lib/table/tableRowIdSupport");
    store.addEphemeralConnection(postgresConfig("c1"));
    connectionIsOpen.mockResolvedValue(false);
    const beforeLoss = captureRowIdLocatorScope(store, "c1")!;
    await store.handleConnectionLivenessMessage({ kind: "lost", connectionId: "c1", failureKind: "probe_failed" });
    expect(beforeLoss.isCurrent()).toBe(false);

    const beforeLag = captureRowIdLocatorScope(store, "c1")!;
    await store.handleConnectionLivenessMessage({ kind: "invalidated", connectionId: "c1", generation: "10" });
    expect(beforeLag.isCurrent()).toBe(false);
    const laggedScope = captureRowIdLocatorScope(store, "c1")!;
    markRowIdLocatorUnsupported(laggedScope);
    await store.handleConnectionLivenessMessage({ kind: "resync" });
    expect(laggedScope.isCurrent()).toBe(false);
    const beforeGap = captureRowIdLocatorScope(store, "c1")!;
    expect(rowIdLocatorUnsupported(beforeGap)).toBe(false);

    await store.handleConnectionLivenessMessage({ kind: "transport_lost" });
    expect(beforeGap.isCurrent()).toBe(false);
    expect(captureRowIdLocatorScope(store, "c1")).toBeUndefined();
    await store.handleConnectionLivenessMessage({ kind: "transport_ready" });
    expect(beforeGap.isCurrent()).toBe(false);
    const afterRestart = captureRowIdLocatorScope(store, "c1")!;
    await store.handleConnectionLivenessMessage({ kind: "invalidated", connectionId: "c1", generation: "1" });
    expect(afterRestart.isCurrent()).toBe(false);
  });

  it("retries a locator when a keepalive drain arrives after the connection reopened during fallback", async () => {
    const connectionStore = await loadStore();
    const { useQueryStore } = await import("@/stores/queryStore");
    const queryStore = useQueryStore();
    connectionStore.addEphemeralConnection(postgresConfig("c1"));
    vi.spyOn(connectionStore, "ensureConnected").mockResolvedValue(undefined);
    const tabId = queryStore.createTab("c1", "app", "users", "data", "public");
    queryStore.setTableMeta(tabId, {
      schema: "public",
      tableName: "users",
      tableType: "TABLE",
      columns: [{ name: "value", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null }],
      primaryKeys: [],
    });
    buildTableSelectSql.mockImplementation(async ({ includeRowId }: { includeRowId: boolean }) => (includeRowId ? 'SELECT tableoid AS "__DBX_ROWID", * FROM public.users' : "SELECT * FROM public.users"));
    const result = [{ columns: ["value"], rows: [["returned"]], affected_rows: 0, execution_time_ms: 1 }];
    let replyToFallback!: (rows: typeof result) => void;
    executeMulti
      .mockReset()
      .mockRejectedValueOnce(new Error("System column tableoid is not supported"))
      .mockImplementationOnce(() => new Promise((resolve) => (replyToFallback = resolve)))
      .mockResolvedValue(result);

    const refresh = queryStore.refreshDataTab(tabId);
    await vi.waitFor(() => expect(executeMulti).toHaveBeenCalledTimes(2));
    expect(buildTableSelectSql).toHaveBeenNthCalledWith(2, expect.objectContaining({ includeRowId: false }));
    connectionIsOpen.mockResolvedValue(true);
    await connectionStore.syncSharedConnectionState("c1");
    await connectionStore.handleConnectionLivenessMessage({ kind: "invalidated", connectionId: "c1", generation: "1" });
    await connectionStore.handleConnectionLivenessMessage({ kind: "lost", connectionId: "c1", failureKind: "probe_failed" });
    expect(connectionStore.connectedIds.has("c1")).toBe(true);
    replyToFallback(result);
    await refresh;

    await expect(queryStore.refreshDataTab(tabId)).resolves.toBe(true);
    expect(buildTableSelectSql).toHaveBeenLastCalledWith(expect.objectContaining({ includeRowId: true }));
  });

  it("drops a stale confirm that lands after a newer connection attempt", async () => {
    // The revision guard: a `lost` message captured before a newer connect/disconnect attempt
    // must not grey out the connection that attempt produced. Only `disconnect` (and the
    // connect path it mirrors) advances the generation, so the test drives it for real.
    let resolveConfirm: (open: boolean) => void = () => {};
    connectionIsOpen.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveConfirm = resolve;
        }),
    );
    vi.doMock("@/stores/settingsStore", () => ({
      useSettingsStore: () => ({ editorSettings: { disconnectTabHandlingMode: "keep-tabs" } }),
    }));
    vi.doMock("@/stores/queryStore", () => ({
      useQueryStore: () => ({
        closeConnectionTabs: vi.fn(),
        releaseConnectionTabs: vi.fn(),
        flushPendingPersist: vi.fn().mockResolvedValue(undefined),
      }),
    }));

    const store = await loadStore();
    store.connectedIds.add("c1");

    const pending = store.handleConnectionLivenessMessage({
      kind: "lost",
      connectionId: "c1",
      failureKind: "probe_failed",
    });
    // The user drops and re-establishes the connection while the probe is still in flight.
    await store.disconnect("c1");
    store.connectedIds.add("c1");

    resolveConfirm(false);
    await pending;

    expect(store.connectedIds.has("c1")).toBe(true);
  });
});
