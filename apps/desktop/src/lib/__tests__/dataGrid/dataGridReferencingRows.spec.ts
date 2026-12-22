import { describe, expect, it } from "vitest";
import { postgresReferencingKeysSql, referencingKeys, referencingRowsFilter, referencingTargets } from "@/lib/dataGrid/dataGridReferencingRows";

const keys = referencingKeys({
  rows: [
    ["public", "reviews", "author_fk", "id", "author", 1, 1],
    ["public", "reviews", "editor_fk", "id", "editor", 1, 1],
    ["other", "reviews", "author_fk", "id", "other_author", 1, 1],
    ["sales", "orders", "owner_fk", "tenant", "account", 1, 2],
    ["sales", "orders", "owner_fk", "id", "owner", 2, 2],
  ],
});

describe("PostgreSQL referencing rows", () => {
  it("keeps roles and schemas separate and maps a composite key in constraint order", () => {
    const targets = referencingTargets(keys, ["id", "unused", "tenant"], 0);
    expect(targets.map((target) => [target.schema, target.table, target.columns.map((column) => column.child), target.indexes])).toEqual([
      ["public", "reviews", ["author"], [0]],
      ["public", "reviews", ["editor"], [0]],
      ["other", "reviews", ["other_author"], [0]],
      ["sales", "orders", ["account", "owner"], [2, 0]],
    ]);
    expect(referencingTargets(keys, ["id"], 0)).toHaveLength(3);
    expect(referencingTargets(keys, [undefined, "tenant"], 0)).toEqual([]);
    expect(referencingTargets(keys, ["ID"], 0)).toEqual([]);
    expect(referencingTargets(keys, ["id", "id"], 1)[0].indexes).toEqual([1]);
  });

  it("only offers hover navigation for complete keys in the hovered row", () => {
    expect(referencingTargets(keys, ["tenant", "id"], 0, [1, null])).toEqual([]);
    expect(referencingTargets(keys, ["tenant", "id"], 0, [1, 0])).toHaveLength(1);
    expect(referencingTargets(keys, ["tenant", "id"], 1, [null, 123])).toHaveLength(3);
  });

  it("refuses partial metadata rather than broadening a composite filter", () => {
    expect(() => referencingKeys({ rows: [["s", "t", "fk", "id", "owner", 1, 2]] })).toThrow();
    expect(() => referencingKeys({ rows: [], has_more: true })).toThrow();
    expect(() => referencingKeys({ rows: [["s", "t", "fk", "id", "owner", 2, 2]] })).toThrow();
  });

  it("deduplicates values, skips NULL and preserves false, zero and empty strings", () => {
    const [target] = referencingTargets(keys, ["id"], 0);
    expect(referencingRowsFilter(target, [[123], [null], [123]])).toBe(`"author" = E'123'`);
    expect(referencingRowsFilter(target, [[0], [false], [""]])).toBe(`"author" IN (E'0', E'false', E'')`);
    expect(referencingRowsFilter(target, [[null]])).toBeUndefined();
  });

  it("matches exact tuples, never the Cartesian product", () => {
    const [target] = referencingTargets(keys, ["tenant", "id"], 0);
    expect(
      referencingRowsFilter(target, [
        [1, 123],
        [2, 456],
        [null, 456],
      ]),
    ).toBe(`("account", "owner") IN ((E'1', E'123'), (E'2', E'456'))`);
    expect(referencingRowsFilter(target, [[1, null], [2]])).toBeUndefined();
  });

  it("quotes metadata names, identifiers and PostgreSQL string values", () => {
    const sql = postgresReferencingKeysSql("O'Reilly", "a\\b");
    expect(sql).toContain(String.raw`E'O''Reilly' AND parent.relname = E'a\\b'`);
    const [target] = referencingTargets(referencingKeys({ rows: [["s", "t", "fk", "id", 'owner"Key', 1, 1]] }), ["id"], 0);
    expect(referencingRowsFilter(target, [[" O'Reilly\\path "]])).toBe(String.raw`"owner""Key" = E' O''Reilly\\path '`);
  });
});
