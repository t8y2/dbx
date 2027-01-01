import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { spannerIndexTarget, prepareSpannerIndexSql } from "@/lib/table/spannerIndex";
import type { TreeNode, IndexInfo } from "@/types/database";

const meta: IndexInfo = { name: "ByCustomer", columns: ["customer"], is_unique: true, is_primary: false };
const index: TreeNode = { id: "idx", label: "ByCustomer (customer)", type: "index", connectionId: "cloud", database: "projects/p/instances/i/databases/d", schema: "", tableName: "Orders", meta };
const target = spannerIndexTarget(index)!;

it("accepts table indexes in the blank GoogleSQL schema, excluding protected and special nodes", () => {
  expect(target).toMatchObject({ schema: "", name: "ByCustomer", table: "Orders" });
  for (const delta of [{ is_primary: true }, { constraint_backed: true }, { name: "primary_key" }, { index_type: "SEARCH" }, { index_type: "VECTOR" }, { index_type: "ScaNN" }]) expect(spannerIndexTarget({ ...index, meta: { ...meta, ...delta } })).toBeUndefined();
  for (const schema of [undefined, index.database]) expect(spannerIndexTarget({ ...index, schema })).toBeUndefined();
  expect(spannerIndexTarget({ ...index, objectScope: "schema" })).toBeUndefined();
});

it("performs a scoped metadata read and returns editable GoogleSQL without executing DDL", async () => {
  const read = vi.fn(async (_sql: string) => ({ rows: [["INDEX", false]] }));
  expect(await prepareSpannerIndexSql(target, "`", "drop", read)).toBe("DROP INDEX `ByCustomer`;");
  expect(read).toHaveBeenCalledOnce();
  const sql = read.mock.calls[0]![0];
  expect(sql).toContain("i.table_schema = '' AND i.table_name = 'Orders' AND i.index_name = 'ByCustomer'");
  expect(sql).toContain("NOT EXISTS");
  expect(sql).not.toContain("information_schema.index_options");
  expect(sql).toContain("FROM information_schema.index_columns AS c");
  expect(sql).toContain("c.table_schema = i.table_schema AND c.table_name = i.table_name AND c.index_name = i.index_name");
  expect(await prepareSpannerIndexSql({ ...target, schema: "sales" }, "`", "edit", read)).toContain("ALTER INDEX `sales`.`ByCustomer` ADD STORED COLUMN");
});

it.each(["INDEX", "LOCAL", "GLOBAL"])("respects PostgreSQL %s names and uses INCLUDE", async (kind) => {
  expect(spannerIndexTarget({ ...index, meta: { ...meta, index_type: kind } })).toEqual(target);
  const read = vi.fn(async (_sql: string) => ({ rows: [[kind, "NO"]] }));
  const pg = { ...target, schema: 'user"data', name: "Jim's Index" };
  expect(await prepareSpannerIndexSql(pg, '"', "drop", read)).toBe('DROP INDEX "user""data"."Jim\'s Index";');
  expect(read.mock.calls[0]?.[0]).toContain("index_name = 'Jim''s Index'");
  expect(await prepareSpannerIndexSql(pg, '"', "edit", read)).toContain("ADD INCLUDE COLUMN");
});

it("declines ambiguous, managed, stale and unsupported indexes", async () => {
  for (const rows of [
    [],
    [["INDEX", true]],
    [["INDEX", "YES"]],
    [["SEARCH", false]],
    [["VECTOR", false]],
    [["LOCAL", false]],
    [["INDEX", null]],
    [
      ["INDEX", "NO"],
      ["INDEX", "NO"],
    ],
  ]) {
    expect(await prepareSpannerIndexSql(target, "`", "drop", async () => ({ rows }))).toBeUndefined();
  }
  const read = vi.fn();
  expect(await prepareSpannerIndexSql(target, undefined, "edit", read)).toBeUndefined();
  expect(await prepareSpannerIndexSql({ ...target, name: "bad`name" }, "`", "drop", read)).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
});

it("declines managed and special PostgreSQL indexes even if driver metadata was incomplete", async () => {
  for (const row of [
    ["GLOBAL", "YES"],
    ["PRIMARY_KEY", "NO"],
    ["ScaNN", "NO"],
    ["SEARCH", "NO"],
    ["INDEX", "YES"],
  ]) {
    expect(await prepareSpannerIndexSql({ ...target, schema: "public" }, '"', "edit", async () => ({ rows: [row] }))).toBeUndefined();
  }
});

it.each(["`", '"'])("executes the metadata query without INDEX_OPTIONS and checks actual key types (%s)", async (quote) => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`ATTACH DATABASE ':memory:' AS information_schema;
  CREATE TABLE information_schema.indexes(table_schema TEXT, table_name TEXT, index_name TEXT, index_type TEXT, spanner_is_managed TEXT);
  CREATE TABLE information_schema.index_columns(table_schema TEXT, table_name TEXT, index_name TEXT, ordinal_position INTEGER, column_ordering TEXT, spanner_type TEXT);
  INSERT INTO information_schema.indexes VALUES ('','Orders','ByCustomer','INDEX','NO');
  INSERT INTO information_schema.index_columns VALUES ('other','Orders','ByCustomer',1,'ASC','TOKENLIST');`);
    const read = async (sql: string) => ({
      rows: db
        .prepare(sql)
        .all()
        .map((row) => [String(row.index_type), String(row.spanner_is_managed)]),
    });
    const prepare = () => prepareSpannerIndexSql(target, quote, "drop", read);
    expect(await prepare()).toBeUndefined();
    const add = db.prepare("INSERT INTO information_schema.index_columns VALUES ('','Orders','ByCustomer',?,?,?)");
    add.run(1, "ASC", "STRING(MAX)");
    add.run(null, null, "ARRAY<FLOAT32>");
    expect(await prepare()).toBe("DROP INDEX " + quote + "ByCustomer" + quote + ";");
    add.run(null, null, "spanner.tokenlist");
    expect(await prepare()).toBeUndefined();
    for (const type of ["TOKENLIST", "ARRAY<FLOAT32>", "real[]", "float8[]", "vector(3)", "", null]) {
      db.exec("DELETE FROM information_schema.index_columns WHERE table_schema = ''");
      add.run(1, "ASC", type);
      expect(await prepare(), String(type)).toBeUndefined();
    }
  } finally {
    db.close();
  }
});
