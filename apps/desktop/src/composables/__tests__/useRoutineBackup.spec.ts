// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getObjectSource: vi.fn(),
  buildRename: vi.fn(),
  executeObjectSourceSave: vi.fn(),
  guard: vi.fn(),
  toast: vi.fn(),
  getConfig: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => ({ getObjectSource: mocks.getObjectSource }));
vi.mock("@/lib/table/objectSourceEditor", () => ({
  buildRoutineRenameObjectSourceStatements: mocks.buildRename,
  executeObjectSourceSave: mocks.executeObjectSourceSave,
}));
vi.mock("@/lib/database/productionExecutionGuard", () => ({ executeWithProductionSqlGuard: mocks.guard }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ getConfig: mocks.getConfig }) }));
vi.mock("@/i18n", () => ({ default: { global: { t: (key: string, values?: Record<string, unknown>) => (values ? `${key}:${Object.values(values).join(",")}` : key) } } }));

import { useRoutineBackup } from "@/composables/useRoutineBackup";
import type { ConnectionConfig } from "@/types/database";

const mysqlConfig = (id: string) => ({ id, db_type: "mysql" }) as ConnectionConfig;
const SHOW_CREATE = "CREATE DEFINER=`root`@`localhost` PROCEDURE `sync_users`()\nBEGIN\n  CALL sync_users();\nEND";

describe("useRoutineBackup", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 13, 14, 30, 25, 7));
    mocks.getConfig.mockImplementation((id: string) => mysqlConfig(id));
    mocks.getObjectSource.mockResolvedValue({ name: "sync_users", object_type: "PROCEDURE", source: SHOW_CREATE });
    mocks.buildRename.mockImplementation(async ({ newName }: { newName: string }) => [`CREATE PROCEDURE \`${newName}\`() BEGIN CALL sync_users(); END;`]);
    mocks.executeObjectSourceSave.mockResolvedValue(undefined);
    mocks.guard.mockImplementation(async (options: { execute: () => Promise<unknown> }) => options.execute());
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  const source = { connectionId: "c1", database: "tenant_db", name: "sync_users", objectType: "PROCEDURE" as const };
  const target = { connectionId: "c1", database: "tenant_db" };

  it("prefills a timestamped name and builds the backup through the backend rename builder", async () => {
    const onSaved = vi.fn();
    const backup = useRoutineBackup();
    backup.openBackup(source, target, { onSaved });

    expect(backup.state.open).toBe(true);
    expect(backup.state.name).toBe("sync_users_20261213143025");

    await expect(backup.confirm(backup.state.name)).resolves.toBe(true);

    expect(mocks.getObjectSource).toHaveBeenCalledWith("c1", "tenant_db", "tenant_db", "sync_users", "PROCEDURE", undefined);
    expect(mocks.buildRename).toHaveBeenCalledWith({
      databaseType: "mysql",
      objectType: "PROCEDURE",
      schema: "tenant_db",
      name: "sync_users_20261213143025",
      newName: "sync_users_20261213143025",
      source: SHOW_CREATE,
    });
    expect(mocks.executeObjectSourceSave).toHaveBeenCalledWith("c1", "tenant_db", "mysql", expect.any(Array), "tenant_db");
    expect(onSaved).toHaveBeenCalledOnce();
    expect(backup.state.open).toBe(false);
  });

  it("keeps DEFINER for a same-connection backup", async () => {
    const backup = useRoutineBackup();
    backup.openBackup(source, target);
    await backup.confirm("backup_same_conn");
    expect(mocks.buildRename.mock.calls[0][0].source).toContain("DEFINER=`root`@`localhost`");
  });

  it("writes to the target database and strips DEFINER for a cross-connection paste", async () => {
    const backup = useRoutineBackup();
    const crossTarget = { connectionId: "c2", database: "other_db", schema: "other_schema" };
    backup.openBackup(source, crossTarget);
    await expect(backup.confirm("backup_cross")).resolves.toBe(true);

    // Source is read from the clipboard's connection/database.
    expect(mocks.getObjectSource).toHaveBeenCalledWith("c1", "tenant_db", "tenant_db", "sync_users", "PROCEDURE", undefined);
    // DEFINER removed because source connection != target connection.
    expect(mocks.buildRename.mock.calls[0][0].source).not.toContain("DEFINER");
    // Write goes to the target connection/database/schema with the target's type.
    expect(mocks.buildRename.mock.calls[0][0].databaseType).toBe("mysql");
    expect(mocks.buildRename.mock.calls[0][0].schema).toBe("other_schema");
    expect(mocks.executeObjectSourceSave).toHaveBeenCalledWith("c2", "other_db", "mysql", expect.any(Array), "other_schema");
  });

  it("writes to a different database in the same connection and keeps DEFINER", async () => {
    const backup = useRoutineBackup();
    const dbTarget = { connectionId: "c1", database: "second_db" };
    backup.openBackup(source, dbTarget);
    await expect(backup.confirm("backup_other_db")).resolves.toBe(true);

    expect(mocks.getObjectSource).toHaveBeenCalledWith("c1", "tenant_db", "tenant_db", "sync_users", "PROCEDURE", undefined);
    expect(mocks.buildRename.mock.calls[0][0].source).toContain("DEFINER=`root`@`localhost`");
    expect(mocks.executeObjectSourceSave).toHaveBeenCalledWith("c1", "second_db", "mysql", expect.any(Array), "second_db");
  });

  it("uses the name typed in the dialog and reports failures in state", async () => {
    const backup = useRoutineBackup();
    backup.openBackup(source, target);
    await expect(backup.confirm("my_custom_backup")).resolves.toBe(true);
    expect(mocks.buildRename.mock.calls[0][0].newName).toBe("my_custom_backup");

    mocks.executeObjectSourceSave.mockRejectedValueOnce(new Error("duplicate"));
    await expect(backup.confirm("my_custom_backup")).resolves.toBe(false);
    expect(backup.state.error).toContain("duplicate");
  });

  it("adds milliseconds to the prefill only when the 14-digit name is taken in the target", async () => {
    const backup = useRoutineBackup();
    backup.openBackup(source, target, { nameExists: () => true });
    expect(backup.state.name).toBe("sync_users_20261213143025007");
  });

  it("refuses to open for a non-MySQL-family target connection", () => {
    mocks.getConfig.mockReturnValue({ id: "c1", db_type: "postgres" } as ConnectionConfig);
    const backup = useRoutineBackup();
    backup.openBackup(source, target);
    expect(backup.state.open).toBe(false);
  });

  it("does not execute when the backend builder returns no statements", async () => {
    mocks.buildRename.mockResolvedValueOnce([]);
    const backup = useRoutineBackup();
    backup.openBackup(source, target);
    await expect(backup.confirm("backup")).resolves.toBe(false);
    expect(mocks.executeObjectSourceSave).not.toHaveBeenCalled();
    expect(backup.state.error).toBeTruthy();
  });
});
