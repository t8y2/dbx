import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseType } from "@/types/database";

const api = vi.hoisted(() => ({ executeQuery: vi.fn() }));
vi.mock("@/lib/backend/api", () => api);

import { buildShowCreateDatabaseSql, loadDatabaseDdl, supportsShowCreateDatabase } from "@/lib/database/databaseDdl";

describe("supportsShowCreateDatabase", () => {
  it.each<[string, DatabaseType | undefined, string | null | undefined, boolean]>([
    ["plain MySQL", "mysql", undefined, true],
    ["MySQL with an empty profile", "mysql", "", true],
    ["MySQL profile", "mysql", "mysql", true],
    ["MariaDB profile", "mysql", "mariadb", true],
    ["TiDB profile", "mysql", "tidb", true],
    ["OceanBase MySQL mode", "mysql", "oceanbase", true],
    ["Doris profile", "mysql", "doris", true],
    ["SelectDB profile", "mysql", "selectdb", true],
    ["StarRocks profile", "mysql", "starrocks", true],
    ["GoldenDB profile", "mysql", "goldendb", true],
    ["profile names are case-insensitive", "mysql", " MariaDB ", true],
    ["Doris effective type", "doris", undefined, true],
    ["StarRocks effective type", "starrocks", undefined, true],
    ["GoldenDB type", "goldendb", undefined, true],
    ["Manticore Search over the MySQL protocol", "mysql", "manticoresearch", false],
    ["Dolt", "mysql", "dolt", false],
    ["OceanBase Oracle mode", "mysql", "oceanbase-oracle", false],
    ["unknown custom profile", "mysql", "custom_mysql", false],
    ["PostgreSQL", "postgres", undefined, false],
    ["SQLite", "sqlite", undefined, false],
    ["no connection", undefined, undefined, false],
  ])("%s", (_name, databaseType, driverProfile, expected) => {
    expect(supportsShowCreateDatabase(databaseType, driverProfile)).toBe(expected);
  });
});

describe("buildShowCreateDatabaseSql", () => {
  it("builds the statement and escapes backticks in the name", () => {
    expect(buildShowCreateDatabaseSql("mysql", "shop")).toBe("SHOW CREATE DATABASE `shop`;");
    expect(buildShowCreateDatabaseSql("starrocks", "we`ird")).toBe("SHOW CREATE DATABASE `we``ird`;");
  });

  it("returns null where the engine is not supported", () => {
    expect(buildShowCreateDatabaseSql("postgres", "shop")).toBeNull();
    expect(buildShowCreateDatabaseSql("mysql", "shop", "manticoresearch")).toBeNull();
  });
});

describe("loadDatabaseDdl", () => {
  beforeEach(() => api.executeQuery.mockReset());

  const target = { connectionId: "c1", database: "shop", catalog: "internal", schema: undefined, databaseType: "mysql" as DatabaseType };

  it("runs the statement against the database and returns the CREATE column", async () => {
    api.executeQuery.mockResolvedValue({ columns: ["Database", "Create Database"], rows: [["shop", "CREATE DATABASE `shop` /*!40100 DEFAULT CHARACTER SET utf8mb4 */"]] });
    await expect(loadDatabaseDdl(target)).resolves.toBe("CREATE DATABASE `shop` /*!40100 DEFAULT CHARACTER SET utf8mb4 */;");
    expect(api.executeQuery).toHaveBeenCalledWith("c1", "shop", "SHOW CREATE DATABASE `shop`", undefined, undefined, { catalog: "internal", maxRows: 10 });
  });

  it("falls back to the last column when the column is not named as expected", async () => {
    api.executeQuery.mockResolvedValue({ columns: ["db", "ddl"], rows: [["shop", "CREATE DATABASE shop;"]] });
    await expect(loadDatabaseDdl(target)).resolves.toBe("CREATE DATABASE shop;");
  });

  it("fails clearly for an unsupported engine, an empty result or an empty statement", async () => {
    await expect(loadDatabaseDdl({ ...target, databaseType: "postgres" })).rejects.toThrow("not available");
    expect(api.executeQuery).not.toHaveBeenCalled();

    api.executeQuery.mockResolvedValue({ columns: ["Database", "Create Database"], rows: [] });
    await expect(loadDatabaseDdl(target)).rejects.toThrow("no CREATE DATABASE");

    api.executeQuery.mockResolvedValue({ columns: ["Database", "Create Database"], rows: [["shop", "  "]] });
    await expect(loadDatabaseDdl(target)).rejects.toThrow("no CREATE DATABASE");
  });
});
