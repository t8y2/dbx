import { describe, expect, it } from "vitest";
import { flattenTree } from "@/composables/useFlatTree";
import type { TreeNode } from "@/types/database";
import { createIoTDBProjection, iotdbDevicePath, iotdbFolderIds } from "../iotdbDeviceTree";
function tree(...names: string[]): TreeNode {
  return { type: "group-tables", id: "root.demo", connectionId: "c", database: "root.demo", label: "Tables", isExpanded: true, children: names.map((label) => ({ id: "d:" + label, type: "table", label, tableName: label, connectionId: "c" })) };
}
function project(parent: TreeNode, open: string[] = [], url_params = "", db_type: "iotdb" | "mysql" = "iotdb") {
  const view = createIoTDBProjection(() => ({ db_type, url_params }), new Set(open), {});
  return flattenTree([parent], view.children).map(({ node, depth }) => ({ label: view.labels.get(node) ?? node.label, depth, node }));
}
describe("IoTDB device tree", () => {
  it("groups only visible branches, keeps the real device and the load-more action", () => {
    const p = tree("branch_a.\u0060001\u0060", "branch_a.\u0060002\u0060", "branch_b.\u0060003\u0060");
    p.children!.push({ id: "more", label: "More", type: "load-more" });
    const rows = project(p);
    expect(rows.map((r) => r.label)).toEqual(["Tables", "branch_a", "branch_b", "More"]);
    expect(rows[1].node.children).toBeUndefined();
    const expanded = project(p, [rows[1].node.id]);
    expect(expanded.map((r) => [r.label, r.depth])).toEqual([
      ["Tables", 0],
      ["branch_a", 1],
      ["001", 2],
      ["002", 2],
      ["branch_b", 1],
      ["More", 1],
    ]);
    expect(expanded[2].node).toBe(p.children![0]);
    expect(expanded[2].node.tableName).toBe("branch_a.\u0060001\u0060");
  });
  it("respects quoted dots, escaped backticks and nonpaths", () => {
    expect(iotdbDevicePath("a.\u0060b.c\u0060.\u0060d\u0060\u0060e\u0060")).toEqual(["a", "\u0060b.c\u0060", "\u0060d\u0060\u0060e\u0060"]);
    for (const name of ["a..b", ".a", "a.", "a.\u0060unfinished"]) expect(iotdbDevicePath(name)).toEqual([name]);
  });
  it("preserves same-name devices, nested paths, ordering and lookup", () => {
    const p = tree("a", "a.b", "a.b.c", "b.c");
    const ids = iotdbFolderIds(p.id, "a.b.c");
    const rows = project(p, ids);
    expect(rows.map((r) => r.label)).toEqual(["Tables", "a", "a", "b", "b", "c", "b"]);
    expect(new Set(rows.map((r) => r.node.id)).size).toBe(rows.length);
    expect(rows[5].node).toBe(p.children![2]);
    expect(project(p, ids).map((r) => r.node.id)).toEqual(rows.map((r) => r.node.id));
  });
  it("never groups table dialect, other drivers, filtered lists or quoted single segments", () => {
    const p = tree("a.b", "\u0060a.b\u0060");
    for (const rows of [project(p, [], "SQL_DIALECT=TABLE"), project(p, [], "dialect=table"), project(p, [], "", "mysql")]) expect(rows[1].node).toBe(p.children![0]);
    const view = createIoTDBProjection(() => ({ db_type: "iotdb" }), new Set(), { [p.id]: "a" });
    expect(view.children(p)).toBe(p.children);
    expect(project(p)[2].label).toBe("\u0060a.b\u0060");
  });
});
