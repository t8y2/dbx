// @vitest-environment happy-dom
import { nextTick, ref } from "vue";
import { expect, it, vi, afterEach, onTestFinished } from "vitest";
import { useExportTracker } from "@/composables/useExportTracker";
import { requestTaskAttention, watchBackgroundTaskCompletion } from "@/lib/app/backgroundTaskAttention";

const mock = vi.hoisted(() => ({ desktop: false, request: vi.fn() }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => mock.desktop }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ requestUserAttention: mock.request }), UserAttentionType: { Informational: 2 } }));

afterEach(() => {
  window.dispatchEvent(new Event("focus"));
  mock.desktop = false;
  vi.restoreAllMocks();
});

it("only signals terminal transitions, ignoring replay, cancellations, focused and disabled windows", async () => {
  const tracker = useExportTracker();
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const done = vi.fn();
  const enabled = ref(true);
  const restored = tracker.addDataCompareTask("old", "old");
  restored.restored = true;
  onTestFinished(watchBackgroundTaskCompletion(tracker.tasks, () => enabled.value, done));
  tracker.updateCompareTask("old", { status: "Done" });
  tracker.addDatabaseExportTask("backup", "name", "file", "manual");
  tracker.addDataTransferTask("transfer", "label", 1);
  await nextTick();
  expect(done).not.toHaveBeenCalled();
  tracker.updateDatabaseExportTask("backup", { exportId: "backup", currentObject: "orders", status: "Done", rowsExported: 1, totalRows: 1, objectIndex: 1, totalObjects: 1, error: null });
  await nextTick();
  expect(done).toHaveBeenCalledTimes(1);
  const progress = { transferId: "transfer", table: "orders", tableIndex: 0, totalTables: 1, rowsTransferred: 0, totalRows: 1, status: "error" as const, error: "test", terminal: false };
  tracker.updateDataTransferTask("transfer", progress);
  await nextTick();
  expect(done).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 2; i++) {
    tracker.updateDataTransferTask("transfer", { ...progress, terminal: true });
    await nextTick();
  }
  expect(done).toHaveBeenCalledTimes(2);
  tracker.addDataCompareTask("comparison", "name");
  tracker.addDataCompareTask("cancelled", "label");
  await nextTick();
  tracker.updateCompareTask("cancelled", { status: "Cancelled" });
  await nextTick();
  expect(done).toHaveBeenCalledTimes(2);
  tracker.updateCompareTask("comparison", { status: "Done" });
  await nextTick();
  expect(done).toHaveBeenCalledTimes(3);
  focus.mockReturnValue(true);
  tracker.addSchemaDiffTask("active", "label");
  await nextTick();
  tracker.updateCompareTask("active", { status: "Done" });
  await nextTick();
  focus.mockReturnValue(false);
  enabled.value = false;
  tracker.addDataCompareTask("disabled", "label");
  await nextTick();
  tracker.updateCompareTask("disabled", { status: "Done" });
  await nextTick();
  enabled.value = true;
  await nextTick();
  expect(done).toHaveBeenCalledTimes(3);
});

it("restores the original Web title once even when a query and a transfer finish together", async () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  document.title = "workspace";
  await requestTaskAttention("query");
  await requestTaskAttention("task");
  expect(document.title).toBe("task · DBX");
  window.dispatchEvent(new Event("focus"));
  expect(document.title).toBe("workspace");
  await requestTaskAttention("task");
  document.title = "other";
  window.dispatchEvent(new Event("focus"));
  expect(document.title).toBe("other");
});

it("checks focus again before requesting desktop attention and sends only the attention enum", async () => {
  mock.desktop = true;
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const pending = requestTaskAttention("task");
  focus.mockReturnValue(true);
  await pending;
  expect(mock.request).not.toHaveBeenCalled();
  focus.mockReturnValue(false);
  await requestTaskAttention("task");
  expect(mock.request.mock.calls).toEqual([[2]]);
});

it.each(["done", "error"] as const)("notifies once for SQL file %s even without a completion timestamp", async (status) => {
  const tracker = useExportTracker();
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const notify = vi.fn();
  const id = "script-" + status;
  const progress = { executionId: id, status, statementIndex: 1, successCount: status === "done" ? 1 : 0, failureCount: status === "error" ? 1 : 0, affectedRows: 0, elapsedMs: 3, statementSummary: "SELECT 1" };
  tracker.addSqlFileTask(id + "-old", "old.sql", "/old.sql");
  tracker.updateSqlFileTask(id + "-old", { ...progress, executionId: id + "-old" });
  onTestFinished(watchBackgroundTaskCompletion(tracker.tasks, () => true, notify));
  tracker.addSqlFileTask(id, "file.sql", "/file.sql");
  await nextTick();
  expect(notify).not.toHaveBeenCalled();
  tracker.updateSqlFileTask(id, progress);
  await nextTick();
  expect(notify).toHaveBeenCalledTimes(1);
  tracker.updateSqlFileTask(id, progress);
  await nextTick();
  expect(notify).toHaveBeenCalledTimes(1);
});

it("handles a table copy error only on the first transition out of unknown", async () => {
  const tracker = useExportTracker();
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const notify = vi.fn();
  const task = tracker.addTableCopyTask("pending-copy", "copy", vi.fn());
  task.status = "Unknown";
  onTestFinished(watchBackgroundTaskCompletion(tracker.tasks, () => true, notify));
  task.status = "Error";
  await nextTick();
  expect(notify).toHaveBeenCalledTimes(1);
  task.finishedAt = Date.now();
  await nextTick();
  expect(notify).toHaveBeenCalledTimes(1);
});
