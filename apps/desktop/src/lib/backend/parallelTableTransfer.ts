import type { TransferProgress, TransferRequest } from "./api";
import { isTerminalTransferProgress } from "./transferProgress";

interface Transport {
  start: (request: TransferRequest, progress: (value: TransferProgress) => void, started: () => void) => Promise<void>;
  cancel: (id: string) => Promise<void>;
  keys: (id: string, database: string, schema: string, catalog?: string) => Promise<Record<string, unknown[]>>;
  id: () => string;
}

export type GroupProgress = TransferProgress & { completedUnits?: number; firstTableEvent?: boolean };

export function transferConcurrency(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 4 ? value : 1;
}

export function canSplitAppend(request: TransferRequest) {
  return (
    request.mode === "append" &&
    request.content === "dataOnly" &&
    !request.createTable &&
    !request.dropTargetBeforeCreate &&
    !request.transactionPerTable &&
    !request.skipTargetForeignKeyChecks &&
    !request.oraclePackages &&
    !request.objects?.some((item) => item.names.length) &&
    request.tables.length > 1 &&
    request.targetTableNameCase === "preserve" &&
    !Object.keys(request.tableFilters ?? {}).length &&
    !Object.keys(request.targetTableNames ?? {}).length &&
    new Set(request.tables.map((table) => table.toLowerCase())).size === request.tables.length
  );
}

// Only the MySQL append form opts in. Keep the original server-side transfer
// whenever independence cannot be established for both ends.
export async function runTableTransfer(request: TransferRequest, limit: number, api: Transport, register: (cancel: () => Promise<void>) => void, emit: (value: GroupProgress) => void, started: () => void) {
  if (!Number.isInteger(limit) || limit < 2 || !canSplitAppend(request)) return api.start(request, emit, started);
  let stopped = false;
  let failed = false;
  const active = new Set<string>();
  register(async () => {
    stopped = true;
    const outcomes = await Promise.allSettled([...active].map(async (id) => api.cancel(id)));
    const rejected = outcomes.find((outcome) => outcome.status === "rejected");
    if (rejected?.status === "rejected") throw rejected.reason;
  });
  const onStart = (id: string) => {
    started();
    // Cancellation can arrive before the server has accepted a given request.
    if (stopped && active.has(id)) void api.cancel(id).catch(() => {});
  };
  const base = { transferId: request.transferId, table: "", tableIndex: 0, totalTables: request.tables.length, rowsTransferred: 0, totalRows: null, error: null, terminal: false };
  let serial = false;
  try {
    const [source, target] = await Promise.all([api.keys(request.sourceConnectionId, request.sourceDatabase, request.sourceSchema, request.sourceCatalog), api.keys(request.targetConnectionId, request.targetDatabase, request.targetSchema, request.targetCatalog)]);
    const selected = new Set(request.tables.map((name) => name.toLowerCase()));
    serial = [source, target].some((catalog) => !catalog || typeof catalog !== "object" || Array.isArray(catalog) || Object.entries(catalog).some(([name, keys]) => selected.has(name.toLowerCase()) && (!Array.isArray(keys) || keys.length > 0)));
  } catch {
    serial = true;
  }
  if (serial && !stopped) {
    active.add(request.transferId);
    return api.start(request, emit, () => onStart(request.transferId));
  }
  let next = 0;
  let completed = 0;
  let total = 0;
  let firstError: string | null = null;
  const inFlight = new Map<string, { count: number; fraction: number }>();
  function progressTotals() {
    let rowsTransferred = total;
    let completedUnits = completed;
    for (const item of inFlight.values()) {
      rowsTransferred += item.count;
      completedUnits += item.fraction;
    }
    return { rowsTransferred, completedUnits };
  }
  async function work() {
    while (!stopped && !failed && next < request.tables.length) {
      const tableIndex = next++;
      const table = request.tables[tableIndex]!;
      // Workers interleave, so the previous global table is not a start marker.
      let firstTableEvent = true;
      function report(progress: GroupProgress) {
        emit({ ...progress, table, tableIndex, firstTableEvent });
        firstTableEvent = false;
      }
      const id = api.id();
      active.add(id);
      let done = false;
      const state = { count: 0, fraction: 0 };
      inFlight.set(id, state);
      let problem: string | null = null;
      try {
        await api.start(
          { ...request, transferId: id, tables: [table] },
          (progress) => {
            if (progress.transferId !== id || !active.has(id)) return;
            if (progress.status === "tableDone" || progress.status === "running") {
              state.count = Math.max(state.count, progress.rowsTransferred);
              if (progress.totalRows) state.fraction = Math.max(state.fraction, Math.min(1, state.count / progress.totalRows));
              report({ ...base, ...progressTotals(), status: "running" });
            }
            if (progress.status === "error") problem = progress.error || "Transfer failed";
            if (isTerminalTransferProgress(progress)) {
              done = progress.status === "done";
              if (Number.isFinite(progress.rowsTransferred)) state.count = Math.max(state.count, progress.rowsTransferred);
              if (progress.status === "cancelled") stopped = true;
            }
          },
          () => onStart(id),
        );
      } catch (error) {
        problem = error instanceof Error ? error.message : String(error);
      } finally {
        active.delete(id);
        inFlight.delete(id);
        total += state.count;
      }
      if (problem || (!done && !stopped)) {
        failed = true;
        firstError ??= problem || "Transfer ended without a result";
        report({ ...base, ...progressTotals(), status: "error", error: problem || firstError });
      } else if (done) {
        const totals = progressTotals();
        report({ ...base, ...totals, completedUnits: totals.completedUnits + 1, status: "tableDone" });
      }
      completed++;
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, 4, request.tables.length) }, () => work()));
  emit({ ...base, tableIndex: Math.max(0, completed - 1), status: failed ? "error" : stopped ? "cancelled" : "done", rowsTransferred: total, terminal: true, error: firstError });
}
