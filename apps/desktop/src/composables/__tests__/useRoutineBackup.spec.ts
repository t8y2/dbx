// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getObjectSource: vi.fn(),
  executeQuery: vi.fn(),
  guard: vi.fn(),
  toast: vi.fn(),
  getConfig: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => ({ getObjectSource: mocks.getObjectSource, executeQuery: mocks.executeQuery }));
vi.mock("@/lib/database/productionExecutionGuard", () => ({ executeWithProductionSqlGuard: mocks.guard }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ getConfig: mocks.getConfig }) }));
vi.mock("@/i18n", () => ({ default: { global: { t: (key: string, values?: Record<string, unknown>) => (values ? `${key}:${Object.values(values).join(",")}` : key) } } }));

import { useRoutineBackup } from "@/composables/useRoutineBackup";
import type { ConnectionConfig } from "@/types/database";

const mysqlConfig = { id: "c1", db_type: "mysql" } as ConnectionConfig;
const SHOW_CREATE = "CREATE DEFINER=`root`@`localhost` PROCEDURE `sync_users`()\nBEGIN\n  CALL sync_users();\nEND";

describe("useRoutineBackup", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 13, 14, 30, 25, 7));
    mocks.getConfig.mockReturnValue(mysqlConfig);
    mocks.getObjectSource.mockResolvedValue({ name: "sync_users", object_type: "PROCEDURE", source: SHOW_CREATE });
    mocks.executeQuery.mockResolvedValue({ success: true });
    mocks.guard.mockImplementation(async (options: { execute: () => Promise<unknown> }) => options.execute());
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("prefills a millisecond timestamped name and saves without dropping the original", async () => {
    const onSaved = vi.fn();
    const backup = useRoutineBackup();
    backup.openBackup({ connectionId: "c1", database: "tenant_db", name: "sync_users", objectType: "PROCEDURE" }, { onSaved });

    expect(backup.state.open).toBe(true);
    expect(backup.state.name).toBe("sync_users_20261213143025");

    await expect(backup.confirm(backup.state.name)).resolves.toBe(true);

    expect(mocks.getObjectSource).toHaveBeenCalledWith("c1", "tenant_db", "tenant_db", "sync_users", "PROCEDURE", undefined);
    const executedSql = mocks.executeQuery.mock.calls[0][2] as string;
    expect(executedSql).toContain("DEFINER=`root`@`localhost`");
    expect(executedSql).toContain("PROCEDURE `sync_users_20261213143025`()");
    expect(executedSql).toContain("CALL sync_users()");
    expect(executedSql).not.toMatch(/DROP\s+PROCEDURE/i);
    expect(onSaved).toHaveBeenCalledOnce();
    expect(backup.state.open).toBe(false);
  });

  it("uses the name typed in the dialog and reports failures in state", async () => {
    const backup = useRoutineBackup();
    backup.openBackup({ connectionId: "c1", database: "tenant_db", name: "sync_users", objectType: "PROCEDURE" });
    await expect(backup.confirm("my_custom_backup")).resolves.toBe(true);
    expect(mocks.executeQuery.mock.calls[0][2]).toContain("PROCEDURE `my_custom_backup`()");

    mocks.executeQuery.mockRejectedValueOnce(new Error("duplicate"));
    await expect(backup.confirm("my_custom_backup")).resolves.toBe(false);
    expect(backup.state.error).toContain("duplicate");
  });

  it("adds milliseconds to the prefill only when the 14-digit name is taken", () => {
    const backup = useRoutineBackup();
    backup.openBackup({ connectionId: "c1", database: "tenant_db", name: "sync_users", objectType: "PROCEDURE" }, { nameExists: () => true });
    expect(backup.state.name).toBe("sync_users_20261213143025007");
  });

  it("refuses to open for non-MySQL-family connections", () => {
    mocks.getConfig.mockReturnValue({ id: "c1", db_type: "postgres" } as ConnectionConfig);
    const backup = useRoutineBackup();
    backup.openBackup({ connectionId: "c1", database: "db", name: "f", objectType: "FUNCTION" });
    expect(backup.state.open).toBe(false);
  });

  it("does not execute an unparseable source", async () => {
    mocks.getObjectSource.mockResolvedValueOnce({ name: "sync_users", object_type: "PROCEDURE", source: "SELECT 1" });
    const backup = useRoutineBackup();
    backup.openBackup({ connectionId: "c1", database: "db", name: "sync_users", objectType: "PROCEDURE" });
    await expect(backup.confirm("backup")).resolves.toBe(false);
    expect(mocks.executeQuery).not.toHaveBeenCalled();
    expect(backup.state.error).toBeTruthy();
  });
});
