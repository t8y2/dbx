import { computed, ref, type ComputedRef } from "vue";
import { expect, it } from "vitest";
import { flattenTree, type FlatTreeNode } from "@/composables/useFlatTree";
import { createIoTDBProjection, iotdbFolderIds } from "@/lib/sidebar/iotdbDeviceTree";
import { expandSidebarLocatePath, findNodePathForTarget, findSidebarNodeForTarget } from "@/lib/sidebar/sidebarActiveTabTarget";
import { sidebarTreeArrowAction } from "@/lib/sidebar/sidebarTreeArrowNavigation";
import type { TreeNode } from "@/types/database";
import { compileConnectionTreeTestScript } from "./connectionTreeTestScript";

it("reveals the full device path on locate, keeps siblings closed and clears virtual folders on collapse all", () => {
  const target = { type: "table", connectionId: "c", database: "root.demo", tableName: "a.`b.x`.device" } as const;
  const device: TreeNode = { ...target, id: "device", label: target.tableName };
  const parent: TreeNode = { id: "group", type: "group-tables", connectionId: "c", database: target.database, label: "Tables", children: [device, { ...device, id: "other", label: "z.device", tableName: "z.device" }] };
  const navigationNodes = ref([parent]);
  const store = {
    getConfig: () => ({ db_type: "iotdb" }),
    sidebarTableSearchQueries: {},
    canUseLoadedTreeNodeToggle: (node: TreeNode) => node.type === "group-tables",
    collapseAllTreeNodes: () => {
      navigationNodes.value[0]!.isExpanded = false;
    },
  };
  const bindings = { computed, ref, flattenTree, createIoTDBProjection, iotdbFolderIds, expandSidebarLocatePath, store, navigationNodes, isTreeSearchFiltering: ref(false), pendingSearchExpansions: [] };
  const compiled = compileConnectionTreeTestScript(["expandedDeviceFolders", "deviceTree", "expandSidebarNodePath", "handleTreeNodeToggled", "collapseAllTreeNodes"]);
  const view = new Function(...Object.keys(bindings), compiled + ";return {deviceTree,expandSidebarNodePath,handleTreeNodeToggled,collapseAllTreeNodes};")(...Object.values(bindings)) as {
    deviceTree: ComputedRef<{ nodes: FlatTreeNode[] }>;
    expandSidebarNodePath(path: TreeNode[]): void;
    handleTreeNodeToggled(node: TreeNode, expanded: boolean): void;
    collapseAllTreeNodes(): void;
  };
  const visible = () => view.deviceTree.value.nodes;
  const path = findNodePathForTarget(target, navigationNodes.value)!;
  view.expandSidebarNodePath(path);
  expect(visible().map((row) => row.node.label)).toEqual(["Tables", "a", "b.x", target.tableName, "z"]);
  expect(findSidebarNodeForTarget(target, visible())?.node.id).toBe("device");
  const folder = visible()[1]!.node;
  expect(sidebarTreeArrowAction(visible(), folder.id, "ArrowLeft")).toEqual({ kind: "toggle", nodeId: folder.id, expanded: false });
  view.handleTreeNodeToggled(folder, false);
  expect(visible().map((row) => row.node.label)).toEqual(["Tables", "a", "z"]);
  expect(sidebarTreeArrowAction(visible(), folder.id, "ArrowRight")).toEqual({ kind: "toggle", nodeId: folder.id, expanded: true });
  view.handleTreeNodeToggled(folder, true);
  expect(findSidebarNodeForTarget(target, visible())?.node.id).toBe("device");
  view.collapseAllTreeNodes();
  navigationNodes.value[0]!.isExpanded = true;
  expect(visible().map((row) => row.node.label)).toEqual(["Tables", "a", "z"]);
  expect(parent.children![0]).toBe(device);
});
