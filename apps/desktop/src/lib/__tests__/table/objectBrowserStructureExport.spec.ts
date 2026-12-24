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
  const content = await objectBrowserStructureExport({ name: "A", type, schema: "APP" }, { connectionId: "c", database: "db", selectedSchema: "OTHER", catalog: "cat", databaseType }, { includeDdlStorage, separateDdlIndexes: true, compactDdlSql: false });
  expect(getTableDdl).toHaveBeenLastCalledWith("c", "db", "APP", "A", type === "TABLE" ? undefined : type, "cat", portable, ...(type === "TABLE" ? [undefined, true, "APP"] : []));
  if (databaseType === "oracle" && type === "TABLE") expect(content.includes("PCTFREE 11")).toBe(includeDdlStorage);
});
