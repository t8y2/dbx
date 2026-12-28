import { afterEach, describe, expect, it, vi } from "vitest";
import { beginManualTransaction, executeInManualTransaction, commitManualTransaction, rollbackManualTransaction, closeQuerySession, cancelQueryAndWait } from "@/lib/backend/http";

afterEach(() => vi.unstubAllGlobals());

describe("embedded desktop manual transaction transport", () => {
  it("does not start a transaction on a browser-only deployment", async () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    await expect(beginManualTransaction("test", "db")).rejects.toThrow("desktop app");
    expect(request).not.toHaveBeenCalled();
  });

  it("does not start an unbound SQL transaction for a routine workspace", async () => {
    vi.stubGlobal("__DBX_SHELL__", { isShell: true });
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    await expect(beginManualTransaction("c", "db", "schema", undefined, "routine-tab")).rejects.toThrow("routine execution");
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps the transaction id, cancellation and cursor cleanup separate", async () => {
    vi.stubGlobal("__DBX_SHELL__", { isShell: true });
    const calls: unknown[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push([url, JSON.parse(String(init.body))]);
      return new Response(JSON.stringify(url.endsWith("/begin") ? "txn-a" : {}));
    });
    const id = await beginManualTransaction("c", "db", "schema");
    await executeInManualTransaction(id, "select 1", "db", "schema", 12, false, 10, "result-a", "select 1", "run-a", 30);
    await cancelQueryAndWait("run-a");
    await closeQuerySession("c", "db", "result-a", undefined, undefined, id);
    await commitManualTransaction(id);
    await rollbackManualTransaction("txn-b");
    expect(calls).toEqual([
      ["/api/query/manual/begin", { connectionId: "c", database: "db", schema: "schema" }],
      ["/api/query/manual/execute", { txnSessionId: "txn-a", sql: "select 1", database: "db", schema: "schema", maxRows: 12, tableDataPreview: false, pageSize: 10, resultSessionId: "result-a", classificationSql: "select 1", executionId: "run-a", timeoutSecs: 30 }],
      ["/api/query/cancel-conditional-update", { executionId: "run-a" }],
      ["/api/query/manual/close-result", { connectionId: "c", sessionId: "result-a", txnSessionId: "txn-a" }],
      ["/api/query/manual/commit", { txnSessionId: "txn-a" }],
      ["/api/query/manual/rollback", { txnSessionId: "txn-b" }],
    ]);
  });

  it("forwards the partial-results opt-in only when the caller asks", async () => {
    vi.stubGlobal("__DBX_SHELL__", { isShell: true });
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify([]));
    });
    await executeInManualTransaction("txn", "select 1", "db");
    await executeInManualTransaction("txn", "select 1", "db", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, true);
    expect("preservePartialResults" in bodies[0]!).toBe(false);
    expect(bodies[1]?.preservePartialResults).toBe(true);
  });
});
