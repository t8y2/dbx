import { describe, expect, it } from "vitest";
import { oracleViewCommentQuery, oracleViewCommentSnapshot, oracleViewCommentSql, oracleViewCommentTarget, sameOracleViewComment } from "@/lib/database/oracleViewComment";
import type { TreeNode } from "@/types/database";

const node: TreeNode = { id: "view:1", type: "view", label: "Visible alias", connectionId: "c1", database: "orcl", schema: "Owner's", objectName: 'a."Mixed" View' };
const target = oracleViewCommentTarget(node)!;
describe("Oracle view comments", () => {
  it("uses the exact object identity and quotes metadata values, identifiers and multiline comments separately", () => {
    const query = oracleViewCommentQuery(target);
    expect(query).toContain("o.OWNER = 'Owner''s'");
    expect(query).toContain(`o.OBJECT_NAME = 'a."Mixed" View'`);
    expect(query).toContain("o.OBJECT_TYPE = 'VIEW'");
    expect(oracleViewCommentSql(target, "one's\nnext;")).toBe(`COMMENT ON TABLE "Owner's"."a.""Mixed"" View" IS 'one''s\nnext;'`);
    expect(oracleViewCommentSql(target, "")).toBe(`COMMENT ON TABLE "Owner's"."a.""Mixed"" View" IS ''`);
    expect(oracleViewCommentSql(target, "x\0")).toBeUndefined();
  });

  it("requires a scoped ordinary view, never a table or materialized view", () => {
    for (const type of ["table", "materialized_view", "schema"] as const) expect(oracleViewCommentTarget({ ...node, type })).toBeUndefined();
    expect(oracleViewCommentTarget({ ...node, schema: "" })).toBeUndefined();
    expect(oracleViewCommentTarget({ ...node, objectName: "\0" })).toBeUndefined();
  });

  it("distinguishes a null comment from missing, incomplete, or ambiguous metadata", () => {
    expect(oracleViewCommentSnapshot({ rows: [["42", null]] }, 1)).toEqual({ objectId: "42", comment: "", revision: 1 });
    for (const rows of [
      [],
      [["1"]],
      [
        ["1", "a"],
        ["2", "b"],
      ],
      [["bad", "c"]],
      [["1", 123]],
    ])
      expect(oracleViewCommentSnapshot({ rows }, 1)).toBeUndefined();
    expect(oracleViewCommentSnapshot({ execution_error: true, rows: [["42", null]] }, 1)).toBeUndefined();
    expect(oracleViewCommentSnapshot({ has_more: true, rows: [["42", null]] }, 1)).toBeUndefined();
  });

  it("rejects reconnects, recreated views and competing comment edits", () => {
    const original = oracleViewCommentSnapshot({ rows: [["42", " note "]] }, 1)!;
    expect(sameOracleViewComment(original, { ...original })).toBe(true);
    for (const changes of [{ revision: 2 }, { objectId: "43" }, { comment: "note" }]) expect(sameOracleViewComment(original, { ...original, ...changes })).toBe(false);
  });
});
