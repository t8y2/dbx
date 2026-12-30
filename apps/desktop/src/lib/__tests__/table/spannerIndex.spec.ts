import { expect, it, vi } from "vitest";
import { spannerIndexTarget, prepareSpannerIndexSql } from "@/lib/table/spannerIndex";
import type { TreeNode, IndexInfo } from "@/types/database";

const meta: IndexInfo = { name: "ByCustomer", columns: ["customer"], is_unique: true, is_primary: false };
const index: TreeNode = { id: "idx", label: "ByCustomer (customer)", type: "index", connectionId: "cloud", database: "projects/p/instances/i/databases/d", schema: "", tableName: "Orders", meta };
const target = spannerIndexTarget(index)!;

it("accepts table indexes in the blank GoogleSQL schema, excluding protected and special nodes", () => {
  expect(target).toMatchObject({ schema: "", name: "ByCustomer", table: "Orders" });
  for (const delta of [{ is_primary: true }, { constraint_backed: true }, { name: "primary_key" }, { index_type: "SEARCH" }, { index_type: "VECTOR" }]) expect(spannerIndexTarget({ ...index, meta: { ...meta, ...delta } })).toBeUndefined();
  for (const schema of [undefined, index.database]) expect(spannerIndexTarget({ ...index, schema })).toBeUndefined();
  expect(spannerIndexTarget({ ...index, objectScope: "schema" })).toBeUndefined();
});

it("performs a scoped metadata read and returns editable GoogleSQL without executing DDL", async () => {
  const read = vi.fn(async (_sql: string) => ({ rows: [["INDEX", false]] }));
  expect(await prepareSpannerIndexSql(target, "`", "drop", read)).toBe("DROP INDEX `ByCustomer`;");
  expect(read).toHaveBeenCalledExactlyOnceWith("SELECT index_type, spanner_is_managed FROM information_schema.indexes WHERE table_schema = '' AND table_name = 'Orders' AND index_name = 'ByCustomer'");
  expect(await prepareSpannerIndexSql({ ...target, schema: "sales" }, "`", "edit", read)).toContain("ALTER INDEX `sales`.`ByCustomer` ADD STORED COLUMN");
});

it("respects PostgreSQL names and uses INCLUDE", async () => {
  const read = vi.fn(async (_sql: string) => ({ rows: [["INDEX", "NO"]] }));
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
