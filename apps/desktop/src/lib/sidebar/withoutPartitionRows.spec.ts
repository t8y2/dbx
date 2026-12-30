import { expect, it } from "vitest";
import type { TreeNode } from "@/types/database";
import { withoutPartitionRows } from "./withoutPartitionRows";
it("hides only partition rows, keeps a parent and paging controls, and leaves the cached branch intact", () => {
  const row = (type: TreeNode["type"], id: string, children?: TreeNode[]): TreeNode => ({ id, label: id, type, children });
  const next = row("table", "next");
  const parent = row("table", "orders", [row("group-partitions", "parts", [row("table", "p1")]), row("group-columns", "columns"), row("group-table-partitions", "oracle")]);
  const nodes = [parent, { ...row("table", "p2"), partitionParentName: "orders" }, next];
  const visible = withoutPartitionRows(nodes);
  expect(visible.map((x) => x.id)).toEqual(["orders", "next"]);
  expect(visible[0].children?.map((x) => x.id)).toEqual(["columns"]);
  expect(visible[1]).toBe(next);
  expect(parent.children).toHaveLength(3);
  expect(withoutPartitionRows(visible)).toBe(visible);
});
