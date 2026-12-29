import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseBackupRun } from "../../lib/backup/scheduledDatabaseBackup";
import type { DatabaseBackupSnapshot } from "../../lib/backup/backgroundDatabaseBackup";

const mocks = vi.hoisted(() => ({
  command: vi.fn(),
  legacySchedules: vi.fn(() => []),
  legacyRuns: vi.fn(() => []),
  desktop: true,
  addTask: vi.fn(),
  updateTask: vi.fn(),
  cancelTask: vi.fn(),
  register: vi.fn(),
  unregister: vi.fn(),
}));
vi.mock("vue", async () => ({ ...(await vi.importActual("vue")), onMounted: vi.fn(), onUnmounted: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({ databaseBackupCommand: mocks.command }));
vi.mock("@/lib/backend/debugLog", () => ({ appendDebugLog: vi.fn() }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => mocks.desktop }));
vi.mock("@/lib/backup/scheduledDatabaseBackup", () => ({ readDatabaseBackupSchedules: mocks.legacySchedules, readDatabaseBackupRuns: mocks.legacyRuns }));
vi.mock("@/composables/useExportTracker", () => ({
  useExportTracker: () => ({
    addDatabaseExportTask: mocks.addTask,
    updateDatabaseExportTask: mocks.updateTask,
    markDatabaseExportTaskCancelling: mocks.cancelTask,
    registerTaskCancelHandler: mocks.register,
    unregisterTaskCancelHandler: mocks.unregister,
  }),
}));

let snapshot: DatabaseBackupSnapshot;
function run(status: DatabaseBackupRun["status"] = "running"): DatabaseBackupRun {
  return { id: "run-1", scheduleId: "schedule-1", scheduleName: "Daily", connectionId: "mysql", connectionName: "Local", destinationDirectory: "/backups", source: "scheduled", trigger: "manual", status, startedAt: "2026-09-12T00:00:00Z", files: [], progressPercent: 45 };
}
async function create() {
  return (await import("../useScheduledDatabaseBackups")).useScheduledDatabaseBackups();
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.desktop = true;
  snapshot = { schedules: [], runs: [], migrated: true, heartbeat: "2026-09-12T00:00:00Z", destinationRoot: null };
  mocks.command.mockImplementation(async (command) => (command.action === "snapshot" ? structuredClone(snapshot) : null));
});

describe("backend-owned scheduled database backups", () => {
  it("keeps snapshot polling free of local discovery and merges on-demand discoveries cleanly", async () => {
    const storedRun = { ...run("success"), id: "stored-1", startedAt: "2026-09-12T01:00:00Z", files: [{ database: "app", displayName: "stored.sql", filePath: "/backups/stored.sql" }] };
    const localRun: DatabaseBackupRun = {
      id: "local-0123456789abcdef01234567",
      scheduleName: "prod.sql.gz",
      connectionId: "",
      connectionName: "",
      destinationDirectory: "/backups",
      source: "imported",
      trigger: "manual",
      status: "success",
      startedAt: "2026-09-12T02:00:00Z",
      files: [{ database: "", displayName: "prod.sql.gz", filePath: "/backups/prod.sql.gz" }],
      progressPercent: 100,
    };
    snapshot.runs = [storedRun];
    mocks.command.mockImplementation(async (command) => {
      if (command.action === "snapshot") return structuredClone(snapshot);
      if (command.action === "discoverLocalBackups") return [structuredClone(localRun)];
      return null;
    });

    const backups = await create();
    // Repeated hot snapshot polls must never invoke discoverLocalBackups.
    await backups.processDueSchedules();
    await backups.processDueSchedules();
    expect(mocks.command.mock.calls.every(([command]) => command.action === "snapshot")).toBe(true);
    expect(backups.runs.value.map((item) => item.id)).toEqual(["stored-1"]);

    // Explicit refresh discovers local backups and merges them without losing them on the next snapshot poll.
    await backups.refreshLocalBackups();
    expect(mocks.command.mock.calls.filter(([command]) => command.action === "discoverLocalBackups")).toHaveLength(1);
    expect(backups.runs.value.map((item) => item.id)).toEqual([localRun.id, "stored-1"]);

    await backups.processDueSchedules();
    expect(mocks.command.mock.calls.filter(([command]) => command.action === "discoverLocalBackups")).toHaveLength(1);
    expect(backups.runs.value.map((item) => item.id)).toEqual([localRun.id, "stored-1"]);

    // Persisting the same file/ID into stored runs deduplicates it automatically.
    snapshot.runs = [storedRun, { ...localRun, displayName: "Renamed" }];
    await backups.processDueSchedules();
    expect(backups.runs.value.filter((item) => item.id === localRun.id)).toHaveLength(1);
    expect(backups.runs.value.find((item) => item.id === localRun.id)?.displayName).toBe("Renamed");

    // Deleting a discovered run removes it from the merged list immediately.
    snapshot.runs = [storedRun];
    await backups.deleteRuns([localRun.id]);
    expect(backups.runs.value.map((item) => item.id)).toEqual(["stored-1"]);
  });
});
