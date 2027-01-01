import { expect, it, vi } from "vitest";
import { createBackupCompletionObserver, scheduledBackupNotices } from "../../backup/databaseBackupCompletion";
import type { DatabaseBackupRun } from "../../backup/scheduledDatabaseBackup";
function run(id: string, status: DatabaseBackupRun["status"], source: DatabaseBackupRun["source"] = "scheduled"): DatabaseBackupRun {
  return { id, status, source, scheduleName: "Nightly", trigger: "scheduled", files: [], connectionId: "id", connectionName: "Test", startedAt: "2026-12-30T00:00:00Z", destinationDirectory: "private" };
}
it("does not replay history, but emits both transitions and fast jobs without paths", () => {
  const notify = vi.fn();
  const observe = createBackupCompletionObserver(notify, vi.fn());
  observe([run("old", "success"), run("first", "running")]);
  expect(notify).not.toHaveBeenCalled();
  const snapshot = [run("old", "success"), run("first", "failed"), run("fast", "success"), run("stop", "cancelled"), run("legacy", "success", "imported")];
  observe(snapshot);
  observe(snapshot);
  expect(notify).toHaveBeenCalledOnce();
  expect(notify.mock.calls[0]![0]).toEqual(["failed", "success", "cancelled"].map((status, i) => ({ id: ["first", "fast", "stop"][i], status, trigger: "scheduled", scheduleName: "Nightly", fileCount: 0 })));
});
it("isolates callback failure and does not redeliver a failed callback", () => {
  const error = vi.fn();
  const observe = createBackupCompletionObserver(() => {
    throw new Error("notification unavailable");
  }, error);
  observe([]);
  observe([run("a", "success")]);
  observe([run("a", "success")]);
  expect(error).toHaveBeenCalledOnce();
});

it("notifies only the main window about scheduled completions after explicit opt-in", () => {
  const scheduled = { id: "daily", scheduleName: "nightly", trigger: "scheduled", status: "success", fileCount: 1 } as const;
  const events = [scheduled, { ...scheduled, id: "manual", trigger: "manual" as const }];
  for (const preference of [undefined, null, "false", "1"]) expect(scheduledBackupNotices(events, "main", preference)).toEqual([]);
  expect(scheduledBackupNotices(events, "detached-tab", "true")).toEqual([]);
  expect(scheduledBackupNotices(events, "main", "true")).toEqual([scheduled]);
});
