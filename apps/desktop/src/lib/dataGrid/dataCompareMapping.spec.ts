import { it, expect } from "vitest";
import { compareProjectionSignature, mappedCompareIgnoredColumns, compareTargetName, intersectCompareColumns } from "./dataCompare";
const columns = (...names: string[]) => names.map((name) => ({ name }));
const source = columns("id", "old", "keep");
const target = columns("KEEP", "new", "pk");
it("aligns renamed source keys with target columns without changing automatic matches", () => {
  const result = intersectCompareColumns(source, target, [
    ["old", "new"],
    ["id", "pk"],
  ]);
  expect(result).toEqual({ columns: ["pk", "new", "KEEP"], sourceColumns: ["id", "old", "keep"] });
  expect(compareTargetName("ID", result)).toBe("pk");
  expect(compareTargetName("missing", result)).toBeUndefined();
  expect(intersectCompareColumns(source, target).columns).toEqual(["KEEP"]);
});
it("rejects stale or ambiguous mappings before preparing sync", () => {
  expect(() =>
    intersectCompareColumns(source, target, [
      ["old", "KEEP"],
      ["id", "KEEP"],
    ]),
  ).toThrow();
  for (const order of [columns("keep", "old"), columns("old", "keep")]) {
    expect(intersectCompareColumns(order, target, [["old", "KEEP"]])).toEqual({ sourceColumns: ["old"], columns: ["KEEP"] });
  }
  expect(() => intersectCompareColumns(source, target, [["absent", "pk"]])).toThrow();
  expect(() => intersectCompareColumns(source, target, [["old", "gone"]])).toThrow();
  expect(() => intersectCompareColumns(source, columns("PK", "pk"), [["id", "pk"]])).toThrow();
});

it("keeps ignored names on the source side and excludes the remapped key", () => {
  const match = intersectCompareColumns(source, target, [
    ["old", "new"],
    ["id", "pk"],
  ]);
  expect(mappedCompareIgnoredColumns(match, ["new", "id"], undefined, ["pk"])).toEqual([]);
  expect(mappedCompareIgnoredColumns(match, [" OLD "], ["keep", "id"], ["pk"])).toEqual(["new", "KEEP"]);
  expect(() => intersectCompareColumns(source, columns(" new "), [["old", " new "]])).toThrow();
});
it("detects changes to implicit pairs after preview even when explicit pairs still exist", () => {
  const pairs = [["id", "pk"]] as const;
  const preview = intersectCompareColumns(source, target, pairs);
  const changed = intersectCompareColumns(source, columns("pk", "new", "old", "KEEP"), pairs);
  expect(compareProjectionSignature(preview)).not.toEqual(compareProjectionSignature(changed));
});
