import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/backend/api", () => ({
  readExternalSqlFileSnapshot: vi.fn(),
  parseSchemaDiffSqlFile: vi.fn(),
}));

import * as api from "@/lib/backend/api";
import { forgetSchemaDiffSqlFile, isSchemaDiffSqlFileTarget, loadSchemaDiffSqlFileSnapshot, rememberSchemaDiffSqlFileContents } from "../../schema/schemaDiffSqlFileSource";

const usedPaths: string[] = [];

function testPath(name: string): string {
  const path = `/tmp/dbx-schema-file-${name}-${usedPaths.length}.sql`;
  usedPaths.push(path);
  return path;
}

function mockParse(): void {
  vi.mocked(api.parseSchemaDiffSqlFile).mockResolvedValue({ tables: [{ name: "orders" }], details: [], functions: [], warnings: [] } as never);
}

afterEach(() => {
  for (const path of usedPaths.splice(0)) forgetSchemaDiffSqlFile(path);
  vi.clearAllMocks();
});

describe("schema diff SQL file source", () => {
  it("accepts only MySQL-family targets", () => {
    for (const dbType of ["mysql", "mariadb", "tidb", "oceanbase", "tdsql", "polardb", "greatsql", "custom_mysql", "goldendb", "dolt"]) {
      expect(isSchemaDiffSqlFileTarget(dbType)).toBe(true);
    }
    for (const dbType of ["postgres", "oracle", "sqlite", "sqlserver", "jdbc", "", undefined]) {
      expect(isSchemaDiffSqlFileTarget(dbType)).toBe(false);
    }
  });

  it("reads and parses a dump once until the caller asks for a refresh", async () => {
    vi.mocked(api.readExternalSqlFileSnapshot).mockResolvedValue({ content: "CREATE TABLE orders (id int);", encoding: "utf-8" } as never);
    mockParse();
    const path = testPath("cache");

    await loadSchemaDiffSqlFileSnapshot(path, "shop");
    await loadSchemaDiffSqlFileSnapshot(path, "shop");
    expect(api.readExternalSqlFileSnapshot).toHaveBeenCalledTimes(1);
    expect(api.parseSchemaDiffSqlFile).toHaveBeenCalledTimes(1);

    await loadSchemaDiffSqlFileSnapshot(path, "shop", { refresh: true });
    expect(api.readExternalSqlFileSnapshot).toHaveBeenCalledTimes(2);
    expect(api.parseSchemaDiffSqlFile).toHaveBeenCalledTimes(2);
    expect(api.parseSchemaDiffSqlFile).toHaveBeenLastCalledWith("CREATE TABLE orders (id int);", "shop", "mysql");
  });

  it("re-parses freshly picked contents and drops the cached snapshot", async () => {
    vi.mocked(api.readExternalSqlFileSnapshot).mockResolvedValue({ content: "CREATE TABLE orders (id int);" } as never);
    mockParse();
    const path = testPath("remember");

    await loadSchemaDiffSqlFileSnapshot(path, "shop");
    await loadSchemaDiffSqlFileSnapshot(path, "shop");
    expect(api.parseSchemaDiffSqlFile).toHaveBeenCalledTimes(1);

    // Picking the file again replaces the cached text without another disk read.
    rememberSchemaDiffSqlFileContents(path, "CREATE TABLE orders (id int, note varchar(10));");
    await loadSchemaDiffSqlFileSnapshot(path, "shop");
    expect(api.readExternalSqlFileSnapshot).toHaveBeenCalledTimes(1);
    expect(api.parseSchemaDiffSqlFile).toHaveBeenCalledTimes(2);
    expect(api.parseSchemaDiffSqlFile).toHaveBeenLastCalledWith("CREATE TABLE orders (id int, note varchar(10));", "shop", "mysql");

    // A comparison started later must still see a newer dump on disk.
    await loadSchemaDiffSqlFileSnapshot(path, "shop", { refresh: true });
    expect(api.readExternalSqlFileSnapshot).toHaveBeenCalledTimes(2);
  });
});
