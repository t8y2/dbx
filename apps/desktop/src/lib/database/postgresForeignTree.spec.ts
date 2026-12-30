import { expect, it } from "vitest";
import { postgresForeignTree, postgresForeignNamesSql } from "./postgresForeignTree";
const input = [
  ["fdw", "srv", "s1", "orders"],
  ["fdw", "srv", "s2", "orders"],
  ["other", "srv", null, null],
  ["empty", null, null, null],
];
it("retains empty servers and wrappers, keeping duplicate names separate", () => {
  const tree = postgresForeignTree(input, "");
  expect(tree.size).toBe(3);
  expect(tree.get("fdw")?.get("srv")?.size).toBe(2);
  expect(tree.get("other")?.get("srv")?.size).toBe(0);
  expect(tree.get("empty")?.size).toBe(0);
});
it("filters by schema without exposing remote options", () => {
  const tree = postgresForeignTree(input, "S2");
  expect(tree.size).toBe(1);
  expect(tree.get("fdw")?.get("srv")?.get("s2")).toEqual(["orders"]);
  expect(postgresForeignNamesSql).toContain("has_table_privilege");
  expect(postgresForeignNamesSql).not.toMatch(/options|user_mapping|SELECT \*/i);
});
