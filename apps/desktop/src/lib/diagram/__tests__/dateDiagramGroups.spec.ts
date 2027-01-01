import { expect, it } from "vitest";
import type { DiagramTable } from "../erDiagram";
import { canFoldDateDiagram, dateDiagramGroups, dateDiagramRows } from "../dateDiagramGroups";

function row(name: string, type = "INT"): DiagramTable {
  return { name, columns: [{ name: "id", data_type: type, is_nullable: false, column_default: null, extra: null, is_primary_key: true, resolved_table: name }], foreignKeys: [] };
}

it("collapses only matching layouts and restores every real row without mutating the source", () => {
  const tables = [row("t_202401"), row("t_202402"), row("t_202413"), row("unrelated")];
  const groups = dateDiagramGroups(tables, [], new Set());
  expect(dateDiagramRows(tables, groups, new Set(["t_yyyymm"]))).toEqual([tables[0], tables[2], tables[3]]);
  expect(dateDiagramRows(tables, groups, new Set())).toBe(tables);
  expect(tables).toHaveLength(4);
  expect(dateDiagramGroups([...tables, row("t_202403", "TEXT")], [], new Set()).size).toBe(0);
});

it("keeps participants in edges, layers, pending edits, drafts and incomplete tables visible", () => {
  const a = row("t_202401"),
    b = row("t_202402");
  expect(dateDiagramGroups([a, b], [{ sourceTable: a.name, targetTable: "other" }], new Set()).size).toBe(0);
  expect(dateDiagramGroups([a, b], [], new Set([a.name])).size).toBe(0);
  for (const override of [{ origin: "draft" as const }, { pendingColumnNames: ["id"] }, { columns: [] }, { schema: "other" }]) expect(dateDiagramGroups([a, { ...b, ...override }], [], new Set()).size).toBe(0);
});

it("never hides ambiguous names or either endpoint of an incoming relationship", () => {
  const tables = ["t_202401", "t_202401", "t_202402", "t_202403", "t_202404", "orders"].map((name) => row(name));
  const groups = dateDiagramGroups(tables, [{ sourceTable: "orders", targetTable: "t_202404" }], new Set());
  expect(groups.get("t_yyyymm")).toEqual(["t_202402", "t_202403"]);
  expect(dateDiagramRows(tables, groups, new Set(["t_yyyymm"]))).toEqual(tables.filter((table) => table.name !== "t_202403"));
  expect(dateDiagramGroups(tables.slice(0, 2), [], new Set()).size).toBe(0);
});

it("does not hide different indexed layouts behind the same date prefix", () => {
  const indexed: DiagramTable = { ...row("t_202402"), indexes: [{ name: "uq", columns: ["id"], is_unique: true, is_primary: false }] };
  expect(dateDiagramGroups([row("t_202401"), indexed], [], new Set()).size).toBe(0);
});

it("only offers folding in full, single-schema MySQL table view", () => {
  const full = { databaseType: "mysql", mode: "table", multiSchema: false, search: "", scope: "full" } as const;
  expect(canFoldDateDiagram(full)).toBe(true);
  for (const other of [{ mode: "engineering" as const }, { multiSchema: true }, { scope: "focused" as const }, { databaseType: "postgres" }, { search: "log" }]) {
    expect(canFoldDateDiagram({ ...full, ...other })).toBe(false);
  }
});
