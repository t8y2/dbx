import { expect, it, vi } from "vitest";
import { buildMysqlIndexPasteSql, copiedMysqlIndex } from "@/lib/sidebar/mysqlIndexClipboard";
import type { ConnectionConfig, IndexInfo, TreeNode } from "@/types/database";

const api = vi.hoisted(() => ({ executeQuery: vi.fn(), listIndexes: vi.fn(), getColumns: vi.fn(), buildTableStructureChangeSql: vi.fn() }));
vi.mock("@/lib/backend/api", () => api);

const config = (id: string): ConnectionConfig => ({ id, name: id, db_type: "mysql", driver_profile: "mysql", port: 3306, username: "", password: "", host: "localhost", database_info: { productVersion: "8.0.46" } });
const index: IndexInfo = {
  name: "ix_order",
  columns: ["tenant_id", "created_at"],
  is_primary: false,
  is_unique: false,
  index_type: "BTREE",
  key_metadata_complete: true,
  visibility: "VISIBLE",
  key_directions: ["ASC", "DESC"],
  key_is_expression: [false, false],
};
const source: TreeNode = { id: "src", label: "ix_order (tenant_id, created_at DESC)", type: "index", connectionId: "a", database: "shop", tableName: "orders", meta: index };
const target: TreeNode = { id: "dst", label: "Sales Orders", type: "table", connectionId: "b", database: "shop" };
const unavailable = "unsupported";

function setup() {
  vi.resetAllMocks();
  api.listIndexes.mockImplementation(async (connectionId, database) => (connectionId === "a" && database === "shop" ? [index] : []));
  api.getColumns.mockResolvedValue(index.columns.map((name) => ({ name })));
  api.executeQuery.mockResolvedValue({ rows: [["InnoDB"]] });
  api.buildTableStructureChangeSql.mockResolvedValue({ statements: ["CREATE INDEX `ix_order` USING BTREE ON `Sales Orders` (`tenant_id`, `created_at` DESC);"], warnings: [], mysqlIndexOrderContract: 1 });
  return copiedMysqlIndex(source, config("a"))!;
}

it("rejects expressions, partial metadata, primary indexes and non-native connections", () => {
  for (const meta of [{ is_primary: true }, { key_metadata_complete: false }, { key_is_expression: [true, false] }, { visibility: "INVISIBLE" }]) {
    expect(copiedMysqlIndex({ ...source, meta: { ...index, ...meta } }, config("a"))).toBeNull();
  }
  expect(copiedMysqlIndex(source, { ...config("a"), driver_profile: "mariadb" })).toBeNull();
});

it.each([
  ["b", "shop"],
  ["a", "archive`2027"],
])("targets %s / %s without executing DDL", async (id, database) => {
  const clipboard = setup();
  const sql = await buildMysqlIndexPasteSql(clipboard, { ...target, connectionId: id, database }, config(id), unavailable);
  expect(sql).toContain("ON `" + database.replaceAll("`", "``") + "`.`Sales Orders` (`tenant_id`, `created_at` DESC)");
  expect(api.executeQuery).toHaveBeenCalledOnce();
  expect(api.executeQuery.mock.calls[0][2]).toMatch(/^SELECT ENGINE/);
  expect(api.buildTableStructureChangeSql.mock.calls[0][0].indexes).toMatchObject([{ keyDirections: ["ASC", "DESC"], columns: index.columns }]);
});

it("uses the target column spelling in source key order without changing the clipboard", async () => {
  const clipboard = setup();
  api.getColumns.mockResolvedValue([{ name: "Created_At" }, { name: "other" }, { name: "TENANT_ID" }]);
  api.buildTableStructureChangeSql.mockResolvedValue({ statements: ["CREATE INDEX `ix_order` USING BTREE ON `Sales Orders` (`TENANT_ID`, `Created_At` DESC);"], warnings: [], mysqlIndexOrderContract: 1 });
  const sql = await buildMysqlIndexPasteSql(clipboard, target, config("b"), unavailable);
  expect(api.buildTableStructureChangeSql.mock.calls[0][0].indexes).toMatchObject([{ columns: ["TENANT_ID", "Created_At"], keyDirections: ["ASC", "DESC"] }]);
  expect(sql).toContain("(`TENANT_ID`, `Created_At` DESC)");
  expect(clipboard.index.columns).toEqual(["tenant_id", "created_at"]);
});

it("rejects ambiguous target columns even when one spelling matches exactly", async () => {
  const clipboard = setup();
  api.getColumns.mockResolvedValue([{ name: "tenant_id" }, { name: "TENANT_ID" }, { name: "created_at" }]);
  await expect(buildMysqlIndexPasteSql(clipboard, target, config("b"), unavailable)).rejects.toThrow(unavailable);
  expect(api.buildTableStructureChangeSql).not.toHaveBeenCalled();
});

it("rejects keys that resolve to the same target column", async () => {
  const clipboard = setup();
  clipboard.index.columns = ["tenant_id", "TENANT_ID"];
  api.listIndexes.mockResolvedValueOnce([clipboard.index]);
  api.getColumns.mockResolvedValue([{ name: "tenant_id" }]);
  await expect(buildMysqlIndexPasteSql(clipboard, target, config("b"), unavailable)).rejects.toThrow(unavailable);
  expect(api.buildTableStructureChangeSql).not.toHaveBeenCalled();
});

it("fails before generating SQL for a stale source, a name conflict or a missing target column", async () => {
  const clipboard = setup();
  const paste = () => buildMysqlIndexPasteSql(clipboard, target, config("b"), unavailable);
  api.listIndexes.mockResolvedValueOnce([{ ...index, is_unique: true }]);
  await expect(paste()).rejects.toThrow();
  api.listIndexes.mockResolvedValueOnce([index]).mockResolvedValueOnce([{ ...index, name: "IX_ORDER" }]);
  await expect(paste()).rejects.toThrow();
  api.getColumns.mockResolvedValue([]);
  await expect(paste()).rejects.toThrow();
  expect(api.buildTableStructureChangeSql).not.toHaveBeenCalled();
});

it("does not touch a read-only or incompatible target, and blocks a legacy SQL provider", async () => {
  const clipboard = setup();
  for (const extra of [{ read_only: true }, { driver_profile: "oceanbase" }]) {
    await expect(buildMysqlIndexPasteSql(clipboard, target, { ...config("b"), ...extra }, unavailable)).rejects.toThrow();
  }
  expect(api.listIndexes).not.toHaveBeenCalled();
  api.buildTableStructureChangeSql.mockResolvedValue({ statements: ["invalid"], warnings: [] });
  await expect(buildMysqlIndexPasteSql(clipboard, target, config("b"), unavailable)).rejects.toThrow();
});
