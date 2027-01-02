import { expect, it, vi } from "vitest";
import { objectBrowserStructureExport } from "@/lib/table/objectBrowserStructureExport";

const getTableDdl = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backend/api", () => ({ getTableDdl }));

it.each([
  ["oracle", "TABLE", true, false],
  ["oracle", "TABLE", false, true],
  ["oracle", "VIEW", true, true],
  ["oracle", "MATERIALIZED_VIEW", true, true],
  ["oceanbase-oracle", "TABLE", true, true],
] as const)("object browser exports %s %s with storage=%s and portable=%s", async (databaseType, type, includeDdlStorage, portable) => {
  getTableDdl.mockResolvedValueOnce("CREATE TABLE A(id NUMBER) PCTFREE 11;");
  const content = await objectBrowserStructureExport({ name: "A", type, schema: "APP" }, { connectionId: "c", database: "db", selectedSchema: "OTHER", catalog: "cat", databaseType }, { includeDdlStorage, separateDdlIndexes: true, compactDdlSql: false, includeDdlSchema: true });
  expect(getTableDdl).toHaveBeenLastCalledWith("c", "db", "APP", "A", type === "TABLE" ? undefined : type, "cat", portable, ...(type === "TABLE" ? [undefined, true, "APP"] : []));
  expect(content).toContain('CREATE TABLE "APP".A');
  if (databaseType === "oracle" && type === "TABLE") expect(content.includes("PCTFREE 11")).toBe(includeDdlStorage);
});

it.each(["oracle", "oceanbase-oracle"] as const)("aligns non-compact %s table exports without changing index or comment SQL", async (databaseType) => {
  const suffix = "CREATE INDEX IX ON A(ID);\nCOMMENT ON TABLE A IS 'a  b';";
  const ddl = "CREATE TABLE A (ID NUMBER(12,0),\n  FULL_NAME VARCHAR2(64));\n" + suffix;
  const row = { name: "A", type: "TABLE", schema: "APP" } as const;
  const context = { connectionId: "c", database: "db", databaseType };
  const preferences = { includeDdlStorage: true, separateDdlIndexes: true, compactDdlSql: false, includeDdlSchema: false };
  getTableDdl.mockResolvedValueOnce(ddl);
  const content = await objectBrowserStructureExport(row, context, preferences);
  expect(content).toBe("CREATE TABLE A (\n  ID         NUMBER(12,0),\n  FULL_NAME  VARCHAR2(64)\n);\n" + suffix + "\n");
  getTableDdl.mockResolvedValueOnce(ddl);
  const qualified = await objectBrowserStructureExport(row, context, { ...preferences, includeDdlSchema: true });
  expect(qualified).toBe('CREATE TABLE "APP".A (\n  ID         NUMBER(12,0),\n  FULL_NAME  VARCHAR2(64)\n);\nCREATE INDEX "APP".IX ON "APP".A(ID);\nCOMMENT ON TABLE "APP".A IS \'a  b\';\n');
});

it.each([true, false])("exports the Oracle heap default according to includeDdlStorage=%s without stripping index options", async (includeDdlStorage) => {
  const index = "CREATE INDEX IX ON A(ID) NOCOMPRESS;";
  getTableDdl.mockResolvedValueOnce("CREATE TABLE A (ID NUMBER) PCTFREE 10 NOCOMPRESS PARTITION BY HASH(ID) PARTITIONS 4;\n" + index);
  const content = await objectBrowserStructureExport({ name: "A", type: "TABLE", schema: "APP" }, { connectionId: "c", database: "db", databaseType: "oracle" }, { includeDdlStorage, separateDdlIndexes: true, compactDdlSql: false, includeDdlSchema: false });
  expect(content).toContain(includeDdlStorage ? ") PCTFREE 10 NOCOMPRESS PARTITION BY HASH(ID)" : ") PARTITION BY HASH(ID)");
  expect(content).toContain(index);
});
