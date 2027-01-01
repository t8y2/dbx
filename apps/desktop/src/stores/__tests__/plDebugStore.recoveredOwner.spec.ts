import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import type { PlDebugReceipt, PlDebugSnapshot, PlDebugStartIntent } from "@/lib/debug/plDebugProtocol";

const guard = vi.hoisted(() => ({ run: vi.fn() }));
const settings = vi.hoisted(() => ({ productionDatabases: [] as string[] }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
vi.mock("@/lib/backend/debugLog", () => ({ appendDebugLog: vi.fn(), isDebugLoggingEnabled: () => false }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ connections: [{ id: "conn", name: "Fixture", production_databases: settings.productionDatabases }] }) }));
vi.mock("@/lib/database/productionExecutionGuard", () => ({ executeWithProductionContextGuard: (options: unknown) => guard.run(options) }));

import { usePlDebugStore } from "../plDebugStore";

const request = { objectType: "ANONYMOUS", source: "BEGIN NULL; END;", schema: "APP" };
const confirmation = { riskAccepted: true, expectedConnectionRevision: "epoch:0" };
let pinia: ReturnType<typeof createPinia>;
let epoch: string;
let snapshot: PlDebugSnapshot | null;
let start: PlDebugStartIntent | null;
let loseStart: boolean;
let loseClose: boolean;
let loseControl: boolean;
let startFailed: boolean;
let readResult: ((body: Record<string, unknown>) => unknown) | null;
let operationResult: unknown;
let operationState: PlDebugReceipt["state"];
let exceptionStateOverride: boolean | undefined;
let rejectSubmission: { path: "start" | "operate" | "operation"; code: string; operationOutcome: "not_started" | "unknown" } | null;
let fetchMock: ReturnType<typeof vi.fn>;
const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
const receipts = new Map<string, PlDebugReceipt>();

function newStore() {
  if (pinia) disposePinia(pinia);
  pinia = createPinia();
  setActivePinia(pinia);
  return usePlDebugStore();
}

beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("sessionStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
  calls.length = 0;
  receipts.clear();
  epoch = "epoch";
  snapshot = null;
  start = null;
  loseStart = false;
  loseClose = false;
  loseControl = false;
  startFailed = false;
  readResult = null;
  operationResult = undefined;
  operationState = "succeeded";
  exceptionStateOverride = undefined;
  rejectSubmission = null;
  settings.productionDatabases = [];
  guard.run.mockImplementation((options: { execute: () => Promise<unknown> }) => options.execute());
  fetchMock = vi.fn(async (url: string, options: RequestInit) => {
    const path = url.split("/").pop()!;
    const body = JSON.parse(String(options.body));
    calls.push({ path, body });
    if (rejectSubmission?.path === path)
      return new Response(
        JSON.stringify({
          version: 1,
          code: rejectSubmission.code,
          messageKey: "backendErrors.plDebug.admissionRejected",
          messageParams: {},
          source: "legacyBackend",
          origin: { subsystem: "backend", adapter: "legacy" },
          operationOutcome: rejectSubmission.operationOutcome,
          detail: "The debug state changed",
        }),
        { status: 409 },
      );
    let result: unknown;
    if (path === "bootstrap") result = { serverEpoch: epoch, heartbeatSeconds: 3600, leaseSeconds: 120, cleanupSeconds: 60 };
    else if (path === "start") {
      start = body as PlDebugStartIntent;
      snapshot = {
        serverEpoch: epoch,
        sessionId: "original-session",
        connectionId: start.connectionId,
        database: start.database,
        clientSessionId: start.clientSessionId,
        startOperationId: start.operationId,
        generation: 1,
        revision: 2,
        state: startFailed ? "unknown" : "paused",
        startState: startFailed ? "failed" : "succeeded",
        startError: startFailed ? "native start refused" : "",
        executionOutcome: startFailed ? "not_started" : "pending",
        executionStopped: false,
        releaseState: "open",
        transactionOutcome: "not_started",
        runtimeExited: false,
        closing: false,
        activeOperationId: null,
        stopRevision: 1,
        target: start.target,
        line: "7",
        exceptionBreakpoint: false,
      };
      result = { serverEpoch: epoch, sessionId: snapshot.sessionId, operationId: start.operationId, generation: 1, revision: 2, state: "succeeded", dispatched: true, result: snapshot, error: null } satisfies PlDebugReceipt;
      receipts.set(start.operationId, result as PlDebugReceipt);
      if (loseStart) throw new TypeError("start response lost");
    } else if (path === "list") result = snapshot ? [{ ...snapshot, sessionId: "decoy", clientSessionId: "other-workspace" }, snapshot] : [];
    else if (path === "status" || path === "heartbeat") result = snapshot;
    else if (path === "operation") result = receipts.get(String(body.operationId));
    else if (path === "discard-results") result = null;
    else if (path === "read") result = readResult ? await readResult(body) : { output: "one\n\n中😀\n", outputComplete: true, outputTruncated: false, outputError: null };
    else if (path === "operate") {
      const ending = body.action === "close" || body.action === "abort";
      snapshot = {
        ...snapshot!,
        generation: snapshot!.generation + (body.action === "restart" ? 1 : 0),
        startState: "succeeded",
        state: ending ? "ended" : "paused",
        executionOutcome: ending ? "cancelled" : "pending",
        executionStopped: ending,
        releaseState: body.action === "close" ? "released" : "open",
        runtimeExited: body.action === "close",
        revision: snapshot!.revision + 1,
        stopRevision: ending ? snapshot!.stopRevision : Number(snapshot!.stopRevision) + 1,
        line: ending ? null : "8",
        exceptionBreakpoint: body.action === "set_exception_breakpoint" && operationState === "succeeded" ? (exceptionStateOverride ?? (body.params as Record<string, unknown>).enabled === true) : snapshot!.exceptionBreakpoint,
      };
      result = {
        serverEpoch: epoch,
        sessionId: snapshot.sessionId,
        operationId: String(body.operationId),
        generation: snapshot.generation,
        revision: snapshot.revision,
        state: operationState,
        dispatched: true,
        result: operationResult ?? snapshot,
        error: operationState === "failed" ? { message: "native assignment refused" } : null,
      } satisfies PlDebugReceipt;
      receipts.set(String(body.operationId), result as PlDebugReceipt);
      if (body.action === "close" && loseClose) throw new TypeError("close response lost");
      if (body.action !== "close" && loseControl) throw new TypeError("control response lost");
    } else throw new Error(`unexpected request ${path}`);
    return new Response(JSON.stringify(result), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  newStore();
});

afterEach(() => {
  disposePinia(pinia);
  vi.unstubAllGlobals();
});

describe("public debugger start and original-identity recovery", () => {
  it.each([
    ["resume", "resume"],
    ["resumeIgnoreBreakpoints", "run_to_end"],
    ["stepIn", "step_in"],
    ["stepOver", "step_over"],
    ["stepOut", "step_out"],
  ] as const)("submits %s once through the public owner-bound operation", async (method, action) => {
    const store = usePlDebugStore();
    await store.start("conn", "APP", request, confirmation);
    store.variables = [{ name: "N", value: "41", state: "value" }];
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, options: RequestInit) => {
      if (url.endsWith("/operate")) expect(store.variables).toEqual([]);
      return original(url, options);
    });
    const stop = store.stopSeq;
    await store[method]();
    const operations = calls.filter((call) => call.path === "operate");
    expect(operations).toHaveLength(1);
    expect(operations[0].body).toMatchObject({ sessionId: "original-session", serverEpoch: "epoch", connectionId: "conn", clientSessionId: store.clientSessionId, action, generation: 1, expectedRevision: 2, productionConfirmed: false, params: { stopRevision: 1 } });
    expect(operations[0].body.operationId).not.toBe(start!.operationId);
    expect(store.currentLine).toBe(8);
    expect(store.stopSeq).toBe(stop + 1);
    expect(store.lastReceipt?.state).toBe("succeeded");
    expect(store.busy).toBe(false);
    expect(store.pendingOperations).toEqual({});
  });

  it("requires confirmation of the original PROD owner before running another step from the DEV tab", async () => {
    const store = usePlDebugStore();
    settings.productionDatabases = ["PROD"];
    await store.start("conn", "DEV", { ...request, schema: "PROD" }, confirmation);
    guard.run.mockClear();
    guard.run.mockResolvedValueOnce(undefined);
    await expect(store.stepOver()).rejects.toThrow("cancelled before dispatch");
    expect(guard.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ database: "PROD", reviewText: "PL/SQL DEBUG step_over (PROD)" }));
    expect(calls.some((call) => call.path === "operate")).toBe(false);
    guard.run.mockImplementationOnce((options: { execute: (approved: boolean) => Promise<unknown> }) => options.execute(true));
    await store.stepOver();
    expect(calls.filter((call) => call.path === "operate")).toMatchObject([{ body: { action: "step_over", productionConfirmed: true } }]);
  });

  it("restores a legacy target owner from the signature before step and restart", async () => {
    settings.productionDatabases = ["PROD"];
    await usePlDebugStore().start("conn", "DEV", { objectType: "PROCEDURE", objectName: "P" }, confirmation);
    snapshot = { ...snapshot!, target: { objectType: "PROCEDURE", objectName: "P", targetSignature: { schema: "PROD" } } };
    const store = newStore();
    await store.recover();
    expect(store.target?.schema).toBe("PROD");
    for (const [method, action] of [
      ["stepOver", "step_over"],
      ["restart", "restart"],
    ] as const) {
      if (action === "restart") await store.close();
      guard.run.mockClear();
      guard.run.mockResolvedValueOnce(undefined);
      await expect(store[method]()).rejects.toThrow("cancelled before dispatch");
      expect(guard.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ database: "PROD", reviewText: "PL/SQL DEBUG " + action + " (PROD)" }));
      expect(calls.some((call) => call.path === "operate" && call.body.action === action)).toBe(false);
      guard.run.mockImplementationOnce((options: { execute: (approved: boolean) => Promise<unknown> }) => options.execute(true));
      await store[method]();
      expect(calls.filter((call) => call.path === "operate" && call.body.action === action)).toMatchObject([{ body: { productionConfirmed: true } }]);
    }
  });

  it("keeps a mismatched recovered owner eligible for safe close only", async () => {
    await usePlDebugStore().start("conn", "DEV", { objectType: "PROCEDURE", objectName: "P" }, confirmation);
    snapshot = { ...snapshot!, target: { schema: "DEV", objectType: "PROCEDURE", objectName: "P", targetSignature: { schema: "PROD" } } };
    const store = newStore();
    await store.recover();
    await expect(store.stepOver()).rejects.toThrow("owner conflicts");
    await store.close();
    expect(calls.filter((call) => call.path === "operate")).toMatchObject([{ body: { action: "close" } }]);
  });
});
