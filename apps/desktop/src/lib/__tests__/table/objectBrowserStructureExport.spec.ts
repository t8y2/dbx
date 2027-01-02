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

it("lets MySQL accept zero date defaults while the exported table is created", async () => {
  const row = { name: "orders", type: "TABLE", schema: undefined } as const;
  const preferences = { includeDdlStorage: true, separateDdlIndexes: false, compactDdlSql: false, includeDdlSchema: false };
  const exported = (databaseType: "mysql" | "postgres", ddl: string) => {
    getTableDdl.mockResolvedValueOnce(ddl);
    return objectBrowserStructureExport(row, { connectionId: "c", database: "db", databaseType }, preferences);
  };
  const zero = "CREATE TABLE `orders` (\n  `paid` datetime NOT NULL DEFAULT '0000-00-00 00:00:00'\n)";
  const lines = (await exported("mysql", zero)).trimEnd().split("\n");
  expect(lines[0]).toBe("SET @dbx_export_sql_mode = @@SESSION.sql_mode;");
  expect(lines[1]).toContain("',NO_ZERO_DATE,'");
  expect(lines.slice(2, -1).join("\n")).toBe(`${zero};`);
  expect(lines.at(-1)).toBe("SET SESSION sql_mode = @dbx_export_sql_mode;");
  expect(await exported("mysql", zero.replace("0000-00-00", "2000-01-01"))).not.toContain("sql_mode");
  expect(await exported("postgres", zero)).not.toContain("sql_mode");
});
