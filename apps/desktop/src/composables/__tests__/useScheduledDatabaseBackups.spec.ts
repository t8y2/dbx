import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseBackupExecutionConfig, DatabaseBackupRun, DatabaseBackupSchedule } from "../../lib/backup/scheduledDatabaseBackup";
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
  it("reconnects to running backups without starting another export", async () => {
    snapshot.runs = [run()];
    const backups = await create();
    await backups.processDueSchedules();
    await backups.processDueSchedules();
    expect(backups.activeRunIds.has("run-1")).toBe(true);
    expect(backups.activeScheduleIds.has("schedule-1")).toBe(true);
    expect(mocks.addTask).toHaveBeenCalledTimes(1);
    expect(mocks.command.mock.calls.every(([c]) => c.action === "snapshot")).toBe(true);
    expect(mocks.updateTask).toHaveBeenLastCalledWith("run-1", expect.objectContaining({ status: "Running", overallPercent: 45 }));
  });

  it("reflects completion from a worker that runs independently of the UI", async () => {
    snapshot.runs = [run()];
    const backups = await create();
    await backups.processDueSchedules();
    snapshot.runs[0] = { ...run("success"), progressPercent: 100 };
    await backups.processDueSchedules();
    expect(backups.activeRunIds.size).toBe(0);
    expect(backups.activeScheduleIds.size).toBe(0);
    expect(mocks.updateTask).toHaveBeenLastCalledWith("run-1", expect.objectContaining({ status: "Done", overallPercent: 100 }));
  });

  it("waits for durable cancellation acceptance before showing cancellation", async () => {
    snapshot.runs = [run()];
    const backups = await create();
    await backups.processDueSchedules();
    mocks.command.mockRejectedValueOnce(new Error("offline"));
    await expect(backups.cancelRun("run-1")).rejects.toThrow("offline");
    expect(backups.cancellingRunIds.size).toBe(0);
    mocks.command.mockResolvedValueOnce(true);
    expect(await backups.cancelRun("run-1")).toBe(true);
    expect(backups.cancellingRunIds.has("run-1")).toBe(true);
    expect(mocks.command).toHaveBeenLastCalledWith({ action: "cancel", id: "run-1" });
  });

  it("deletes by server record IDs, never by client supplied file paths", async () => {
    snapshot.runs = [run("success")];
    const backups = await create();
    await backups.processDueSchedules();
    await backups.deleteRuns(["run-1"]);
    expect(mocks.command).toHaveBeenCalledWith({ action: "deleteRuns", ids: ["run-1"] });
  });

  it("preserves optimistic concurrency timestamps and saved time zones", async () => {
    const schedule = { id: "schedule-1", name: "Daily", timeZone: "Asia/Tokyo", updatedAt: "2026-09-01T00:00:00Z" } as DatabaseBackupSchedule;
    const backups = await create();
    await backups.saveSchedule(schedule);
    expect(mocks.command).toHaveBeenCalledWith({ action: "save", schedule });
  });

  it("does not overwrite local state after a failed save", async () => {
    snapshot.schedules = [{ id: "schedule-1", name: "Original" } as DatabaseBackupSchedule];
    const backups = await create();
    await backups.processDueSchedules();
    mocks.command.mockRejectedValueOnce(new Error("schedule changed"));
    await expect(backups.saveSchedule({ ...snapshot.schedules[0], name: "New" })).rejects.toThrow("schedule changed");
    expect(backups.schedules.value[0].name).toBe("Original");
  });

  it("reloads after a save even when an older poll finishes later", async () => {
    const backups = await create();
    const oldSnapshot = structuredClone(snapshot);
    let release!: (value: DatabaseBackupSnapshot) => void;
    mocks.command.mockImplementationOnce(
      () =>
        new Promise<DatabaseBackupSnapshot>((resolve) => {
          release = resolve;
        }),
    );
    const polling = backups.processDueSchedules();
    const schedule = { id: "schedule-1", name: "New", timeZone: "Asia/Shanghai" } as DatabaseBackupSchedule;
    mocks.command.mockImplementation(async (command) => {
      if (command.action === "save") {
        snapshot.schedules = [schedule];
        return schedule;
      }
      return structuredClone(snapshot);
    });
    const saving = backups.saveSchedule(schedule);
    release(oldSnapshot);
    await polling;
    await saving;
    expect(backups.schedules.value).toEqual([schedule]);
    expect(mocks.command.mock.calls.filter(([command]) => command.action === "snapshot")).toHaveLength(2);
  });

  it("does not lose a newly queued run to a stale in-flight snapshot", async () => {
    const backups = await create();
    const oldSnapshot = structuredClone(snapshot);
    let release!: (value: DatabaseBackupSnapshot) => void;
    mocks.command.mockImplementationOnce(
      () =>
        new Promise<DatabaseBackupSnapshot>((resolve) => {
          release = resolve;
        }),
    );
    const polling = backups.processDueSchedules();
    mocks.command.mockImplementation(async (command) => {
      if (command.action === "run") {
        snapshot.runs = [run("success")];
        return run();
      }
      return structuredClone(snapshot);
    });
    const running = backups.runSchedule("schedule-1");
    release(oldSnapshot);
    await polling;
    expect(await running).toEqual(run("success"));
  });

  it("queues a one-shot run per config and keeps going when one cannot be queued", async () => {
    const config = (connectionId: string) =>
      ({ connectionId, databases: [], tableFilterMode: "all", tablePatterns: [], destinationDirectory: "/backups", includeStructure: true, includeData: true, includeObjects: true, dropTableIfExists: false, outputCompression: "none" }) as DatabaseBackupExecutionConfig;
    const queuedRun = (id: string, connectionId: string, status: DatabaseBackupRun["status"] = "running") => ({ ...run(status), id, scheduleId: undefined, source: "one-shot" as const, connectionId });
    snapshot.runs = [queuedRun("run-a", "a", "success"), queuedRun("run-c", "c", "success")];
    mocks.command.mockImplementation(async (command) => {
      if (command.action === "run") {
        const id = command.request.config.connectionId;
        if (id === "b") throw new Error("Too many pending backups");
        return queuedRun(`run-${id}`, id);
      }
      return structuredClone(snapshot);
    });
    const backups = await create();
    const queued: string[] = [];

    const result = await backups.runOneShotBatch([config("a"), config("b"), config("c")], "One-time backup", (queuedRun) => queued.push(queuedRun.id));

    const requests = mocks.command.mock.calls.filter(([command]) => command.action === "run").map(([command]) => command.request);
    expect(requests.map((request) => request.config.connectionId)).toEqual(["a", "b", "c"]);
    expect(requests.every((request) => request.displayName === "One-time backup" && request.scheduleId === undefined)).toBe(true);
    expect(queued).toEqual(["run-a", "run-c"]);
    expect(result.runs.map((item) => item.id)).toEqual(["run-a", "run-c"]);
    expect(result.enqueueErrors).toEqual([{ connectionId: "b", error: expect.objectContaining({ message: "Too many pending backups" }) }]);
  });

  it("marks migration only after the backend accepts it", async () => {
    snapshot.migrated = false;
    const backups = await create();
    mocks.command.mockImplementation(async (command) => {
      if (command.action === "migrate") throw new Error("database locked");
      return structuredClone(snapshot);
    });
    await expect(backups.processDueSchedules()).rejects.toThrow("database locked");
    expect(mocks.legacySchedules).toHaveBeenCalledTimes(1);
    expect(backups.error.value).toBe("database locked");
    mocks.command.mockImplementation(async (command) => {
      if (command.action === "migrate") {
        snapshot.migrated = true;
        return null;
      }
      return structuredClone(snapshot);
    });
    await backups.processDueSchedules();
    await backups.processDueSchedules();
    expect(mocks.legacySchedules).toHaveBeenCalledTimes(2);
  });

  it("never migrates browser-local paths into a server", async () => {
    mocks.desktop = false;
    snapshot.migrated = false;
    const backups = await create();
    await backups.processDueSchedules();
    expect(mocks.legacySchedules).not.toHaveBeenCalled();
    expect(mocks.legacyRuns).not.toHaveBeenCalled();
    expect(mocks.command).toHaveBeenCalledWith({ action: "migrate", migration: { schedules: [], runs: [] } });
  });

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
