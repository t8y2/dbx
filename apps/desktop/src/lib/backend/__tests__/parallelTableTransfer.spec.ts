import { it, expect, vi } from "vitest";
import type { TransferRequest, TransferProgress } from "../api";
import { runTableTransfer, transferConcurrency } from "../parallelTableTransfer";
const request = {
  sourceConnectionId: "from",
  targetConnectionId: "to",
  sourceDatabase: "source",
  targetDatabase: "target",
  sourceSchema: "src",
  targetSchema: "dst",
  transferId: "group",
  mode: "append",
  content: "dataOnly",
  targetTableNameCase: "preserve",
  tables: ["a", "b", "c"],
} as TransferRequest;
function harness() {
  const emit = vi.fn(),
    started = vi.fn(),
    register = vi.fn();
  let maximum = 0,
    active = 0,
    id = 0;
  const api = {
    id: () => String(++id),
    cancel: vi.fn(async (_id: string) => {}),
    keys: vi.fn(async (): Promise<Record<string, unknown[]>> => ({})),
    start: vi.fn(async (req: TransferRequest, progress: (event: TransferProgress) => void, onStart: () => void) => {
      onStart();
      maximum = Math.max(maximum, ++active);
      await Promise.resolve();
      active--;
      progress({ transferId: req.transferId, table: req.tables[0], status: "tableDone", rowsTransferred: 3 } as TransferProgress);
      progress({ transferId: req.transferId, status: "done", terminal: true } as TransferProgress);
    }),
  };
  return { api, emit, register, peak: () => maximum, run: (r = request) => runTableTransfer(r, 2, api, register, emit, started) };
}
it("caps concurrency and sends a single aggregate terminal event", async () => {
  const h = harness();
  await h.run();
  expect(h.api.keys).toHaveBeenCalledWith("from", "source", "src", undefined);
  expect(h.api.keys).toHaveBeenCalledWith("to", "target", "dst", undefined);
  expect(h.api.keys).toHaveBeenCalledTimes(2);
  expect(h.peak()).toBe(2);
  expect(h.api.start).toHaveBeenCalledTimes(3);
  expect(h.emit.mock.calls.filter(([p]) => p.terminal)).toEqual([[expect.objectContaining({ transferId: "group", status: "done", rowsTransferred: 9 })]]);
});
it("falls back to the exact original request for dependencies or uncertain metadata", async () => {
  for (const kind of ["dependent", "unknown", "transaction"]) {
    const h = harness();
    if (kind === "dependent") h.api.keys.mockResolvedValueOnce({ A: [{}] });
    else if (kind === "unknown") h.api.keys.mockRejectedValueOnce(new Error("unknown"));
    const req = { ...request, transactionPerTable: kind === "transaction" };
    await h.run(req);
    expect(h.api.start).toHaveBeenCalledOnce();
    expect(h.api.start.mock.calls[0]![0]).toBe(req);
  }
});
it("does not start remaining work after failure or cancellation", async () => {
  const h = harness();
  h.api.start.mockRejectedValueOnce(new Error("broken"));
  await h.run();
  expect(h.api.start).toHaveBeenCalledTimes(2);
  expect(h.emit).toHaveBeenLastCalledWith(expect.objectContaining({ status: "error", terminal: true }));
  const c = harness();
  const run = c.run();
  await c.register.mock.calls[0]![0]();
  await run;
  expect(c.api.start).not.toHaveBeenCalled();
  expect(c.emit).toHaveBeenLastCalledWith(expect.objectContaining({ status: "cancelled", terminal: true }));
});

it("streams cumulative row counts and bounded work units across overlapping tables", async () => {
  const h = harness();
  h.api.start.mockImplementation(async (req, emit, start) => {
    start();
    for (const rowsTransferred of [1, 3]) {
      emit({ transferId: req.transferId, status: "running", rowsTransferred, totalRows: 3 } as TransferProgress);
      await Promise.resolve();
    }
    emit({ transferId: req.transferId, status: "done", terminal: true, rowsTransferred: 3 } as TransferProgress);
  });
  await h.run();
  const events = h.emit.mock.calls.map(([p]) => p);
  expect(events[0]).toMatchObject({ status: "running", rowsTransferred: 1, completedUnits: 1 / 3 });
  expect(events.map((p) => p.rowsTransferred)).toEqual(events.map((p) => p.rowsTransferred).sort((a, b) => a - b));
  expect(events.at(-1)).toMatchObject({ status: "done", rowsTransferred: 9 });
});
it("reports a failed cancel after trying all active workers and stops new work", async () => {
  const h = harness();
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  h.api.start.mockImplementation(async (req, emit, start) => {
    start();
    await waiting;
    emit({ transferId: req.transferId, status: "done", terminal: true, rowsTransferred: 1 } as TransferProgress);
  });
  h.api.cancel.mockRejectedValueOnce(new Error("cancel failed"));
  const run = h.run();
  await vi.waitFor(() => expect(h.api.start).toHaveBeenCalledTimes(2));
  await expect(h.register.mock.calls[0]![0]()).rejects.toThrow("cancel failed");
  expect(h.api.cancel).toHaveBeenCalledTimes(2);
  release();
  await run;
  expect(h.api.start).toHaveBeenCalledTimes(2);
  expect(h.emit).toHaveBeenLastCalledWith(expect.objectContaining({ status: "cancelled", rowsTransferred: 2 }));
});
it("restores only valid saved concurrency values", () => {
  for (const value of [undefined, null, "3", 0, 5, 1.5, Number.NaN]) expect(transferConcurrency(value)).toBe(1);
  for (const value of [1, 2, 3, 4]) expect(transferConcurrency(value)).toBe(value);
});

it("logs each worker once with its original table position despite interleaving and reverse completion", async () => {
  const h = harness();
  h.api.start.mockImplementation(async (req, emit, start) => {
    start();
    const name = req.tables[0]!;
    for (let row = 1; row <= (name === "a" ? 4 : 2); row++) {
      emit({ transferId: req.transferId, status: "running", rowsTransferred: row, totalRows: 4 } as TransferProgress);
      await Promise.resolve();
    }
    emit({ transferId: req.transferId, status: "done", terminal: true } as TransferProgress);
  });
  await h.run();
  const events = h.emit.mock.calls.map(([p]) => p).filter((p) => p.table);
  expect(events.slice(0, 4).map((p) => p.table)).toEqual(["a", "b", "a", "b"]);
  expect(events.filter((p) => p.firstTableEvent).map((p) => p.table)).toEqual(["a", "b", "c"]);
  for (const event of events) expect(event.tableIndex).toBe(request.tables.indexOf(event.table));
  expect(events.find((p) => p.status === "tableDone")).toMatchObject({ table: "b", tableIndex: 1, firstTableEvent: false });
});
