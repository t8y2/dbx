import { expect, it } from "vitest";
import { hideSidebarCommonColumns } from "@/lib/sidebar/sidebarCommonColumns";
import { tableStructureIdentifierComparisonKey } from "@/lib/table/tableStructureEditorState";
import type { TreeNode } from "@/types/database";

it("filters loaded field groups across connections without changing their metadata", () => {
  const hidden: TreeNode = { id: "created", type: "column", label: "created_at (timestamp)", meta: { name: "created_at" } as TreeNode["meta"] };
  const retained: TreeNode = { id: "id", type: "column", label: "id (integer)", meta: { name: "id" } as TreeNode["meta"] };
  const children = [hidden, retained];
  const nodes: TreeNode[] = ["mysql", "postgres"].map((connectionId) => ({
    id: connectionId,
    label: "users",
    type: "table",
    children: [{ id: `${connectionId}:columns`, label: "Columns", type: "group-columns", connectionId, children, isExpanded: true }],
  }));

  const filtered = hideSidebarCommonColumns(nodes, ["created_at"], (name, connectionId) => tableStructureIdentifierComparisonKey(name, connectionId === "mysql" ? "mysql" : "postgres"));
  expect(filtered.map((node) => node.children?.[0].children)).toEqual([[retained], [retained]]);
  expect(nodes.map((node) => node.children?.[0].children)).toEqual([children, children]);
  expect(hideSidebarCommonColumns(nodes, [], (name) => name)).toBe(nodes);
});
