import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import type { PlRoutineSnapshot } from "@/lib/backend/pl-routine";
import { useProductionSafetyStore } from "@/stores/productionSafetyStore";
import { target, inspection, ended, deferred } from "./routineExecutionFixtures";

const api = vi.hoisted(() => ({ plRoutineInspect: vi.fn(), plRoutineExecute: vi.fn(), plRoutineStatus: vi.fn(), plRoutineReleaseResults: vi.fn(), plRoutineGetResultPage: vi.fn(), plRoutineCancel: vi.fn() }));
const query = vi.hoisted(() => ({ tabs: [] as Array<{ id: string; autoCommit?: boolean }>, ensureManualTransactionSession: vi.fn(), markManualTransactionDirty: vi.fn() }));
const getConfig = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backend/api", () => api);
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => query }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ getConfig }) }));
import { useRoutineExecutionStore } from "../routineExecutionStore";

let pinia: ReturnType<typeof createPinia>;
async function prepared(id = "tab") {
  const store = useRoutineExecutionStore();
  store.open(id, target);
  await store.inspect(id);
  return store;
}
beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
  vi.resetAllMocks();
  query.tabs = [];
  getConfig.mockReturnValue({ id: "c", name: "Local" });
  api.plRoutineInspect.mockResolvedValue(inspection());
  api.plRoutineExecute.mockImplementation(async (request) => ended(request.executionId));
  api.plRoutineReleaseResults.mockResolvedValue(undefined);
  api.plRoutineCancel.mockResolvedValue(true);
});
afterEach(() => {
  disposePinia(pinia);
  vi.useRealTimers();
});

describe("ordinary routine execution", () => {
  it.each([
    ["explicit owner", "Prod", "Local", "Local", "Prod"],
    ["signature owner", "Local", "Local", "Local", "App"],
    ["default owner", "", "Prod", "Local", "Prod"],
    ["login owner", "", "Local", "Prod", "Prod"],
  ])("guards a marked %s without changing the execution database", async (_, schema, defaultSchema, username, marker) => {
    getConfig.mockReturnValue({ id: "c", name: "Local", default_schema: defaultSchema, username, production_databases: [marker] });
    const store = useRoutineExecutionStore();
    store.open("tab", { ...target, schema });
    await store.inspect("tab");
    const safety = useProductionSafetyStore();
    const start = store.start("tab");
    await vi.waitFor(() => expect(safety.pending?.database).toBe(marker));
    expect(api.plRoutineExecute).not.toHaveBeenCalled();
    safety.confirm();
    await start;
    expect(api.plRoutineExecute).toHaveBeenCalledWith(expect.objectContaining({ database: "DB", productionConfirmed: true }));
  });

  it("invalidates approval when the production marker changes during review", async () => {
    getConfig.mockReturnValue({ id: "c", name: "Local", production_databases: ["App"] });
    const store = await prepared();
    const safety = useProductionSafetyStore();
    const start = store.start("tab");
    await vi.waitFor(() => expect(safety.pending?.database).toBe("App"));
    getConfig.mockReturnValue({ id: "c", name: "Local", production_databases: ["DB"] });
    safety.confirm();
    await start;
    expect(api.plRoutineExecute).not.toHaveBeenCalled();
    expect(store.workspaces.tab?.phase).toBe("ready");
  });

  it("does not vouch for production until the user confirms the original call", async () => {
    const store = await prepared();
    const safety = useProductionSafetyStore();
    // The backend has a fresh production marker while the workspace still has
    // its previously loaded non-production configuration.
    api.plRoutineExecute.mockImplementation(async (request) => (request.productionConfirmed ? ended(request.executionId) : ended(request.executionId, { executionOutcome: "not_started", executionError: "Production execution requires confirmation" })));
    await store.start("tab");
    expect(safety.pending).toBeUndefined();
    expect(api.plRoutineExecute.mock.calls[0]![0].productionConfirmed).toBe(false);
    expect(store.workspaces.tab?.snapshot?.executionOutcome).toBe("not_started");

    getConfig.mockReturnValue({ id: "c", name: "Local", is_production: true });
    const confirmed = store.start("tab");
    await vi.waitFor(() => expect(safety.pending?.sql).toBe("App.Pkg.Call"));
    expect(api.plRoutineExecute).toHaveBeenCalledOnce();
    safety.confirm();
    await confirmed;
    expect(api.plRoutineExecute.mock.calls[1]![0].productionConfirmed).toBe(true);
    expect(store.workspaces.tab?.snapshot?.executionOutcome).toBe("succeeded");
  });

  it("stops polling after a failed auto-commit lookup and waits for an explicit new execution", async () => {
    vi.useFakeTimers();
    const store = await prepared();
    api.plRoutineExecute.mockImplementationOnce(async ({ executionId }) => ended(executionId, { executionOutcome: "not_started", connectionSafety: "unverified", executionError: "Lost connection during lookup" }));
    await store.start("tab");
    const workspace = store.workspaces.tab!;
    const original = workspace.executionId;
    expect(workspace.phase).toBe("ready");
    expect(workspace.snapshot?.connectionSafety).toBe("unverified");
    await vi.advanceTimersByTimeAsync(65_000);
    expect(api.plRoutineStatus).not.toHaveBeenCalled();
    expect(api.plRoutineExecute).toHaveBeenCalledOnce();
    await store.start("tab");
    expect(api.plRoutineReleaseResults).toHaveBeenCalledWith("c", original);
    expect(workspace.executionId).not.toBe(original);
    expect(workspace.snapshot?.executionOutcome).toBe("succeeded");
  });

  it("sends no call when production confirmation is dismissed", async () => {
    getConfig.mockReturnValue({ id: "c", name: "Production", is_production: true });
    const store = await prepared();
    const safety = useProductionSafetyStore();
    const start = store.start("tab");
    await vi.waitFor(() => expect(safety.pending).toBeDefined());
    safety.cancel();
    await start;
    expect(api.plRoutineExecute).not.toHaveBeenCalled();
  });

  it("keeps an expired write wait on its original workspace and accepts the late receipt once", async () => {
    vi.useFakeTimers();
    const store = await prepared("original");
    await prepared("other");
    api.plRoutineExecute.mockImplementationOnce(async (request) => ({ executionId: request.executionId, state: "running", executionOutcome: "unknown", waitExpired: true }));
    await store.start("original");
    const first = store.workspaces.original!;
    const executionId = first.executionId!;
    expect(first.phase).toBe("running");
    expect(first.snapshot?.waitExpired).toBe(true);
    await store.start("original");
    expect(api.plRoutineExecute).toHaveBeenCalledTimes(1);
    expect(api.plRoutineCancel).not.toHaveBeenCalled();
    api.plRoutineStatus.mockResolvedValue(ended(executionId));
    await vi.advanceTimersByTimeAsync(1000);
    expect(api.plRoutineStatus).toHaveBeenCalledExactlyOnceWith("c", executionId);
    expect(first.phase).toBe("ready");
    expect(first.snapshot?.executionOutcome).toBe("succeeded");
    expect(store.workspaces.other!.snapshot).toBeNull();
  });

  it("cancels with the original workspace scope even while the execute request is still pending", async () => {
    const store = await prepared();
    const pending = deferred<PlRoutineSnapshot>();
    api.plRoutineExecute.mockReturnValueOnce(pending.promise);
    api.plRoutineStatus.mockRejectedValueOnce(new Error("The original ordinary execution is not available"));
    const started = store.start("tab");
    await vi.waitFor(() => expect(api.plRoutineExecute).toHaveBeenCalledOnce());
    const workspace = store.workspaces.tab!;
    expect(workspace.snapshot).toBeNull();
    const executionId = workspace.executionId!;
    await store.stop("tab");
    expect(api.plRoutineCancel).toHaveBeenCalledExactlyOnceWith("c", executionId, { database: "DB", clientSessionId: "tab", txnSessionId: undefined });
    expect(workspace.phase).toBe("stopping");
    pending.resolve(ended(executionId, { executionOutcome: "not_started" }));
    await started;
    expect(workspace.phase).toBe("ready");
    expect(workspace.error).toBeNull();
    expect(workspace.snapshot?.executionOutcome).toBe("not_started");
    expect(api.plRoutineExecute).toHaveBeenCalledOnce();
  });

  it("keeps a cancelled routine workspace busy until the original terminal receipt", async () => {
    vi.useFakeTimers();
    const store = await prepared();
    api.plRoutineExecute.mockImplementationOnce(async (request) => ({ executionId: request.executionId, state: "running", executionOutcome: "unknown" }));
    await store.start("tab");
    const workspace = store.workspaces.tab!;
    const executionId = workspace.executionId!;
    const running: PlRoutineSnapshot = { ...workspace.snapshot!, state: "running" };
    api.plRoutineStatus.mockResolvedValue(running);
    await store.stop("tab");
    expect(api.plRoutineCancel).toHaveBeenCalledExactlyOnceWith("c", executionId, { database: "DB", clientSessionId: "tab", txnSessionId: undefined });
    expect(workspace.phase).toBe("stopping");
    await store.start("tab");
    expect(api.plRoutineExecute).toHaveBeenCalledTimes(1);
    api.plRoutineStatus.mockResolvedValue({ ...ended(executionId), executionOutcome: "cancelled" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(workspace.phase).toBe("ready");
    expect(workspace.snapshot?.executionOutcome).toBe("cancelled");
  });
});
