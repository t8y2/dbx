import { expect, it } from "vitest";
import type { DataTabTableMeta } from "@/lib/table/tableDataTabMeta";
import { mysqlKeyDeleteDraft } from "../mysqlKeyDeleteDraft";

const meta: DataTabTableMeta = { database: "orders`test", tableName: "line.items", tableType: "BASE TABLE", primaryKeys: ["uid"], columns: [{ name: "uid", is_primary_key: true, data_type: "BIGINT UNSIGNED", is_nullable: false, extra: null, column_default: null }] };
const result = { columns: ["uid", "note"], rows: [[1, "demo"]], execution_time_ms: 0, affected_rows: 0 };

it("quotes the exact table and never expands a primary-key equality to the whole table", () => {
  expect(mysqlKeyDeleteDraft(meta, result, "uid=1")?.sql).toBe("DELETE FROM `orders``test`.`line.items` WHERE `uid` = 1 LIMIT 1;");
});

it("checks every integer key without rounding BIGINT strings or relying on page order", () => {
  const rows = [["9007199254740993"], [1]];
  expect(mysqlKeyDeleteDraft(meta, { ...result, rows }, "(`uid` IN (1, 9007199254740993))")?.sql).toContain("WHERE `uid` IN (1, 9007199254740993) LIMIT 2;");
  expect(mysqlKeyDeleteDraft(meta, { ...result, rows: [[9007199254740992]] }, "uid=9007199254740992")).toBeUndefined();
});

it.each(["", "1=1", "uid=uid", "uid=1 OR 1=1", "uid=1; SELECT 1", "uid=1/*x*/", "uid=1 -- text", "uid=1 #comment", "uid=1;", "uid>0", "uid IS NOT NULL", "uid IN (1,2)", "uid IN (1,1)", "uid IN (SELECT 1)", "uid='1'", "uid=1.0", "uid=-1", "uid=2", "note=1", "uid LIKE '1'"])(
  "refuses unsafe or unmatched filters %s",
  (where) => {
    expect(mysqlKeyDeleteDraft(meta, result, where)).toBeUndefined();
  },
);

it("requires a single real primary key, unambiguous columns and a complete result", () => {
  for (const patch of [
    { tableType: "VIEW" },
    { database: " " },
    { tableName: " " },
    { primaryKeys: ["uid", "note"] },
    { virtualPrimaryKeys: ["uid"] },
    { physicalPrimaryKeys: [] },
    { schema: "other" },
    { catalog: "other" },
    { columns: [{ ...meta.columns[0]!, is_primary_key: false }] },
    { columns: [{ ...meta.columns[0]!, data_type: "VARCHAR" }] },
  ]) {
    expect(mysqlKeyDeleteDraft({ ...meta, ...patch }, result, "uid=1")).toBeUndefined();
  }
  for (const patch of [{ truncated: true }, { columns: ["uid", "uid"] }, { rows: [] }, { rows: [[1], [1]] }, { rows: [[null]] }]) {
    expect(mysqlKeyDeleteDraft(meta, { ...result, ...patch }, "uid=1")).toBeUndefined();
  }
});
