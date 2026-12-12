import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseDdlConnection } from "@/lib/database/databaseDdl";

const api = vi.hoisted(() => ({ executeQuery: vi.fn() }));
vi.mock("@/lib/backend/api", () => api);

import { buildShowCreateDatabaseSql, loadDatabaseDdl, supportsShowCreateDatabase } from "@/lib/database/databaseDdl";

describe("supportsShowCreateDatabase", () => {
  const connection = (db_type: string, driver_profile?: string) => ({ db_type, driver_profile }) as DatabaseDdlConnection;

  it.each([
    ["plain MySQL", connection("mysql")],
    ["MySQL with an empty profile", connection("mysql", "")],
    ["MySQL profile, any case", connection("mysql", " MySQL ")],
  ])("offers it for %s", (_name, value) => {
    expect(supportsShowCreateDatabase(value)).toBe(true);
  });

  it.each([
    ["MariaDB", connection("mysql", "mariadb")],
    ["TiDB", connection("mysql", "tidb")],
    ["OceanBase", connection("mysql", "oceanbase")],
    ["Doris profile", connection("mysql", "doris")],
    ["StarRocks profile", connection("mysql", "starrocks")],
    ["Manticore Search", connection("mysql", "manticoresearch")],
    ["Doris", connection("doris")],
    ["StarRocks", connection("starrocks")],
    ["GoldenDB", connection("goldendb")],
    ["GBase without a profile", connection("gbase")],
    ["JDBC", connection("jdbc")],
    ["PostgreSQL", connection("postgres")],
    ["no connection", undefined],
  ])("hides it for %s", (_name, value) => {
    expect(supportsShowCreateDatabase(value)).toBe(false);
  });
});

describe("buildShowCreateDatabaseSql", () => {
  it("builds the statement and escapes backticks in the name", () => {
    expect(buildShowCreateDatabaseSql("shop")).toBe("SHOW CREATE DATABASE `shop`;");
    expect(buildShowCreateDatabaseSql("we`ird")).toBe("SHOW CREATE DATABASE `we``ird`;");
  });
});

describe("loadDatabaseDdl", () => {
  beforeEach(() => api.executeQuery.mockReset());

  const target = { connectionId: "c1", database: "shop", catalog: "def", schema: undefined, connection: { db_type: "mysql" } as DatabaseDdlConnection };

  it("runs the statement against the database and returns the CREATE column", async () => {
    api.executeQuery.mockResolvedValue({ columns: ["Database", "Create Database"], rows: [["shop", "CREATE DATABASE `shop` /*!40100 DEFAULT CHARACTER SET utf8mb4 */"]] });
    await expect(loadDatabaseDdl(target)).resolves.toBe("CREATE DATABASE `shop` /*!40100 DEFAULT CHARACTER SET utf8mb4 */;");
    expect(api.executeQuery).toHaveBeenCalledWith("c1", "shop", "SHOW CREATE DATABASE `shop`", undefined, undefined, { catalog: "def", maxRows: 10 });
  });

  it("falls back to the last column when the column is not named as expected", async () => {
    api.executeQuery.mockResolvedValue({ columns: ["db", "ddl"], rows: [["shop", "CREATE DATABASE shop;"]] });
    await expect(loadDatabaseDdl(target)).resolves.toBe("CREATE DATABASE shop;");
  });

  it("fails clearly for an unsupported engine, an empty result or an empty statement", async () => {
    await expect(loadDatabaseDdl({ ...target, connection: { db_type: "postgres" } })).rejects.toThrow("not available");
    expect(api.executeQuery).not.toHaveBeenCalled();

    api.executeQuery.mockResolvedValue({ columns: ["Database", "Create Database"], rows: [] });
    await expect(loadDatabaseDdl(target)).rejects.toThrow("no CREATE DATABASE");

    api.executeQuery.mockResolvedValue({ columns: ["Database", "Create Database"], rows: [["shop", "  "]] });
    await expect(loadDatabaseDdl(target)).rejects.toThrow("no CREATE DATABASE");
  });
});
