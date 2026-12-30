import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/lib/backend/api";
import { listDatabaseBackupTables, listDatabaseBackupTargets } from "@/lib/backup/databaseBackupMetadata";

vi.mock("@/lib/backend/api", () => ({ listDatabases: vi.fn(), listSchemas: vi.fn(), listTables: vi.fn() }));

describe("backup metadata for scheduled and one-shot backups", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(api.listTables).mockResolvedValue([{ name: "Orders.2026", table_type: "TABLE" }]);
  });

  it("uses each Dameng schema exactly once, including when the login is SYSDBA", async () => {
    vi.mocked(api.listSchemas).mockResolvedValue(["SYS", "SYSDBA", "System", "SYS_DBA", "Sales", "Sales", "sales"]);
    const names = await listDatabaseBackupTargets("dm", { db_type: "dameng", database: "DMDB" });
    expect(names).toEqual(["Sales", "sales"]);
    expect(await listDatabaseBackupTables("dm", "dameng", names)).toEqual([
      { database: "Sales", schema: "Sales", table: "Orders.2026" },
      { database: "sales", schema: "sales", table: "Orders.2026" },
    ]);
    expect(api.listDatabases).not.toHaveBeenCalled();
    expect(vi.mocked(api.listSchemas).mock.calls).toEqual([["dm", "DMDB"]]);
    expect(vi.mocked(api.listTables).mock.calls).toEqual([
      ["dm", "Sales", "Sales"],
      ["dm", "sales", "sales"],
    ]);
  });

  it("keeps the database and schema distinct for Kingbase and omits system schemas regardless of case", async () => {
    vi.mocked(api.listDatabases).mockResolvedValue(["template0", "Sales", "TEMPLATE1", "Archive"].map((name) => ({ name })));
    vi.mocked(api.listSchemas).mockResolvedValueOnce(["information_schema", "sys_catalog", "DBMS_SQL", "Sys_Temp_42", "public", "xlog_record_read", "public", "", "  "]).mockResolvedValueOnce(["PG_CATALOG", "public"]);
    const names = await listDatabaseBackupTargets("kb", { db_type: "kingbase", database: "initial" });
    expect(names).toEqual(["Sales", "Archive"]);
    expect(await listDatabaseBackupTables("kb", "kingbase", names)).toEqual([
      { database: "Sales", schema: "public", table: "Orders.2026" },
      { database: "Archive", schema: "public", table: "Orders.2026" },
    ]);
    expect(vi.mocked(api.listDatabases).mock.calls).toEqual([["kb"]]);
    expect(vi.mocked(api.listSchemas).mock.calls).toEqual([
      ["kb", "Sales"],
      ["kb", "Archive"],
    ]);
    expect(vi.mocked(api.listTables).mock.calls).toEqual([
      ["kb", "Sales", "public"],
      ["kb", "Archive", "public"],
    ]);
  });

  it("does not allow the Kingbase metadata driver to silently substitute a trimmed schema name", async () => {
    vi.mocked(api.listSchemas).mockResolvedValue(["public", " public "]);
    await expect(listDatabaseBackupTables("kb", "kingbase", ["app"])).rejects.toThrow("whitespace");
    expect(api.listTables).not.toHaveBeenCalled();
  });

  it("rejects stale explicit system targets before querying any table names", async () => {
    await expect(listDatabaseBackupTables("kb", "kingbase", ["app", "TEMPLATE0"])).rejects.toThrow("TEMPLATE0");
    await expect(listDatabaseBackupTables("dm", "dameng", ["SYSDBA"])).rejects.toThrow("SYSDBA");
    expect(api.listSchemas).not.toHaveBeenCalled();
    expect(api.listTables).not.toHaveBeenCalled();
  });

  it("propagates schema errors instead of silently expanding or reducing the selection", async () => {
    vi.mocked(api.listSchemas).mockRejectedValue(new Error("metadata unavailable"));
    await expect(listDatabaseBackupTargets("dm", { db_type: "dameng", database: "" })).rejects.toThrow("metadata unavailable");
    await expect(listDatabaseBackupTables("kb", "kingbase", ["app"])).rejects.toThrow("metadata unavailable");
    expect(api.listTables).not.toHaveBeenCalled();
  });

  it("preserves explicit MySQL targets and PostgreSQL-family schema selection", async () => {
    vi.mocked(api.listDatabases).mockResolvedValue([{ name: "mysql" }]);
    vi.mocked(api.listSchemas).mockResolvedValue(["pg_catalog", "information_schema", "app"]);
    const names = await listDatabaseBackupTargets("my", { db_type: "mysql", database: "app" });
    expect(names).toEqual(["mysql"]);
    await listDatabaseBackupTables("my", "mysql", names);
    await listDatabaseBackupTables("pg", "postgres", ["orders"]);
    await listDatabaseBackupTables("og", "opengauss", ["sales"]);
    expect(vi.mocked(api.listTables).mock.calls).toEqual([
      ["my", "mysql", "mysql"],
      ["pg", "orders", "app"],
      ["og", "sales", "app"],
    ]);
  });
});
