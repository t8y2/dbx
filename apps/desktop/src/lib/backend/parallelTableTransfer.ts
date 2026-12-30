import type { TransferProgress, TransferRequest } from "./api";
import { isTerminalTransferProgress } from "./transferProgress";

interface Transport {
  start: (request: TransferRequest, progress: (value: TransferProgress) => void, started: () => void) => Promise<void>;
  cancel: (id: string) => Promise<void>;
  keys: (id: string, database: string, schema: string, table: string, catalog?: string, exact?: boolean) => Promise<unknown[]>;
  id: () => string;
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
export async function runTableTransfer(request: TransferRequest, limit: number, api: Transport, register: (cancel: () => Promise<void>) => void, emit: (value: TransferProgress) => void, started: () => void) {
  if (!Number.isInteger(limit) || limit < 2 || !canSplitAppend(request)) return api.start(request, emit, started);
  let stopped = false;
  let failed = false;
  const active = new Set<string>();
  register(async () => {
    stopped = true;
    await Promise.allSettled([...active].map((id) => api.cancel(id)));
  });
  const onStart = (id: string) => {
    started();
    // Cancellation can arrive before the server has accepted a given request.
    if (stopped && active.has(id)) void api.cancel(id).catch(() => {});
  };
  const base = { transferId: request.transferId, table: "", tableIndex: 0, totalTables: request.tables.length, rowsTransferred: 0, totalRows: null, error: null, terminal: false };
  let serial = false;
  try {
    for (const table of request.tables) {
      if (stopped) break;
      const source = await api.keys(request.sourceConnectionId, request.sourceDatabase, request.sourceSchema, table, request.sourceCatalog, true);
      if (stopped) break;
      const target = await api.keys(request.targetConnectionId, request.targetDatabase, request.targetSchema, table, request.targetCatalog, true);
      if (source.length || target.length) {
        serial = true;
        break;
      }
    }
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
  async function work() {
    while (!stopped && !failed && next < request.tables.length) {
      const table = request.tables[next++]!;
      const id = api.id();
      active.add(id);
      let done = false;
      let count = 0;
      let problem: string | null = null;
      try {
        await api.start(
          { ...request, transferId: id, tables: [table] },
          (progress) => {
            if (progress.transferId !== id) return;
            if (progress.status === "tableDone" || progress.status === "running") count = progress.rowsTransferred;
            if (progress.status === "error") problem = progress.error || "Transfer failed";
            if (isTerminalTransferProgress(progress)) {
              done = progress.status === "done";
              if (progress.status === "cancelled") stopped = true;
            }
          },
          () => onStart(id),
        );
      } catch (error) {
        problem = error instanceof Error ? error.message : String(error);
      } finally {
        active.delete(id);
      }
      if (problem || (!done && !stopped)) {
        failed = true;
        firstError ??= problem || "Transfer ended without a result";
        emit({ ...base, table, tableIndex: completed, status: "error", error: problem || firstError });
      } else if (done) {
        total += count;
        emit({ ...base, table, tableIndex: completed, status: "tableDone", rowsTransferred: count, totalRows: count });
      }
      completed++;
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, 4, request.tables.length) }, () => work()));
  emit({ ...base, tableIndex: Math.max(0, completed - 1), status: failed ? "error" : stopped ? "cancelled" : "done", rowsTransferred: total, terminal: true, error: firstError });
}
