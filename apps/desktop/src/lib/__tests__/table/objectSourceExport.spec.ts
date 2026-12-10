// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryTab } from "@/types/database";

const mocks = vi.hoisted(() => ({
  isTauri: false,
  saveExternalSqlFile: vi.fn(),
  exportSavedSqlFileContent: vi.fn(),
  getSqlFileDefaultSaveDirectory: vi.fn(),
}));

vi.mock("@/lib/backend/tauriRuntime", () => ({
  isTauriRuntime: () => mocks.isTauri,
}));

vi.mock("@/lib/backend/api", () => ({
  saveExternalSqlFile: (...args: unknown[]) => mocks.saveExternalSqlFile(...args),
}));

vi.mock("@/lib/savedSql/savedSqlExport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/savedSql/savedSqlExport")>();
  return {
    ...actual,
    exportSavedSqlFileContent: (...args: unknown[]) => mocks.exportSavedSqlFileContent(...args),
  };
});

vi.mock("@/lib/sqlFile/sqlFileUiState", () => ({
  getSqlFileDefaultSaveDirectory: (...args: unknown[]) => mocks.getSqlFileDefaultSaveDirectory(...args),
}));

import { buildReplayableObjectSourceSql, objectSourceExportFileName, resolveObjectSourceTabTarget, saveObjectSourceToLocalFile } from "@/lib/table/objectSourceExport";

describe("objectSourceExportFileName (#16586)", () => {
  it("uses <object>.sql for standard objects and <name>.body.sql for package/type bodies", () => {
    expect(objectSourceExportFileName("PKG_ORDER", "PACKAGE")).toBe("PKG_ORDER.sql");
    expect(objectSourceExportFileName("PKG_ORDER", "PACKAGE_BODY")).toBe("PKG_ORDER.body.sql");
    expect(objectSourceExportFileName("PKG_ORDER", "package-body")).toBe("PKG_ORDER.body.sql");
    expect(objectSourceExportFileName("T_ADDRESS", "TYPE")).toBe("T_ADDRESS.sql");
    expect(objectSourceExportFileName("T_ADDRESS", "TYPE_BODY")).toBe("T_ADDRESS.body.sql");
    expect(objectSourceExportFileName("T_ADDRESS", "type-body")).toBe("T_ADDRESS.body.sql");
    expect(objectSourceExportFileName("sp_calc_sales", "PROCEDURE")).toBe("sp_calc_sales.sql");
    expect(objectSourceExportFileName("fn_tax", "FUNCTION")).toBe("fn_tax.sql");
    expect(objectSourceExportFileName("v_active_users", "VIEW")).toBe("v_active_users.sql");
    expect(objectSourceExportFileName("trg_audit", "TRIGGER")).toBe("trg_audit.sql");
    expect(objectSourceExportFileName("seq_orders", "SEQUENCE")).toBe("seq_orders.sql");
  });

  it("avoids doubling .body/.sql suffixes and sanitizes unsafe filename characters", () => {
    expect(objectSourceExportFileName("PKG_ORDER.body.sql", "PACKAGE_BODY")).toBe("PKG_ORDER.body.sql");
    expect(objectSourceExportFileName("my/pkg:body*", "PACKAGE_BODY")).toBe("my_pkg_body_.body.sql");
    expect(objectSourceExportFileName("   ", "PROCEDURE")).toBe("untitled.sql");
    expect(objectSourceExportFileName("", "TYPE_BODY")).toBe("untitled.body.sql");
  });
});

describe("resolveObjectSourceTabTarget (#16586)", () => {
  const baseTab = {
    mode: "query",
    database: "ORCL",
    schema: "APP",
  } as Pick<QueryTab, "mode" | "ddlViewer" | "objectSource" | "objectDetails" | "sourceLoad" | "sourceView" | "schema" | "database">;

  it("resolves editable, pending, and read-only object source tabs while ignoring regular query and DDL viewer tabs", () => {
    expect(resolveObjectSourceTabTarget({ ...baseTab, objectSource: { name: "PKG_ORDER", schema: "SALES", objectType: "PACKAGE_BODY" } })).toEqual({
      name: "PKG_ORDER",
      objectType: "PACKAGE_BODY",
      schema: "SALES",
      signature: undefined,
    });
    expect(resolveObjectSourceTabTarget({ ...baseTab, sourceLoad: { startedAt: 1, request: { name: "fn_total", objectType: "FUNCTION" } } })).toEqual({
      name: "fn_total",
      objectType: "FUNCTION",
      schema: "APP",
      signature: undefined,
    });
    expect(resolveObjectSourceTabTarget({ ...baseTab, sourceView: true, objectDetails: { connectionId: "c1", database: "ORCL", schema: "APP", name: "SEQ_ID", objectType: "SEQUENCE", section: "source" } })).toEqual({
      name: "SEQ_ID",
      objectType: "SEQUENCE",
      schema: "APP",
    });
    expect(resolveObjectSourceTabTarget(baseTab)).toBeUndefined();
    expect(resolveObjectSourceTabTarget({ ...baseTab, sourceView: true })).toBeUndefined();
    expect(resolveObjectSourceTabTarget({ ...baseTab, ddlViewer: { tableName: "users", objectType: "TABLE" }, objectSource: { name: "users", objectType: "VIEW" } })).toBeUndefined();
    expect(resolveObjectSourceTabTarget({ ...baseTab, mode: "data", objectSource: { name: "v", objectType: "VIEW" } })).toBeUndefined();
  });
});

describe("buildReplayableObjectSourceSql (#16586)", () => {
  it.each(["dameng", "oracle", "oceanbase-oracle"] as const)("appends standalone trailing slash for %s PL/SQL objects and keeps output idempotent", (databaseType) => {
    const body = `CREATE OR REPLACE PACKAGE BODY "APP"."PKG_ORDER" AS\n  PROCEDURE run_job IS\n  BEGIN\n    NULL;\n  END run_job;\nEND "PKG_ORDER";`;
    const exported = buildReplayableObjectSourceSql({ databaseType, objectType: "PACKAGE_BODY", schema: "APP", name: "PKG_ORDER", source: body });
    expect(exported).toBe(`${body}\n/`);
    expect(buildReplayableObjectSourceSql({ databaseType, objectType: "PACKAGE_BODY", schema: "APP", name: "PKG_ORDER", source: exported })).toBe(exported);
  });

  it("prepends CREATE OR REPLACE for bare Oracle/Dameng dictionary source while preserving leading comments", () => {
    const raw = `-- Order package body\nPACKAGE BODY "APP"."PKG_ORDER" AS\n  PROCEDURE run_job IS BEGIN NULL; END;\nEND "PKG_ORDER";`;
    const exported = buildReplayableObjectSourceSql({ databaseType: "dameng", objectType: "PACKAGE_BODY", schema: "APP", name: "PKG_ORDER", source: raw });
    expect(exported).toBe(`-- Order package body\nCREATE OR REPLACE PACKAGE BODY "APP"."PKG_ORDER" AS\n  PROCEDURE run_job IS BEGIN NULL; END;\nEND "PKG_ORDER";\n/`);

    const rawTrigger = `TRIGGER trg_audit BEFORE INSERT ON orders FOR EACH ROW BEGIN NULL; END;`;
    expect(buildReplayableObjectSourceSql({ databaseType: "oracle", objectType: "TRIGGER", name: "trg_audit", source: rawTrigger })).toBe(`CREATE OR REPLACE ${rawTrigger}\n/`);

    const rawTypeBody = `TYPE BODY t_addr AS MEMBER FUNCTION label RETURN VARCHAR2 IS BEGIN RETURN 'ok'; END; END;`;
    expect(buildReplayableObjectSourceSql({ databaseType: "dameng", objectType: "TYPE_BODY", name: "t_addr", source: rawTypeBody })).toBe(`CREATE OR REPLACE ${rawTypeBody}\n/`);
  });

  it("inserts slash separator between multi-unit package spec and body without splitting dynamic SQL strings", () => {
    const combined = [
      'CREATE OR REPLACE PACKAGE "APP"."PKG_DEMO" AS',
      "  PROCEDURE run_dyn;",
      'END "PKG_DEMO";',
      'CREATE OR REPLACE PACKAGE BODY "APP"."PKG_DEMO" AS',
      "  PROCEDURE run_dyn IS",
      "    v_sql VARCHAR2(200) := '",
      "CREATE OR REPLACE PROCEDURE inner_not_split AS BEGIN NULL; END;",
      "';",
      "  BEGIN",
      "    EXECUTE IMMEDIATE v_sql;",
      "  END run_dyn;",
      'END "PKG_DEMO";',
    ].join("\n");
    const exported = buildReplayableObjectSourceSql({ databaseType: "oracle", objectType: "PACKAGE", schema: "APP", name: "PKG_DEMO", source: combined });
    expect(exported).toContain('END "PKG_DEMO";\n/\nCREATE OR REPLACE PACKAGE BODY "APP"."PKG_DEMO" AS');
    expect(exported).not.toContain("/\nCREATE OR REPLACE PROCEDURE inner_not_split");
    expect(exported.endsWith('END "PKG_DEMO";\n/')).toBe(true);
  });

  it("terminates non-PL/SQL DDL across PostgreSQL, openGauss, MySQL, SQL Server, and Oracle views cleanly", () => {
    expect(buildReplayableObjectSourceSql({ databaseType: "oracle", objectType: "VIEW", schema: "APP", name: "V_ORDERS", source: "SELECT id FROM orders -- trailing comment" })).toBe('CREATE OR REPLACE VIEW "APP"."V_ORDERS" AS\nSELECT id FROM orders -- trailing comment\n;');
    expect(buildReplayableObjectSourceSql({ databaseType: "mysql", objectType: "VIEW", schema: "shop", name: "v_orders", source: "SELECT id FROM orders" })).toBe("CREATE OR REPLACE VIEW `shop`.`v_orders` AS\nSELECT id FROM orders;");
    expect(buildReplayableObjectSourceSql({ databaseType: "sqlite", objectType: "VIEW", name: "v_orders", source: "SELECT id FROM orders" })).toBe('CREATE VIEW "v_orders" AS\nSELECT id FROM orders;');
    expect(buildReplayableObjectSourceSql({ databaseType: "postgres", objectType: "FUNCTION", name: "fn_sum", source: "CREATE OR REPLACE FUNCTION public.fn_sum(a int) RETURNS int LANGUAGE sql AS $$ SELECT a $$" })).toBe(
      "CREATE OR REPLACE FUNCTION public.fn_sum(a int) RETURNS int LANGUAGE sql AS $$ SELECT a $$;",
    );
    expect(buildReplayableObjectSourceSql({ databaseType: "opengauss", objectType: "PROCEDURE", name: "p_demo", source: "CREATE OR REPLACE PROCEDURE p_demo() AS BEGIN NULL; END;\n/" })).toBe("CREATE OR REPLACE PROCEDURE p_demo() AS BEGIN NULL; END;");
    expect(buildReplayableObjectSourceSql({ databaseType: "sqlserver", objectType: "PROCEDURE", name: "sp_demo", source: "CREATE PROCEDURE dbo.sp_demo AS SELECT 1\nGO" })).toBe("CREATE PROCEDURE dbo.sp_demo AS SELECT 1\nGO");
    expect(buildReplayableObjectSourceSql({ databaseType: "mysql", objectType: "PROCEDURE", name: "sp_demo", source: "DELIMITER //\nCREATE PROCEDURE sp_demo() BEGIN SELECT 1; END//\nDELIMITER ;" })).toBe("DELIMITER //\nCREATE PROCEDURE sp_demo() BEGIN SELECT 1; END//\nDELIMITER ;");
    expect(buildReplayableObjectSourceSql({ databaseType: "dameng", objectType: "PACKAGE_BODY", source: "   \n  " })).toBe("");
  });
});

describe("saveObjectSourceToLocalFile (#16586)", () => {
  beforeEach(() => {
    mocks.isTauri = false;
    mocks.saveExternalSqlFile.mockReset();
    mocks.exportSavedSqlFileContent.mockReset().mockResolvedValue("saved");
    mocks.getSqlFileDefaultSaveDirectory.mockReset().mockReturnValue("/Users/demo/sql");
  });

  it("writes via Tauri saveExternalSqlFile with connection default directory and trailing newline in desktop mode", async () => {
    mocks.isTauri = true;
    mocks.saveExternalSqlFile.mockResolvedValueOnce({ path: "/Users/demo/sql/PKG_ORDER.body.sql", version: {} });
    const result = await saveObjectSourceToLocalFile({
      connectionId: "dm-ro",
      fileName: "PKG_ORDER.body.sql",
      sql: 'CREATE OR REPLACE PACKAGE BODY "APP"."PKG_ORDER" AS END;\n/',
    });
    expect(result).toBe("saved");
    expect(mocks.getSqlFileDefaultSaveDirectory).toHaveBeenCalledExactlyOnceWith("dm-ro");
    expect(mocks.saveExternalSqlFile).toHaveBeenCalledExactlyOnceWith("PKG_ORDER.body.sql", 'CREATE OR REPLACE PACKAGE BODY "APP"."PKG_ORDER" AS END;\n/\n', "sql", "utf8", "/Users/demo/sql");
  });

  it("returns cancelled when the desktop save dialog is dismissed", async () => {
    mocks.isTauri = true;
    mocks.saveExternalSqlFile.mockResolvedValueOnce(null);
    await expect(saveObjectSourceToLocalFile({ connectionId: "dm-ro", fileName: "PKG_ORDER.sql", sql: "CREATE OR REPLACE PACKAGE p AS END;\n/" })).resolves.toBe("cancelled");
  });

  it("falls back to browser download helper in web runtime", async () => {
    mocks.isTauri = false;
    const result = await saveObjectSourceToLocalFile({
      connectionId: "dm-ro",
      fileName: "PKG_ORDER.body.sql",
      sql: "CREATE OR REPLACE PACKAGE BODY p AS END;\n/",
    });
    expect(result).toBe("saved");
    expect(mocks.saveExternalSqlFile).not.toHaveBeenCalled();
    expect(mocks.exportSavedSqlFileContent).toHaveBeenCalledExactlyOnceWith("CREATE OR REPLACE PACKAGE BODY p AS END;\n/\n", "PKG_ORDER.body.sql");
  });
});
