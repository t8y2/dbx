import { describe, expect, it } from "vitest";
import type { ColumnInfo, IndexInfo } from "@/types/database";
import type { EditableStructureColumn, EditableStructureIndex } from "@/lib/table/tableStructureEditorSql";
import { adoptPrimaryKeyOrderOnBaselineChange, mapPrimaryKeyColumnIds, movePrimaryKeyOrderId, orderedPrimaryKeyColumns, originalPrimaryKeyOrderIds, primaryKeyOrderChanged, reconcilePrimaryKeyOrderIds, sameColumnIdList } from "@/lib/table/tableStructurePrimaryKeyOrder";

function column(id: string, name: string, overrides: Partial<EditableStructureColumn> = {}): EditableStructureColumn {
  const original: ColumnInfo | undefined =
    overrides.original !== undefined
      ? overrides.original
      : overrides.originalPosition !== undefined
        ? {
            name,
            data_type: "bigint",
            is_nullable: false,
            column_default: null,
            is_primary_key: overrides.isPrimaryKey ?? false,
            extra: null,
          }
        : undefined;
  return {
    id,
    name,
    dataType: "bigint",
    isNullable: false,
    defaultValue: "",
    comment: "",
    isPrimaryKey: false,
    extra: {},
    markedForDrop: false,
    ...overrides,
    original,
  };
}

function originalColumn(name: string, isPrimaryKey: boolean): ColumnInfo {
  return {
    name,
    data_type: "bigint",
    is_nullable: false,
    column_default: null,
    is_primary_key: isPrimaryKey,
    extra: null,
  };
}

function primaryIndex(name: string, columns: string[], isPrimary = true): EditableStructureIndex {
  const original: IndexInfo = {
    name,
    columns,
    is_unique: true,
    is_primary: isPrimary,
  };
  return {
    id: `index-${name}`,
    name,
    columns,
    isUnique: true,
    isPrimary,
    filter: "",
    indexType: "BTREE",
    includedColumns: [],
    comment: "",
    original,
    markedForDrop: false,
  };
}

describe("tableStructurePrimaryKeyOrder", () => {
  it("keeps the order in which new key columns were toggled and appends later members", () => {
    const columns = [column("a", "a"), column("b", "b")];
    columns[1]!.isPrimaryKey = true;
    const first = reconcilePrimaryKeyOrderIds(columns, []);
    expect(first).toEqual(["b"]);
    columns[0]!.isPrimaryKey = true;
    const second = reconcilePrimaryKeyOrderIds(columns, first);
    expect(second).toEqual(["b", "a"]);
    expect(orderedPrimaryKeyColumns(columns, second).map((item) => item.name)).toEqual(["b", "a"]);
  });

  it("drops non-members and duplicates while preserving the explicit order", () => {
    const columns = [column("a", "a", { isPrimaryKey: true }), column("b", "b", { isPrimaryKey: true }), column("c", "c")];
    expect(reconcilePrimaryKeyOrderIds(columns, ["b", "c", "b", "a"])).toEqual(["b", "a"]);
  });

  it("moves key members up and down only inside the list bounds", () => {
    expect(movePrimaryKeyOrderId(["a", "b", "c"], "c", -1)).toEqual(["a", "c", "b"]);
    expect(movePrimaryKeyOrderId(["a", "b", "c"], "a", 1)).toEqual(["b", "a", "c"]);
    expect(movePrimaryKeyOrderId(["a", "b"], "a", -1)).toBeNull();
    expect(movePrimaryKeyOrderId(["a", "b"], "b", 1)).toBeNull();
    expect(movePrimaryKeyOrderId(["a", "b"], "missing", 1)).toBeNull();
    expect(sameColumnIdList(["a", "b"], ["b", "a"])).toBe(false);
  });

  it("reads the persisted key order from the PRIMARY index instead of table column order", () => {
    const columns = [column("a", "a", { isPrimaryKey: true, originalPosition: 0, original: originalColumn("a", true) }), column("b", "b", { isPrimaryKey: true, originalPosition: 1, original: originalColumn("b", true) })];
    const indexes = [primaryIndex("PRIMARY", ["b", "a"])];
    expect(originalPrimaryKeyOrderIds(columns, indexes)).toEqual(["b", "a"]);
    expect(primaryKeyOrderChanged(columns, ["a", "b"], indexes)).toBe(true);
    expect(primaryKeyOrderChanged(columns, ["b", "a"], indexes)).toBe(false);
  });

  it("matches the PRIMARY index columns case-insensitively against persisted column names", () => {
    const columns = [column("a", "A", { isPrimaryKey: true, original: originalColumn("A", true) }), column("b", "b", { isPrimaryKey: true, original: originalColumn("b", true) })];
    expect(originalPrimaryKeyOrderIds(columns, [primaryIndex(" PRIMARY ", ["b", "a"])])).toEqual(["b", "a"]);
  });

  it("falls back to original positions when no usable PRIMARY index is present", () => {
    const columns = [column("b", "b", { isPrimaryKey: true, originalPosition: 1, original: originalColumn("b", true) }), column("a", "a", { isPrimaryKey: true, originalPosition: 0, original: originalColumn("a", true) })];
    expect(originalPrimaryKeyOrderIds(columns, [])).toEqual(["a", "b"]);
    // A partial map (e.g. prefix-length key) must not invent a key order.
    expect(originalPrimaryKeyOrderIds(columns, [primaryIndex("PRIMARY", ["b"])])).toEqual(["a", "b"]);
    // Non-primary indexes are ignored.
    expect(originalPrimaryKeyOrderIds(columns, [primaryIndex("idx_b", ["b", "a"], false)])).toEqual(["a", "b"]);
  });

  it("keeps a rename of a key column in place instead of treating it as a reorder", () => {
    const columns = [column("a", "a_renamed", { isPrimaryKey: true, original: originalColumn("a", true) }), column("b", "b", { isPrimaryKey: true, original: originalColumn("b", true) })];
    const indexes = [primaryIndex("PRIMARY", ["a", "b"])];
    expect(originalPrimaryKeyOrderIds(columns, indexes)).toEqual(["a", "b"]);
    expect(primaryKeyOrderChanged(columns, ["a", "b"], indexes)).toBe(false);
  });

  it("merges membership-only edits onto the real key order when PRIMARY metadata arrives late", () => {
    const columns = [column("a", "a", { isPrimaryKey: true }), column("b", "b", { isPrimaryKey: true }), column("c", "c", { isPrimaryKey: true })];
    // The fallback baseline was the table order (a, b); adding c must not keep
    // (a, b, c) once the real persisted order (b, a) is known.
    expect(adoptPrimaryKeyOrderOnBaselineChange(columns, ["a", "b", "c"], ["a", "b"], ["b", "a"])).toEqual(["b", "a", "c"]);
  });

  it("keeps an explicit user reorder when the persisted baseline arrives late", () => {
    const columns = [column("a", "a", { isPrimaryKey: true }), column("b", "b", { isPrimaryKey: true }), column("c", "c", { isPrimaryKey: true })];
    expect(adoptPrimaryKeyOrderOnBaselineChange(columns, ["b", "a", "c"], ["a", "b"], ["a", "b"])).toEqual(["b", "a", "c"]);
  });

  it("keeps added members at the positions the user moved them to when the baseline changes", () => {
    const columns = [column("a", "a", { isPrimaryKey: true }), column("b", "b", { isPrimaryKey: true }), column("c", "c", { isPrimaryKey: true })];
    // c was moved to the front before the real baseline (b, a) arrived.
    expect(adoptPrimaryKeyOrderOnBaselineChange(columns, ["c", "a", "b"], ["a", "b"], ["b", "a"])).toEqual(["c", "b", "a"]);
    // c sits between the original members.
    expect(adoptPrimaryKeyOrderOnBaselineChange(columns, ["a", "c", "b"], ["a", "b"], ["b", "a"])).toEqual(["b", "c", "a"]);
    // Moving both an added member and an original member keeps the explicit order verbatim.
    expect(adoptPrimaryKeyOrderOnBaselineChange(columns, ["c", "b", "a"], ["a", "b"], ["b", "a"])).toEqual(["c", "b", "a"]);
  });

  it("rebases deleted and multiple added members when the baseline member set changes", () => {
    const four = (...ids: string[]) => ids.map((id) => column(id, id, { isPrimaryKey: true }));
    // baseline gained a new original member d while e was added locally.
    expect(adoptPrimaryKeyOrderOnBaselineChange(four("d", "a", "b", "e"), ["d", "a", "b", "e"], ["a", "b"], ["b", "d", "a"])).toEqual(["b", "d", "a", "e"]);
    // b was removed locally while d/e were added around the remaining originals.
    expect(adoptPrimaryKeyOrderOnBaselineChange(four("d", "a", "e", "c"), ["d", "a", "e", "c"], ["a", "b", "c"], ["c", "b", "a"])).toEqual(["d", "c", "e", "a"]);
    expect(adoptPrimaryKeyOrderOnBaselineChange(four("d", "a", "e", "b"), ["d", "a", "e", "b"], ["a", "b"], ["b", "a"])).toEqual(["d", "b", "e", "a"]);
  });

  it("translates key order ids across the post-save metadata refresh after renames", () => {
    const previous = [column("existing:a", "x", { isPrimaryKey: true, original: originalColumn("a", true) }), column("existing:b", "b", { isPrimaryKey: true, original: originalColumn("b", true) })];
    const next = [column("existing:x", "x", { isPrimaryKey: true, original: originalColumn("x", true) }), column("existing:b", "b", { isPrimaryKey: true, original: originalColumn("b", true) })];
    expect(mapPrimaryKeyColumnIds(previous, next, ["existing:b", "existing:a"])).toEqual(["existing:b", "existing:x"]);
    expect(mapPrimaryKeyColumnIds(previous, next, ["existing:a", "existing:b"])).toEqual(["existing:x", "existing:b"]);
  });

  it("does not reorder a renamed composite key when refreshed metadata arrives in its real order", () => {
    const columns = [column("existing:b", "b", { isPrimaryKey: true, original: originalColumn("b", true) }), column("existing:x", "x", { isPrimaryKey: true, original: originalColumn("x", true) })];
    // Rename-only of PK (b, a) -> (b, x): the remapped order matches the refreshed baseline.
    expect(adoptPrimaryKeyOrderOnBaselineChange(columns, ["existing:b", "existing:x"], ["existing:b", "existing:x"], ["existing:b", "existing:x"])).toEqual(["existing:b", "existing:x"]);
    // Rename plus explicit reorder to (b, x): the remapped order is preserved over
    // the remapped old persisted order (x, b) once the refreshed baseline confirms (b, x).
    expect(adoptPrimaryKeyOrderOnBaselineChange(columns, ["existing:b", "existing:x"], ["existing:x", "existing:b"], ["existing:b", "existing:x"])).toEqual(["existing:b", "existing:x"]);
  });
});
