import { expect, it } from "vitest";
import type { TreeNode } from "@/types/database";
import { pendingWorkspaceSidebar, workspaceSidebarSnapshot, shouldRestoreWorkspaceSidebar } from "./workspaceSidebar";

it("saves only expanded branches and keeps pending branches until their own connection is opened", () => {
  const node: TreeNode = {
    id: "c",
    type: "connection",
    connectionId: "c",
    label: "local",
    isExpanded: true,
    children: [
      { id: "c:db", type: "database", label: "db", isExpanded: true, children: [{ id: "c:db:t", type: "group-tables", label: "tables", isExpanded: true }] },
      { id: "c:other", type: "database", label: "other", isExpanded: false, children: [{ id: "stale", type: "table", label: "hidden", isExpanded: true }] },
    ],
  };
  const tree: TreeNode[] = [{ id: "group", type: "connection-group", label: "group", children: [node] }];
  const snapshot = workspaceSidebarSnapshot(tree, new Map());
  expect(snapshot).toEqual([["c", ["c:db", "c:db:t"]]]);
  node.isExpanded = false;
  node.children = undefined;
  expect(workspaceSidebarSnapshot(tree, new Map())).toEqual([]);
  const waiting = pendingWorkspaceSidebar([...snapshot, ["removed", ["old"]]]);
  expect(workspaceSidebarSnapshot(tree, waiting)).toEqual(snapshot);
  expect(pendingWorkspaceSidebar([null, ["wrong"], ["c", [false, "db"]]]).get("c")).toEqual(["db"]);
  expect(pendingWorkspaceSidebar(undefined).size).toBe(0);
});

it("does not restore expansion when desktop tab restore is disabled", () => {
  expect(shouldRestoreWorkspaceSidebar(false, "none")).toBe(false);
  expect(shouldRestoreWorkspaceSidebar(false, "pinned")).toBe(true);
  expect(shouldRestoreWorkspaceSidebar(true, "none")).toBe(true);
});
