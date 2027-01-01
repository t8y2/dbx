import { splitSqlStatementRanges } from "@/lib/sql/sqlStatementRanges";
import { describe, expect, it } from "vitest";
import { canPlanSqlServerBackup, sqlServerBackupDraft } from "@/lib/sidebar/sqlServerBackup";

const database = "销售]部";
const path = "D:\\DB backups\\O'Brien.bak";
const disk = "DISK = N'D:\\DB backups\\O''Brien.bak'";
const moves = [
  { name: "O'Brien", path: "/data/orders.mdf" },
  { name: "extra", path: "/data/extra.ndf" },
  { name: "log", path: "/log/orders.ldf" },
];
const form = { database, path, position: "3", target: "归档']库", moves };

describe("SQL Server native backup drafts", () => {
  it("offers only local databases on a writable native connection", () => {
    const node = { type: "database" as const, connectionId: "a", database };
    const config = { db_type: "sqlserver" as const, driver_profile: "sqlserver", read_only: false };
    expect(canPlanSqlServerBackup(node, config)).toBe(true);
    expect(canPlanSqlServerBackup({ ...node, linkedServer: "remote" }, config)).toBe(false);
    expect(canPlanSqlServerBackup({ ...node, type: "schema" }, config)).toBe(false);
    expect(canPlanSqlServerBackup({ ...node, database: "TempDB" }, config)).toBe(false);
    expect(canPlanSqlServerBackup(node, { ...config, read_only: true })).toBe(false);
    expect(canPlanSqlServerBackup(node, { ...config, driver_profile: "sqlserver-legacy" })).toBe(false);
    expect(canPlanSqlServerBackup(node, { ...config, db_type: "jdbc" })).toBe(false);
  });

  it("quotes the whole database and appends a copy-only backup", () => {
    expect(sqlServerBackupDraft("backup", form)).toBe(`BACKUP DATABASE [销售]]部] TO ${disk} WITH COPY_ONLY, NOINIT, CHECKSUM, STATS = 10;`);
    expect(sqlServerBackupDraft("backup", { ...form, path: "/srv/data.bak" })).toContain("N'/srv/data.bak'");
  });

  it.each(["local.bak", "/srv/../x.bak", "//share/a.bak", "D:\\x\\bad\nfile.bak", "/srv/file.sql", "D:relative.bak", "/srv/a.bak "])("rejects invalid path %s", (value) => {
    expect(sqlServerBackupDraft("backup", { ...form, path: value })).toBe("");
  });

  it("inspects the media before picking a backup set and checks the exact MOVE plan", () => {
    expect(sqlServerBackupDraft("header", { ...form, position: "" })).toBe(`RESTORE HEADERONLY FROM ${disk};`);
    expect(sqlServerBackupDraft("files", form)).toBe(`RESTORE FILELISTONLY FROM ${disk} WITH FILE = 3;`);
    const source = `FROM ${disk} WITH FILE = 3,\n  MOVE N'O''Brien' TO N'/data/orders.mdf',\n  MOVE N'extra' TO N'/data/extra.ndf',\n  MOVE N'log' TO N'/log/orders.ldf'`;
    expect(sqlServerBackupDraft("verify", form)).toBe(`RESTORE VERIFYONLY ${source};`);
    expect(splitSqlStatementRanges(sqlServerBackupDraft("restore", form), "sqlserver")).toHaveLength(1);
    expect(sqlServerBackupDraft("restore", form)).toBe(`IF DB_ID(N'归档'']库') IS NOT NULL\n  RAISERROR (N'DB_ID IS NOT NULL', 16, 1)\nELSE\n  RESTORE DATABASE [归档']]库] ${source}, STATS = 10;`);
  });

  it.each(["", "0", "-1", "1; SELECT 1", "1.2", "999999"])("requires a valid backup set for %s", (position) => {
    expect(sqlServerBackupDraft("files", { ...form, position })).toBe("");
  });

  it("does not offer overwrite, incomplete or conflicting destination plans", () => {
    for (const target of ["", "msdb", database, "abc\n", "x".repeat(129)]) expect(sqlServerBackupDraft("restore", { ...form, target })).toBe("");
    for (const incomplete of [[], [moves[0]], [...moves, { name: "", path: "file" }], [...moves, { name: "log", path: "/log/new.ldf" }], [...moves, { name: "new", path: "/DATA/ORDERS.mdf" }], [...moves, { name: "new", path }]]) {
      expect(sqlServerBackupDraft("restore", { ...form, moves: incomplete })).toBe("");
    }
  });
});
