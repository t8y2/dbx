import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

describe("queryStore cancel timeout recovery", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    vi.unstubAllGlobals();
    installLocalStorage();
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("clears cancelling state when cancelQuery does not return", async () => {
    const cancelQuery = vi.fn(() => new Promise(() => undefined));

    vi.doMock("@/lib/backend/api", () => ({ cancelQuery }));

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "query_1");
    store.setExecutingWithId(tabId, "exec-1");

    const cancel = store.cancelTabExecution(tabId);
    expect(store.tabs[0]?.isCancelling).toBe(true);

    await vi.advanceTimersByTimeAsync(10_001);
    const result = await cancel;

    expect(result).toBe(false);
    expect(cancelQuery).toHaveBeenCalledWith("exec-1");
    expect(store.tabs[0]).toMatchObject({
      isExecuting: false,
      isCancelling: false,
      executionId: undefined,
      executingResultRunId: undefined,
    });
    expect(store.tabs[0]?.result?.rows[0]?.[0]).toContain("Cancel request timed out");
  }, 15_000);

  it("clears cancelling state when cancel is acknowledged but execution does not settle", async () => {
    const cancelQuery = vi.fn(() => Promise.resolve(true));

    vi.doMock("@/lib/backend/api", () => ({ cancelQuery }));

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("duckdb-1", "main", "query_1");
    store.setExecutingWithId(tabId, "exec-1");
    store.tabs[0]!.batchSqlExecution = {
      executionId: "exec-1",
      submittedSql: "SELECT 1; SELECT 2",
      editorFingerprint: "fingerprint",
      sourceOffset: 0,
      completed: 0,
      total: 2,
      startedAt: Date.now(),
      items: [
        { statementIndex: 0, sql: "SELECT 1", from: 0, to: 8, status: "running" },
        { statementIndex: 1, sql: "SELECT 2", from: 10, to: 18, status: "pending" },
      ],
    };

    const cancel = store.cancelTabExecution(tabId);
    await vi.advanceTimersByTimeAsync(1);
    expect(await cancel).toBe(true);
    expect(store.tabs[0]?.isCancelling).toBe(true);

    await vi.advanceTimersByTimeAsync(2_001);

    expect(cancelQuery).toHaveBeenCalledWith("exec-1");
    expect(store.tabs[0]).toMatchObject({
      isExecuting: false,
      isCancelling: false,
      executionId: undefined,
      executingResultRunId: undefined,
      batchSqlExecution: {
        finishedAt: expect.any(Number),
        items: [{ status: "cancelled" }, { status: "skipped" }],
      },
    });
    expect(store.tabs[0]?.result?.rows[0]?.[0]).toContain("Query canceled");
  }, 15_000);

  it.each([true, false])("preserves the running MySQL statement until the disconnect decision (%s)", async (accepted) => {
    const cancelQuery = vi.fn().mockRejectedValueOnce(new Error("MYSQL_DISCONNECT_REQUIRED:23")).mockResolvedValueOnce(true);
    vi.doMock("@/lib/backend/api", () => ({ cancelQuery }));
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql", "app", "query_1");
    store.setExecutingWithId(id, "exec-1");
    const confirm = vi.fn(() => {
      expect(store.tabs[0]).toMatchObject({ isExecuting: true, executionId: "exec-1" });
      return accepted;
    });
    vi.stubGlobal("window", { confirm });
    expect(await store.cancelTabExecution(id)).toBe(accepted);
    expect(confirm).toHaveBeenCalledOnce();
    if (accepted) {
      expect(cancelQuery).toHaveBeenLastCalledWith("exec-1", "23");
      expect(store.tabs[0]?.isExecuting).toBe(false);
    } else {
      expect(cancelQuery).toHaveBeenCalledTimes(1);
      expect(store.tabs[0]).toMatchObject({ isExecuting: true, isCancelling: false, executionId: "exec-1" });
    }
  });

  it("ignores a disconnect decision if the statement has been replaced", async () => {
    const cancelQuery = vi.fn().mockRejectedValueOnce(new Error("MYSQL_DISCONNECT_REQUIRED:77"));
    vi.doMock("@/lib/backend/api", () => ({ cancelQuery }));
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql", "app", "query_1");
    store.setExecutingWithId(id, "exec-1");
    vi.stubGlobal("window", {
      confirm: () => {
        store.setExecutingWithId(id, "exec-2");
        return true;
      },
    });
    expect(await store.cancelTabExecution(id)).toBe(false);
    expect(cancelQuery).toHaveBeenCalledTimes(1);
    expect(store.tabs[0]).toMatchObject({ isExecuting: true, executionId: "exec-2" });
  });

  it("keeps listening for the result if disconnect confirmation fails", async () => {
    const cancelQuery = vi.fn().mockRejectedValueOnce(new Error("MYSQL_DISCONNECT_REQUIRED:7")).mockRejectedValueOnce(new Error("Confirmation failed"));
    vi.doMock("@/lib/backend/api", () => ({ cancelQuery }));
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("mysql", "app", "query_1");
    store.setExecutingWithId(id, "exec-1");
    vi.stubGlobal("window", { confirm: () => true, setTimeout });
    expect(await store.cancelTabExecution(id)).toBe(false);
    expect(store.tabs[0]).toMatchObject({ isExecuting: true, isCancelling: false, executionId: "exec-1" });
  });
});
