import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlRoutineExecuteRequest } from "../pl-routine";
import { normalizeBackendError } from "../errorUtils";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

describe.each(["http", "tauri"] as const)("ordinary routine %s transport", (transport) => {
  let backend: typeof import("../http");
  const fetchMock = vi.fn();
  const response = { executionId: "one", state: "ended", executionOutcome: "succeeded", outParamsState: "partial", resultError: "One field could not be read" };
  const request: PlRoutineExecuteRequest = {
    connectionId: "conn",
    database: "APP",
    clientSessionId: "tab",
    executionId: "one",
    ...(transport === "tauri" ? { txnSessionId: "original-tx" } : {}),
    target: { schema: "Mixed.Owner", objectType: "FUNCTION", packageName: 'Pkg."', objectName: "Run", params: [{ name: "N", mode: "IN", type: "NUMBER", typedValue: { kind: "number", value: "900719925474099312345678901234567890" } }] },
  };
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.invoke.mockReset();
    fetchMock.mockReset();
    mocks.invoke.mockResolvedValue(response);
    fetchMock.mockImplementation(async () => ({ ok: true, status: 200, json: async () => response }));
    vi.stubGlobal("fetch", fetchMock);
    backend = await import(transport === "http" ? "../http" : "../tauri");
  });
  afterEach(() => vi.unstubAllGlobals());
  function sent() {
    return transport === "tauri" ? mocks.invoke.mock.calls.at(-1)![1] : JSON.parse(String((fetchMock.mock.calls.at(-1)![1] as RequestInit).body));
  }
  it("keeps an unsupported Agent result available for routing to the existing SQL dialog", async () => {
    if (transport === "http") {
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) });
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => false });
    } else {
      mocks.invoke.mockResolvedValueOnce(false);
    }
    await expect(backend.plRoutineSupports("conn", "APP")).resolves.toBe(false);
    expect(sent()).toEqual({ connectionId: "conn", database: "APP" });
  });

  it("cancels a routine through its captured connection and execution identity", async () => {
    await backend.plRoutineCancel("conn", "one", { database: "APP", clientSessionId: "tab" });
    if (transport === "http") expect(fetchMock.mock.calls[0]?.[0]).toContain("/pl-routine/cancel");
    else expect(mocks.invoke.mock.calls[0]?.[0]).toBe("pl_routine_cancel");
    expect(sent()).toEqual({ connectionId: "conn", executionId: "one", scope: { database: "APP", clientSessionId: "tab" } });
  });
  it("preserves ordinary transaction identity, bindings and partial business success", async () => {
    await expect(backend.plRoutineExecute(request)).resolves.toEqual(response);
    expect(sent()).toEqual(transport === "tauri" ? { request } : request);
    expect((transport === "tauri" ? mocks.invoke : fetchMock).mock.calls).toHaveLength(1);
  });
  it("begins a desktop transaction with its workspace identity and retains Web's existing restriction", async () => {
    const begin = backend.beginManualTransaction("conn", "APP", "OWNER", undefined, "tab");
    if (transport === "tauri") {
      await begin;
      expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("begin_manual_transaction", {
        connectionId: "conn",
        database: "APP",
        schema: "OWNER",
        catalog: undefined,
        workspaceClientSessionId: "tab",
      });
    } else {
      await expect(begin).rejects.toThrow();
      expect(fetchMock).not.toHaveBeenCalled();
    }
  });
  it("reads a captured result identity without resending the target", async () => {
    await backend.plRoutineGetResultPage("conn", "one", "generation", "result", 25, 25);
    expect(sent()).toEqual({ connectionId: "conn", executionId: "one", generation: "generation", resultId: "result", offset: 25, limit: 25 });
    await backend.plRoutineReleaseResults("conn", "one");
    expect(sent()).toEqual({ connectionId: "conn", executionId: "one" });
  });
  it("preserves the backend's proof that admission did not dispatch the target", async () => {
    const envelope = { version: 1, code: "DBX-LEGACY-0001", messageKey: "backendErrors.legacyBackend", messageParams: {}, source: "legacy_backend", operationOutcome: "not_started", detail: "Transaction session is expired or busy" };
    mocks.invoke.mockRejectedValueOnce(envelope);
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, text: async () => JSON.stringify(envelope) });
    const error = await backend.plRoutineExecute(request).catch((error: unknown) => error);
    expect(normalizeBackendError(error)?.operationOutcome).toBe("not_started");
    expect((transport === "tauri" ? mocks.invoke : fetchMock).mock.calls).toHaveLength(1);
  });
  it("does not turn a lost transport response into proof of no dispatch", async () => {
    const failure = new TypeError("Connection interrupted");
    mocks.invoke.mockRejectedValueOnce(failure);
    fetchMock.mockRejectedValueOnce(failure);
    const error = await backend.plRoutineExecute(request).catch((error: unknown) => error);
    expect(normalizeBackendError(error)?.operationOutcome).not.toBe("not_started");
  });
});
