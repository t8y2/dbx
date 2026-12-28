import { strict as assert } from "node:assert";
import { test, vi } from "vitest";

const apiMock = vi.hoisted(() => ({
  databaseBackupCommand: vi.fn(),
  cancelDatabaseExport: vi.fn(),
  cancelSqlFileExecution: vi.fn(),
  cancelTableExport: vi.fn(),
  cancelTransfer: vi.fn(),
  startTransfer: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => apiMock);
vi.mock("vue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue")>()),
  onMounted: vi.fn(),
  onUnmounted: vi.fn(),
}));

const { useExportTracker } = await import("../../apps/desktop/src/composables/useExportTracker.ts");

test("tracks database export progress and cancels through database export API", async () => {
  const tracker = useExportTracker();
  const task = tracker.addDatabaseExportTask("db-export-1", "app", "/tmp/app.sql");

  tracker.updateDatabaseExportTask("db-export-1", {
    exportId: "db-export-1",
    currentObject: "users",
    objectIndex: 2,
    totalObjects: 5,
    rowsExported: 120,
    totalRows: null,
    status: "Running",
    error: null,
  });

  assert.equal(task.kind, "database-export");
  assert.equal(task.tableName, "app");
  assert.equal(task.currentObject, "users");
  assert.equal(task.objectIndex, 2);
  assert.equal(task.totalObjects, 5);
  assert.equal(tracker.activeCount.value, 1);

  await tracker.cancelTask("db-export-1");
  assert.equal(apiMock.cancelDatabaseExport.mock.calls[0][0], "db-export-1");

  tracker.clearFinished();
  assert.equal(
    tracker.tasks.value.some((item) => item.exportId === "db-export-1"),
    true,
  );
});

test("queued backups start timing only when claimed and stay cancelling across late polls", () => {
  const tracker = useExportTracker();
  const task = tracker.addDatabaseExportTask("queued-backup", "DB", "/tmp/backup.sql");
  const pending = { exportId: task.exportId, currentObject: "DB", objectIndex: 0, totalObjects: 0, rowsExported: 0, totalRows: null, status: "Queued", error: null } as const;
  tracker.updateDatabaseExportTask(task.exportId, pending);
  assert.equal(task.status, "Queued");
  assert.equal(task.startedAt, undefined);
  tracker.markDatabaseExportTaskCancelling(task.exportId);
  tracker.updateDatabaseExportTask(task.exportId, pending);
  assert.equal(task.status, "Cancelling");
  tracker.updateDatabaseExportTask(task.exportId, { ...pending, status: "Cancelled" });
  assert.equal(task.status, "Cancelled");
  assert.equal(task.startedAt, undefined);

  const claimed = tracker.addDatabaseExportTask("claimed-backup", "DB", "/tmp/next.sql");
  const progress = { ...pending, exportId: claimed.exportId };
  tracker.updateDatabaseExportTask(claimed.exportId, progress);
  const clock = vi.spyOn(Date, "now").mockReturnValue(12345);
  try {
    tracker.updateDatabaseExportTask(claimed.exportId, { ...progress, status: "Running" });
    clock.mockReturnValue(23456);
    tracker.updateDatabaseExportTask(claimed.exportId, { ...progress, status: "Running" });
    assert.equal(claimed.startedAt, 12345);
  } finally {
    clock.mockRestore();
    tracker.updateDatabaseExportTask(claimed.exportId, { ...progress, status: "Cancelled" });
  }
});

test("confirmed quit waits for queued backup cancellation and reports failures", async () => {
  const { useScheduledDatabaseBackups } = await import("../../apps/desktop/src/composables/useScheduledDatabaseBackups.ts");
  const backups = useScheduledDatabaseBackups();
  const tracker = useExportTracker();
  const run = { id: "waiting", scheduleId: "daily", scheduleName: "Daily", connectionId: "pg", connectionName: "PG", trigger: "manual", status: "running", startedAt: "2026-08-18T00:00:00Z", files: [], progressPercent: 0 } as const;
  const snapshot = { schedules: [], runs: [run, { ...run, id: "claimed", scheduleId: "weekly" }], queuedRunIds: [run.id], migrated: true };
  apiMock.databaseBackupCommand.mockResolvedValueOnce(snapshot);
  await backups.processDueSchedules();
  const task = tracker.tasks.value.find((item) => item.exportId === run.id)!;
  assert.equal(task.status, "Queued");
  assert.equal(backups.runStatus(backups.runs.value[0]), "queued");
  assert.equal(backups.runStatus(backups.runs.value[1]), "running");
  assert.equal(backups.activeRunIds.has(run.id), true);
  assert.equal(backups.activeScheduleIds.has("daily"), true);

  apiMock.databaseBackupCommand.mockRejectedValueOnce(new Error("offline"));
  await assert.rejects(backups.cancelQueuedBackups(), /offline/);
  assert.equal(task.status, "Queued");
  const accepted = Promise.withResolvers<boolean>();
  apiMock.databaseBackupCommand.mockReturnValueOnce(accepted.promise);
  const quit = backups.cancelQueuedBackups();
  assert.deepEqual(apiMock.databaseBackupCommand.mock.calls.slice(1), [[{ action: "cancel", id: run.id }], [{ action: "cancel", id: run.id }]]);
  assert.equal(task.status, "Queued");
  accepted.resolve(true);
  await quit;
  assert.equal(task.status, "Cancelling");

  apiMock.databaseBackupCommand.mockResolvedValueOnce({ ...snapshot, queuedRunIds: [], runs: snapshot.runs.map((item) => ({ ...item, status: "cancelled" })) });
  await backups.processDueSchedules();
  assert.equal(task.status, "Cancelled");
});

test("reuses the tracked task when a queued one-shot backup starts and forwards cancellation", async () => {
  const { useScheduledDatabaseBackups } = await import("../../apps/desktop/src/composables/useScheduledDatabaseBackups.ts");
  const backups = useScheduledDatabaseBackups();
  const tracker = useExportTracker();
  const run = { id: "one-shot", scheduleName: "Backup", source: "one-shot", status: "running", files: [] };
  const snapshot = { schedules: [], runs: [run], migrated: true };
  apiMock.databaseBackupCommand.mockResolvedValueOnce({ ...snapshot, queuedRunIds: [run.id] });
  await backups.processDueSchedules();
  const task = tracker.tasks.value.find((item) => item.exportId === run.id)!;
  assert.equal(task.status, "Queued");
  assert.equal(task.startedAt, undefined);
  apiMock.databaseBackupCommand.mockResolvedValueOnce(snapshot);
  await backups.processDueSchedules();
  assert.equal(task.status, "Running");
  assert.ok(task.startedAt);
  apiMock.databaseBackupCommand.mockResolvedValueOnce(true);
  await tracker.cancelTask(task.exportId);
  assert.deepEqual(apiMock.databaseBackupCommand.mock.calls.at(-1), [{ action: "cancel", id: run.id }]);
  assert.equal(task.status, "Cancelling");
  apiMock.databaseBackupCommand.mockResolvedValueOnce({ ...snapshot, runs: [{ ...run, status: "cancelled" }] });
  await backups.processDueSchedules();
});

test("tracks byte-based SQL file progress and clears terminal tasks", () => {
  const tracker = useExportTracker();
  const task = tracker.addSqlFileTask("sql-1", "init.sql", "/tmp/init.sql");

  tracker.updateSqlFileTask("sql-1", {
    executionId: "sql-1",
    status: "statementDone",
    statementIndex: 3,
    successCount: 2,
    failureCount: 1,
    affectedRows: 12,
    elapsedMs: 1500,
    bytesRead: 128,
    totalBytes: 512,
    statementSummary: "insert into users...",
    error: null,
  });

  assert.equal(task.kind, "sql-file");
  assert.equal(task.status, "Running");
  assert.equal(task.rowsExported, 3);
  assert.equal(task.totalRows, null);
  assert.equal(task.bytesRead, 128);
  assert.equal(task.totalBytes, 512);
  assert.equal(task.affectedRows, 12);

  tracker.updateSqlFileTask("sql-1", {
    executionId: "sql-1",
    status: "done",
    statementIndex: 3,
    successCount: 3,
    failureCount: 0,
    affectedRows: 16,
    elapsedMs: 2000,
    bytesRead: 512,
    totalBytes: 512,
    statementSummary: "",
    error: null,
  });

  assert.equal(task.status, "Done");
  assert.equal(task.rowsExported, 3);
  assert.equal(task.totalRows, null);
  assert.equal(task.bytesRead, 512);
  assert.equal(task.totalBytes, 512);
  tracker.clearFinished();
  assert.equal(
    tracker.tasks.value.some((item) => item.exportId === "sql-1"),
    false,
  );
});

test("keeps the legacy table export task API and routes cancel to table export API", async () => {
  const tracker = useExportTracker();
  const task = tracker.addTask("orders", "csv", "/tmp/orders.csv");

  tracker.updateTableExportTask(task.exportId, {
    exportId: task.exportId,
    tableName: "orders",
    rowsExported: 10,
    totalRows: 20,
    status: "Writing",
    errorMessage: null,
  });

  assert.equal(task.kind, "table-export");
  assert.equal(task.status, "Writing");
  assert.equal(task.rowsExported, 10);

  await tracker.cancelTask(task.exportId);
  assert.equal(apiMock.cancelTableExport.mock.calls[0][0], task.exportId);
});

test("tracks data transfer progress and routes cancel to transfer API", async () => {
  const tracker = useExportTracker();
  const task = tracker.addDataTransferTask("transfer-1", "source → target", 4);

  tracker.updateDataTransferTask("transfer-1", {
    transferId: "transfer-1",
    table: "users",
    tableIndex: 2,
    totalTables: 4,
    rowsTransferred: 250,
    totalRows: 500,
    status: "running",
    error: null,
    terminal: false,
  });

  assert.equal(task.kind, "data-transfer");
  assert.equal(task.currentTable, "users");
  assert.equal(task.tableIndex, 2);
  assert.equal(task.totalTables, 4);
  assert.equal(task.rowsExported, 250);
  assert.equal(task.totalRows, 500);
  assert.equal(task.status, "Running");

  await tracker.cancelTask("transfer-1");
  assert.equal(apiMock.cancelTransfer.mock.calls[0][0], "transfer-1");
});

test("keeps data transfer active after a non-terminal table error", () => {
  const tracker = useExportTracker();
  const task = tracker.addDataTransferTask("transfer-error-1", "source → target", 2);

  tracker.updateDataTransferTask("transfer-error-1", {
    transferId: "transfer-error-1",
    table: "users",
    tableIndex: 0,
    totalTables: 2,
    rowsTransferred: 0,
    totalRows: null,
    status: "error",
    error: "permission denied",
    terminal: false,
  });

  assert.equal(task.status, "Running");
  assert.equal(task.errorMessage, "permission denied");

  tracker.clearFinished();
  assert.equal(
    tracker.tasks.value.some((item) => item.exportId === "transfer-error-1"),
    true,
  );

  tracker.updateDataTransferTask("transfer-error-1", {
    transferId: "transfer-error-1",
    table: "orders",
    tableIndex: 1,
    totalTables: 2,
    rowsTransferred: 10,
    totalRows: 50,
    status: "running",
    error: null,
    terminal: false,
  });

  assert.equal(task.status, "Running");
  assert.equal(task.errorMessage, "permission denied");
  assert.equal(task.currentTable, "orders");
  assert.equal(task.tableIndex, 1);
  assert.equal(task.rowsExported, 10);
});

test("marks data transfer failed only on terminal error summary", () => {
  const tracker = useExportTracker();
  const task = tracker.addDataTransferTask("transfer-terminal-error-1", "source → target", 2);

  tracker.updateDataTransferTask("transfer-terminal-error-1", {
    transferId: "transfer-terminal-error-1",
    table: "users",
    tableIndex: 0,
    totalTables: 2,
    rowsTransferred: 0,
    totalRows: null,
    status: "error",
    error: "permission denied",
    terminal: false,
  });
  tracker.updateDataTransferTask("transfer-terminal-error-1", {
    transferId: "transfer-terminal-error-1",
    table: "",
    tableIndex: 2,
    totalTables: 2,
    rowsTransferred: 0,
    totalRows: null,
    status: "error",
    error: "1 table(s) failed: users",
    terminal: true,
  });

  assert.equal(task.status, "Error");
  assert.equal(task.errorMessage, "1 table(s) failed: users");
  assert.equal(task.tableIndex, 2);
  assert.deepEqual(task.transferFailures, [{ table: "users", error: "permission denied" }]);
});

test("keeps distinct table failures and updates duplicate table errors", () => {
  const tracker = useExportTracker();
  const task = tracker.addDataTransferTask("transfer-failure-details", "source → target", 2);

  for (const [table, error] of [
    ["users", "permission denied"],
    ["orders", "target table missing"],
    ["users", "permission denied by policy"],
  ] as const) {
    tracker.updateDataTransferTask(task.exportId, {
      transferId: task.exportId,
      table,
      tableIndex: 0,
      totalTables: 2,
      rowsTransferred: 0,
      totalRows: null,
      status: "error",
      error,
      terminal: false,
    });
  }

  assert.deepEqual(task.transferFailures, [
    { table: "users", error: "permission denied by policy" },
    { table: "orders", error: "target table missing" },
  ]);
});

test("keeps data transfer row counts when terminal summary does not include rows", () => {
  const tracker = useExportTracker();
  const task = tracker.addDataTransferTask("transfer-rows-1", "source → target", 1);

  tracker.updateDataTransferTask("transfer-rows-1", {
    transferId: "transfer-rows-1",
    table: "users",
    tableIndex: 0,
    totalTables: 1,
    rowsTransferred: 200,
    totalRows: 200,
    status: "tableDone",
    error: null,
    terminal: false,
  });
  tracker.updateDataTransferTask("transfer-rows-1", {
    transferId: "transfer-rows-1",
    table: "",
    tableIndex: 1,
    totalTables: 1,
    rowsTransferred: 0,
    totalRows: null,
    status: "done",
    error: null,
    terminal: true,
  });

  assert.equal(task.status, "Done");
  assert.equal(task.rowsExported, 200);
  assert.equal(task.totalRows, 200);
  assert.equal(task.tableIndex, 1);
});

test("starts independent data transfer background tasks and routes progress by transfer id", async () => {
  const tracker = useExportTracker();
  const callbacks = new Map<string, (progress: any) => void>();
  const resolvers = new Map<string, () => void>();
  const onDone = vi.fn();

  apiMock.startTransfer.mockImplementation((request: any, onProgress: (progress: any) => void) => {
    callbacks.set(request.transferId, onProgress);
    return new Promise<void>((resolve) => resolvers.set(request.transferId, resolve));
  });

  const firstRequest = {
    transferId: "parallel-transfer-1",
    sourceConnectionId: "source-a",
    sourceDatabase: "app_a",
    sourceSchema: "public",
    targetConnectionId: "target-a",
    targetDatabase: "warehouse_a",
    targetSchema: "public",
    tables: ["users"],
    createTable: true,
    mode: "append",
    targetTableNameCase: "preserve",
    quoteTargetColumnNames: true,
    batchSize: 1000,
  };
  const secondRequest = {
    ...firstRequest,
    transferId: "parallel-transfer-2",
    sourceDatabase: "app_b",
    targetDatabase: "warehouse_b",
    tables: ["orders"],
  };

  const firstTask = tracker.startDataTransferTask(firstRequest, "app_a → warehouse_a", { onDone });
  const secondTask = tracker.startDataTransferTask(secondRequest, "app_b → warehouse_b");

  assert.equal(apiMock.startTransfer.mock.calls.at(-2)?.[0].transferId, "parallel-transfer-1");
  assert.equal(apiMock.startTransfer.mock.calls.at(-1)?.[0].transferId, "parallel-transfer-2");

  callbacks.get("parallel-transfer-2")?.({
    transferId: "parallel-transfer-2",
    table: "orders",
    tableIndex: 0,
    totalTables: 1,
    rowsTransferred: 40,
    totalRows: 100,
    status: "running",
    error: null,
    terminal: false,
  });
  callbacks.get("parallel-transfer-1")?.({
    transferId: "parallel-transfer-1",
    table: "users",
    tableIndex: 0,
    totalTables: 1,
    rowsTransferred: 10,
    totalRows: 50,
    status: "running",
    error: null,
    terminal: false,
  });

  assert.equal(firstTask.currentTable, "users");
  assert.equal(firstTask.rowsExported, 10);
  assert.equal(secondTask.currentTable, "orders");
  assert.equal(secondTask.rowsExported, 40);

  callbacks.get("parallel-transfer-1")?.({
    transferId: "parallel-transfer-1",
    table: "",
    tableIndex: 1,
    totalTables: 1,
    rowsTransferred: 50,
    totalRows: 50,
    status: "done",
    error: null,
    terminal: true,
  });
  resolvers.get("parallel-transfer-1")?.();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(firstTask.status, "Done");
  assert.equal(secondTask.status, "Running");
  assert.equal(onDone.mock.calls.length, 1);
});

test("blocks concurrent data transfers that write the same target table", () => {
  const tracker = useExportTracker();
  apiMock.startTransfer.mockImplementation(() => new Promise<void>(() => {}));

  const firstRequest = {
    transferId: "same-target-transfer-1",
    sourceConnectionId: "source-a",
    sourceDatabase: "app_a",
    sourceSchema: "public",
    targetConnectionId: "target-a",
    targetDatabase: "warehouse",
    targetSchema: "public",
    tables: ["users"],
    createTable: true,
    mode: "append",
    targetTableNameCase: "preserve",
    quoteTargetColumnNames: true,
    batchSize: 1000,
  };
  const secondRequest = {
    ...firstRequest,
    transferId: "same-target-transfer-2",
    sourceDatabase: "app_b",
  };

  const firstTask = tracker.startDataTransferTask(firstRequest, "app_a → warehouse");
  const secondTask = tracker.startDataTransferTask(secondRequest, "app_b → warehouse");

  assert.equal(firstTask.status, "Running");
  assert.equal(secondTask.status, "Error");
  assert.match(secondTask.errorMessage ?? "", /already running/);

  tracker.updateDataTransferTask("same-target-transfer-1", {
    transferId: "same-target-transfer-1",
    table: "",
    tableIndex: 1,
    totalTables: 1,
    rowsTransferred: 0,
    totalRows: null,
    status: "done",
    error: null,
    terminal: true,
  });
});

test("tracks compare tasks without exposing cancellation and removes completed sessions", async () => {
  const tracker = useExportTracker();
  const onOpen = vi.fn();
  const onRemove = vi.fn();
  const task = tracker.addDataCompareTask("data-compare-1", "app → warehouse", onOpen, onRemove);

  assert.equal(task.kind, "data-compare");
  assert.equal(task.canCancel, false);
  await tracker.cancelTask(task.exportId);
  assert.equal(
    apiMock.cancelTableExport.mock.calls.some(([id]) => id === task.exportId),
    false,
  );

  tracker.updateCompareTask(task.exportId, {
    status: "Running",
    compareCurrent: 1,
    compareTotal: 2,
    compareCurrentObject: "users",
    compareResultCount: 1,
    compareDifferentCount: 1,
  });
  assert.equal(task.status, "Running");
  assert.equal(task.compareCurrentObject, "users");

  tracker.updateCompareTask(task.exportId, {
    status: "Done",
    compareCurrent: 2,
    compareTotal: 2,
    compareResultCount: 2,
  });
  assert.equal(task.status, "Done");
  task.onOpen?.();
  assert.equal(onOpen.mock.calls.length, 1);
  tracker.removeTask(task.exportId);
  assert.equal(onRemove.mock.calls.length, 1);
  assert.equal(
    tracker.tasks.value.some((item) => item.exportId === task.exportId),
    false,
  );
});

test.each(["before", "after"])("confirmed quit handles queued backups observed %s the first cancellation completes", async (timing) => {
  const { useScheduledDatabaseBackups } = await import("../../apps/desktop/src/composables/useScheduledDatabaseBackups.ts");
  const backups = useScheduledDatabaseBackups();
  const first = { id: "quit-first", scheduleName: "Backup", source: "one-shot", status: "running", files: [] };
  const next = { ...first, id: "quit-next" };
  const snapshot = { schedules: [], runs: [first], queuedRunIds: [first.id], migrated: true };
  const command = apiMock.databaseBackupCommand;
  command.mockResolvedValueOnce(snapshot);
  await backups.processDueSchedules();

  const accepted = Promise.withResolvers<boolean>();
  command.mockReturnValueOnce(accepted.promise);
  const quit = backups.cancelQueuedBackups();
  const refreshed = Promise.withResolvers<typeof snapshot>();
  command.mockReturnValueOnce(refreshed.promise);
  const poll = backups.processDueSchedules();
  command.mockRejectedValueOnce(new Error("cannot cancel second"));
  if (timing === "after") {
    accepted.resolve(true);
    // Let the first cancellation settle while the snapshot is still outstanding.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  refreshed.resolve({ ...snapshot, runs: [first, next], queuedRunIds: [first.id, next.id] });
  await poll;
  if (timing === "before") accepted.resolve(true);
  await assert.rejects(quit, /cannot cancel second/);
  assert.deepEqual(command.mock.calls.at(-1), [{ action: "cancel", id: next.id }]);

  // The second backup finished before retrying, while our local poll still shows both queued.
  const beforeRetry = command.mock.calls.length;
  command.mockResolvedValueOnce(false);
  await backups.cancelQueuedBackups();
  assert.deepEqual(command.mock.calls.slice(beforeRetry), [[{ action: "cancel", id: next.id }]]);
  command.mockResolvedValueOnce({ ...snapshot, queuedRunIds: [], runs: [first, next].map((run) => ({ ...run, status: "cancelled" })) });
  await backups.processDueSchedules();
});

test("confirmed quit waits for an in-flight poll even when the last queue was empty", async () => {
  const { useScheduledDatabaseBackups } = await import("../../apps/desktop/src/composables/useScheduledDatabaseBackups.ts");
  const backups = useScheduledDatabaseBackups();
  const command = apiMock.databaseBackupCommand;
  const empty = { schedules: [], runs: [], queuedRunIds: [], migrated: true };
  command.mockResolvedValueOnce(empty);
  await backups.processDueSchedules();

  const first = { id: "quit-in-flight", scheduleName: "Backup", source: "one-shot", status: "running", files: [] };
  const queued = { ...empty, runs: [first], queuedRunIds: [first.id] };
  const refreshed = Promise.withResolvers<typeof queued>();
  command.mockReturnValueOnce(refreshed.promise);
  const poll = backups.processDueSchedules();
  const quit = backups.cancelQueuedBackups();
  command.mockResolvedValueOnce(true);
  refreshed.resolve(queued);
  await Promise.all([poll, quit]);
  assert.deepEqual(command.mock.calls.at(-1), [{ action: "cancel", id: first.id }]);
  command.mockResolvedValueOnce(empty);
  await backups.processDueSchedules();
});
