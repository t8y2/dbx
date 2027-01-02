import { beforeEach, expect, it, vi } from "vitest";
import { buildAiContext } from "../ai";
import type { ConnectionConfig } from "@/types/database";

const api = vi.hoisted(() => ({
  listTables: vi.fn(async () => [{ name: "orders", table_type: "TABLE" }]),
  getColumns: vi.fn(async () => [{ name: "id", data_type: "int" }]),
  listIndexes: vi.fn(async () => []),
  listForeignKeys: vi.fn(async () => []),
  loadDocsAnnotations: vi.fn(async () => null),
}));
vi.mock("@/lib/backend/api", () => api);
const connection = { id: "c", name: "MySQL", db_type: "mysql" } as ConnectionConfig;
const target = { connectionId: "c", database: "db", sql: "SELECT" };
beforeEach(() => vi.clearAllMocks());

it.each([
  [0, 0],
  [0, 1],
  [1, 0],
  [1, 1],
])("honors independent index and foreign key budgets %s/%s", async (maxIndexesPerTable, maxFksPerTable) => {
  const context = await buildAiContext(target, connection, { maxIndexesPerTable, maxFksPerTable });
  expect(context.tables[0].columns[0].name).toBe("id");
  expect(api.listIndexes).toHaveBeenCalledTimes(maxIndexesPerTable);
  expect(api.listForeignKeys).toHaveBeenCalledTimes(maxFksPerTable);
});

it("does not fetch indexes or foreign keys for focused or mentioned tables at zero budget", async () => {
  const context = await buildAiContext({ ...target, tableMeta: { tableName: "users", columns: [], primaryKeys: [] } }, connection, { maxIndexesPerTable: 0, maxFksPerTable: 0, mentionedTables: [{ raw: "orders", table: "orders" }] });
  expect(context.tables.map((t) => t.name)).toEqual(["users", "orders"]);
  expect(api.listIndexes).not.toHaveBeenCalled();
  expect(api.listForeignKeys).not.toHaveBeenCalled();
});
