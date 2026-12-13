import { beforeEach, describe, expect, it, vi } from "vitest";
import { exportOracleObjectDdl, supportsOracleObjectExport } from "@/lib/export/oracleObjectExport";

const mocks = vi.hoisted(() => ({
  getObjectSource: vi.fn(),
  buildOracleObjectExportSql: vi.fn(),
  exportSavedSqlFileContent: vi.fn(),
  ensureConnected: vi.fn(),
  config: { id: "ora-1", name: "Oracle", db_type: "oracle", host: "127.0.0.1", port: 1521, database: "ORCL", username: "APP" },
}));

vi.mock("@/lib/backend/api", () => ({
  getObjectSource: mocks.getObjectSource,
  buildOracleObjectExportSql: mocks.buildOracleObjectExportSql,
}));

vi.mock("@/lib/savedSql/savedSqlExport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/savedSql/savedSqlExport")>();
  return {
    ...actual,
    exportSavedSqlFileContent: mocks.exportSavedSqlFileContent,
  };
});

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    getConfig: () => mocks.config,
    ensureConnected: mocks.ensureConnected,
  }),
}));

describe("oracleObjectExport", () => {
  beforeEach(() => {
    mocks.config = { id: "ora-1", name: "Oracle", db_type: "oracle", host: "127.0.0.1", port: 1521, database: "ORCL", username: "APP" };
    mocks.getObjectSource.mockReset().mockResolvedValue({ source: "TYPE T_ADDR AS OBJECT (CITY VARCHAR2(50))" });
    mocks.buildOracleObjectExportSql.mockReset().mockResolvedValue('CREATE OR REPLACE TYPE "APP".T_ADDR AS OBJECT (CITY VARCHAR2(50));\n/');
    mocks.exportSavedSqlFileContent.mockReset().mockResolvedValue("saved");
    mocks.ensureConnected.mockReset().mockResolvedValue(undefined);
  });

  it("supports TYPE and TYPE_BODY on oracle and oceanbase-oracle", () => {
    for (const dbType of ["oracle", "oceanbase-oracle"] as const) {
      expect(supportsOracleObjectExport(dbType, "TYPE")).toBe(true);
      expect(supportsOracleObjectExport(dbType, "TYPE_BODY")).toBe(true);
    }
    expect(supportsOracleObjectExport("postgres", "TYPE")).toBe(false);
    expect(supportsOracleObjectExport("dameng", "TYPE")).toBe(false);
  });

  it("exports TYPE and TYPE_BODY DDL with .sql and .body.sql filenames", async () => {
    await exportOracleObjectDdl({ connectionId: "ora-1", database: "ORCL", schema: "APP", name: "T_ADDR", objectType: "TYPE" });
    expect(mocks.buildOracleObjectExportSql).toHaveBeenLastCalledWith({
      databaseType: "oracle",
      schema: "APP",
      name: "T_ADDR",
      objectType: "TYPE",
      source: "TYPE T_ADDR AS OBJECT (CITY VARCHAR2(50))",
    });
    expect(mocks.exportSavedSqlFileContent).toHaveBeenLastCalledWith('CREATE OR REPLACE TYPE "APP".T_ADDR AS OBJECT (CITY VARCHAR2(50));\n/\n', "T_ADDR.sql");

    mocks.config = { ...mocks.config, db_type: "oceanbase-oracle" };
    mocks.getObjectSource.mockResolvedValueOnce({ source: "TYPE BODY T_ADDR AS END;" });
    mocks.buildOracleObjectExportSql.mockResolvedValueOnce('CREATE OR REPLACE TYPE BODY "APP".T_ADDR AS END;\n/');
    await exportOracleObjectDdl({ connectionId: "ora-1", database: "ORCL", schema: "APP", name: "T_ADDR", objectType: "TYPE_BODY" });
    expect(mocks.exportSavedSqlFileContent).toHaveBeenLastCalledWith('CREATE OR REPLACE TYPE BODY "APP".T_ADDR AS END;\n/\n', "T_ADDR.body.sql");
  });
});
