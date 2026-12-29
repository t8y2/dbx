import { describe, expect, it } from "vitest";
import { flattenTree } from "@/composables/useFlatTree";
import { filterConnectionNacosNamespaces, insertConnectionNacosNamespaceSearchControls } from "@/lib/sidebar/sidebarNacosNamespaceSearch";
import { filterSidebarTree } from "@/lib/sidebar/sidebarSearchTree";
import { syncPinnedTreeNodeStateInPlace, treeNodePinKey } from "@/lib/app/pinnedItems";
import type { TreeNode } from "@/types/database";

function makeNacosConnection(overrides: Partial<TreeNode> = {}): TreeNode {
  return {
    id: "nacos-1",
    label: "dev-nacos",
    type: "connection",
    connectionId: "nacos-1",
    isExpanded: true,
    children: [
      { id: "nacos-1:ns:public", label: "public", type: "nacos-namespace", connectionId: "nacos-1", nacosNamespace: "", nacosNamespaceName: "public" },
      { id: "nacos-1:ns:prod", label: "Production", type: "nacos-namespace", connectionId: "nacos-1", nacosNamespace: "prod-uuid", nacosNamespaceName: "Production" },
      { id: "nacos-1:nacos-access-control", label: "nacos.accessControlSidebarLabel", type: "nacos-access-control", connectionId: "nacos-1", database: "" },
    ],
    ...overrides,
  };
}

describe("sidebarNacosNamespaceSearch", () => {
  it("filters namespaces case-insensitively by display name and namespace ID while keeping access control", () => {
    const conn = makeNacosConnection();
    const ids = new Set(["nacos-1"]);

    const byName = filterConnectionNacosNamespaces([conn], ids, { "nacos-1": "PROD" });
    expect(byName[0]!.children?.map((child) => child.id)).toEqual(["nacos-1:ns:prod", "nacos-1:nacos-access-control"]);

    const byId = filterConnectionNacosNamespaces([conn], ids, { "nacos-1": "uuid" });
    expect(byId[0]!.children?.map((child) => child.id)).toEqual(["nacos-1:ns:prod", "nacos-1:nacos-access-control"]);

    const byPublic = filterConnectionNacosNamespaces([conn], ids, { "nacos-1": "pub" });
    expect(byPublic[0]!.children?.map((child) => child.id)).toEqual(["nacos-1:ns:public", "nacos-1:nacos-access-control"]);
  });

  it("filters Nacos connections nested inside connection groups without touching non-Nacos connections", () => {
    const mysql: TreeNode = {
      id: "mysql-1",
      label: "local-mysql",
      type: "connection",
      connectionId: "mysql-1",
      isExpanded: true,
      children: [{ id: "mysql-1:db", label: "app", type: "database", connectionId: "mysql-1", database: "app" }],
    };
    const group: TreeNode = {
      id: "group-1",
      label: "Middleware",
      type: "connection-group",
      isExpanded: true,
      children: [makeNacosConnection(), mysql],
    };

    const filtered = filterConnectionNacosNamespaces([group], new Set(["nacos-1"]), { "nacos-1": "prod" });
    expect(filtered[0]!.children?.[0]?.children?.map((child) => child.id)).toEqual(["nacos-1:ns:prod", "nacos-1:nacos-access-control"]);
    expect(filtered[0]!.children?.[1]).toBe(mysql);
  });

  it("injects the search control directly under expanded Nacos connections above pinned namespaces", () => {
    const conn = makeNacosConnection();
    const prodNode = conn.children![1]!;
    syncPinnedTreeNodeStateInPlace(conn.children!, new Set([treeNodePinKey(prodNode)]), [treeNodePinKey(prodNode)]);
    expect(conn.children![0]!.id).toBe("nacos-1:ns:prod");

    const flat = insertConnectionNacosNamespaceSearchControls(flattenTree([conn]), new Set(["nacos-1"]));
    expect(flat.map((item) => ({ type: item.node.type, id: item.node.id, depth: item.depth }))).toEqual([
      { type: "connection", id: "nacos-1", depth: 0 },
      { type: "nacos-namespace-search-control", id: "nacos-1:nacos-namespace-search", depth: 1 },
      { type: "nacos-namespace", id: "nacos-1:ns:prod", depth: 1 },
      { type: "nacos-namespace", id: "nacos-1:ns:public", depth: 1 },
      { type: "nacos-access-control", id: "nacos-1:nacos-access-control", depth: 1 },
    ]);
  });

  it("keeps the search control visible when filtering matches zero namespaces and skips collapsed/unloaded connections", () => {
    const expandedEmpty = makeNacosConnection({ children: [] });
    const collapsed = makeNacosConnection({ id: "nacos-2", connectionId: "nacos-2", isExpanded: false });
    const unloaded = makeNacosConnection({ id: "nacos-3", connectionId: "nacos-3", isExpanded: true, children: undefined });

    const flat = insertConnectionNacosNamespaceSearchControls(flattenTree([expandedEmpty, collapsed, unloaded]), new Set(["nacos-1", "nacos-2", "nacos-3"]));
    expect(flat.map((item) => item.node.id)).toEqual(["nacos-1", "nacos-1:nacos-namespace-search", "nacos-2", "nacos-3"]);
  });

  it("does not leak or false-match search controls during global text search or type-only filtering", () => {
    const conn = makeNacosConnection();
    const byPlaceholderText = filterSidebarTree([conn], "搜索", new Set());
    expect(byPlaceholderText).toEqual([]);

    const byTableTypeOnly = filterSidebarTree([conn], "", new Set(), new Set(["table"]));
    expect(byTableTypeOnly).toEqual([]);
  });
});
