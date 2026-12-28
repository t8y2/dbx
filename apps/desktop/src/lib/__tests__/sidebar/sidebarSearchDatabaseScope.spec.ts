import { describe, expect, it } from "vitest";
import type { QueryTab, TableVGroupLayout, TreeNode } from "@/types/database";
import { flattenTree } from "@/composables/useFlatTree";
import { applyTableVGroupsToChildren } from "@/lib/table/tableVGroup";
import { isSidebarSearchPrunedDatabaseNode, resolveSidebarSearchDatabaseScope, retainInactiveSidebarNodes } from "@/lib/sidebar/sidebarSearchDatabaseScope";

const OPTIONS = {
  enabled: true,
  isChildrenLoaded: (nodeId: string) => nodeId.endsWith(":loaded"),
  openDatabaseKeys: new Set(["conn-1\x00tabbed"]),
};

function databaseNode(id: string, database: string, overrides: Partial<TreeNode> = {}): TreeNode {
  return { id, label: database, type: "database", connectionId: "conn-1", database, isExpanded: false, children: [], ...overrides };
}

function linkedServerCatalogNode(id: string, linkedServer: string, linkedCatalog: string, database = "master", overrides: Partial<TreeNode> = {}): TreeNode {
  return { id, label: linkedCatalog, type: "linked-server-catalog", connectionId: "conn-1", database, linkedServer, linkedCatalog, isExpanded: false, children: [], ...overrides };
}

function connectionNode(children: TreeNode[]): TreeNode {
  return { id: "conn-1", label: "prod", type: "connection", connectionId: "conn-1", isExpanded: true, children };
}

describe("resolveSidebarSearchDatabaseScope", () => {
  it("keeps the search unrestricted when the setting is disabled", () => {
    const node = connectionNode([databaseNode("conn-1:a", "a"), databaseNode("conn-1:b", "b")]);
    expect(resolveSidebarSearchDatabaseScope(node, { ...OPTIONS, enabled: false })).toBeNull();
  });

  it("does not open every database when none has been opened", () => {
    const databases = [databaseNode("conn-1:a", "a"), databaseNode("conn-1:b", "b")];
    const scope = resolveSidebarSearchDatabaseScope(connectionNode(databases), OPTIONS);
    expect(scope).toEqual(new Set());
    expect(databases.every((node) => isSidebarSearchPrunedDatabaseNode(node, scope))).toBe(true);
  });

  it("also restricts databases discovered after resolving an empty connection root", () => {
    const scope = resolveSidebarSearchDatabaseScope(connectionNode([]), OPTIONS);
    expect(isSidebarSearchPrunedDatabaseNode(databaseNode("conn-1:new", "new"), scope)).toBe(true);
  });

  it("keeps databases opened in the tree", () => {
    const node = connectionNode([databaseNode("conn-1:a:loaded", "a"), databaseNode("conn-1:b", "b")]);
    expect(resolveSidebarSearchDatabaseScope(node, OPTIONS)).toEqual(new Set(["conn-1:a:loaded"]));
  });

  it("keeps databases referenced by an open editor tab", () => {
    const node = connectionNode([databaseNode("conn-1:tabbed", "tabbed"), databaseNode("conn-1:b", "b")]);
    expect(resolveSidebarSearchDatabaseScope(node, OPTIONS)).toEqual(new Set(["conn-1:tabbed"]));
  });

  it("discovers nested database nodes below catalogs and skips their subtrees", () => {
    const nested = databaseNode("conn-1:cat:nested:loaded", "nested");
    const node = connectionNode([
      { id: "conn-1:cat", label: "cat", type: "doris-catalog", connectionId: "conn-1", catalog: "cat", isExpanded: true, children: [nested] },
      { id: "conn-1:other", label: "other", type: "doris-catalog", connectionId: "conn-1", catalog: "other", isExpanded: false, children: [databaseNode("conn-1:other:deep", "deep")] },
    ]);
    expect(resolveSidebarSearchDatabaseScope(node, OPTIONS)).toEqual(new Set(["conn-1:cat:nested:loaded"]));
  });

  it("keeps schema-mode trees searchable without database nodes", () => {
    const schemaNode: TreeNode = { id: "conn-1:public", label: "public", type: "schema", connectionId: "conn-1", database: "main", isExpanded: false, children: [] };
    const scope = resolveSidebarSearchDatabaseScope(connectionNode([schemaNode]), OPTIONS);
    expect(isSidebarSearchPrunedDatabaseNode(schemaNode, scope)).toBe(false);
  });

  it("includes only loaded linked-server catalogs and ignores local runtime database tab keys", () => {
    const openedCatalog = linkedServerCatalogNode("conn-1:__linked_servers:SRV1:RemoteOpened:loaded", "SRV1", "RemoteOpened", "tabbed");
    const unopenedCatalog = linkedServerCatalogNode("conn-1:__linked_servers:SRV1:RemoteClosed", "SRV1", "RemoteClosed", "tabbed");
    const node = connectionNode([
      databaseNode("conn-1:tabbed", "tabbed"),
      {
        id: "conn-1:__linked_servers",
        label: "tree.linkedServers",
        type: "linked-server-root",
        connectionId: "conn-1",
        database: "tabbed",
        children: [
          {
            id: "conn-1:__linked_servers:SRV1",
            label: "SRV1",
            type: "linked-server",
            connectionId: "conn-1",
            database: "tabbed",
            linkedServer: "SRV1",
            children: [openedCatalog, unopenedCatalog],
          },
        ],
      },
    ]);
    const scope = resolveSidebarSearchDatabaseScope(node, OPTIONS);
    expect(scope).toEqual(new Set(["conn-1:tabbed", openedCatalog.id]));
    expect(isSidebarSearchPrunedDatabaseNode(openedCatalog, scope)).toBe(false);
    expect(isSidebarSearchPrunedDatabaseNode(unopenedCatalog, scope)).toBe(true);
  });
});

describe("isSidebarSearchPrunedDatabaseNode", () => {
  it.each([
    ["database outside the scope", databaseNode("conn-1:b", "b"), new Set(["conn-1:a"]), true],
    ["database inside the scope", databaseNode("conn-1:a", "a"), new Set(["conn-1:a"]), false],
    ["database when none is opened", databaseNode("conn-1:a", "a"), new Set<string>(), true],
    ["unrestricted scope", databaseNode("conn-1:b", "b"), null, false],
    ["linked-server-catalog outside the scope", linkedServerCatalogNode("conn-1:__linked_servers:SRV1:RemoteB", "SRV1", "RemoteB"), new Set(["conn-1:a"]), true],
    ["linked-server-catalog inside the scope", linkedServerCatalogNode("conn-1:__linked_servers:SRV1:RemoteA", "SRV1", "RemoteA"), new Set(["conn-1:__linked_servers:SRV1:RemoteA"]), false],
    ["linked-server-catalog when none is opened", linkedServerCatalogNode("conn-1:__linked_servers:SRV1:RemoteA", "SRV1", "RemoteA"), new Set<string>(), true],
    ["linked-server-catalog with unrestricted scope", linkedServerCatalogNode("conn-1:__linked_servers:SRV1:RemoteA", "SRV1", "RemoteA"), null, false],
    ["linked-server-root container", { id: "conn-1:__linked_servers", label: "tree.linkedServers", type: "linked-server-root", connectionId: "conn-1" } as TreeNode, new Set(["conn-1:a"]), false],
    ["linked-server container", { id: "conn-1:__linked_servers:SRV1", label: "SRV1", type: "linked-server", connectionId: "conn-1", linkedServer: "SRV1" } as TreeNode, new Set(["conn-1:a"]), false],
    ["linked-server-schema node", { id: "conn-1:master:__dbx_sqlserver_linked__:SRV1|RemoteA|dbo", label: "dbo", type: "linked-server-schema", connectionId: "conn-1", database: "master" } as TreeNode, new Set(["conn-1:a"]), false],
    ["non-database container", { id: "conn-1", label: "prod", type: "connection", connectionId: "conn-1", isExpanded: true, children: [] } as TreeNode, new Set(["conn-1:a"]), false],
  ] as const)("returns %expected when the node is a %s", (_name, node, scope, expected) => {
    expect(isSidebarSearchPrunedDatabaseNode(node, scope)).toBe(expected);
  });
});

describe("retaining inactive rows during sidebar search", () => {
  const options = { ...OPTIONS, connectedIds: new Set(["conn-1"]), collapsedIds: new Set<string>(), expandedIds: new Set<string>(), showConnectedOnly: false, openTabs: [] };

  it("keeps only inactive navigation paths without revealing stale descendants or changing the live tree", () => {
    const stale: TreeNode = { id: "t", type: "table", label: "stale" };
    const cold = databaseNode("conn-1:cold", "cold", { children: [stale] });
    const offline: TreeNode = { id: "offline", type: "connection", label: "offline", connectionId: "offline", children: [stale] };
    const connection = connectionNode([databaseNode("conn-1:loaded", "loaded"), databaseNode("conn-1:tabbed", "tabbed"), cold]);
    const group: TreeNode = { id: "folder", type: "connection-group", label: "folder", isExpanded: true, children: [connection, offline] };
    const result = retainInactiveSidebarNodes([group], [], { ...options, collapsedIds: new Set(["folder"]) });
    expect(result[0].isExpanded).toBe(false);
    expect(result[0].children).toEqual([
      { ...connection, children: [{ ...cold, children: [] }] },
      { ...offline, children: [], isExpanded: false },
    ]);
    expect(group.isExpanded).toBe(true);
    expect(cold.children).toEqual([stale]);
    expect(retainInactiveSidebarNodes([group], [], { ...options, searchableNodeTypes: new Set(["connection"]) })[0].children?.map((node) => node.id)).toEqual(["offline"]);
  });

  it("retains only the database-level entry types enabled by a search scope", () => {
    const types = ["database", "mongo-db", "vector-database", "linked-server-catalog", "redis-db", "mq-tenant", "nacos-namespace", "consul-root"] as const;
    const root = connectionNode(types.map((type) => databaseNode(type, type, { type })));
    for (const type of types) {
      const result = retainInactiveSidebarNodes([root], [], { ...options, searchableNodeTypes: new Set([type]) });
      expect(result[0]?.children?.map((child) => child.type)).toEqual([type]);
    }
  });

  it("checks tab identity for tenant, namespace, Consul and Redis navigation rows", () => {
    const connectionId = "conn-1";
    const root = connectionNode([
      { id: "t1", label: "open", type: "mq-tenant", connectionId, mqTenant: "t1" },
      { id: "t2", label: "closed", type: "mq-tenant", connectionId, mqTenant: "t2" },
      { id: "public", label: "public", type: "nacos-namespace", connectionId, nacosNamespace: "" },
      { id: "ns", label: "closed", type: "nacos-namespace", connectionId, nacosNamespace: "ns" },
      { id: "kv", label: "keys", type: "consul-root", connectionId, database: "" },
      databaseNode("r0", "0", { type: "redis-db" }),
      databaseNode("r1", "1", { type: "redis-db" }),
    ]);
    const openTabs = [
      { mode: "mq", connectionId, mqTenant: "t1" },
      { mode: "nacos", connectionId, nacosNamespace: "" },
      { mode: "nacos", connectionId: "other", nacosNamespace: "ns" },
      { mode: "consul-overview", connectionId },
    ] as QueryTab[];
    const visible = () => retainInactiveSidebarNodes([root], [], { ...options, openTabs, openDatabaseKeys: new Set(["conn-1\x00", "conn-1\x000"]) })[0]?.children?.map((node) => node.id);
    expect(visible()).toEqual(["t2", "ns", "kv", "r1"]);
    openTabs.push({ mode: "consul", connectionId } as QueryTab);
    expect(visible()).toEqual(["t2", "ns", "r1"]);
  });

  it("keeps unopened databases in their virtual folders but skips table groups", () => {
    const cold = databaseNode("conn-1:cold", "cold");
    const layout: TableVGroupLayout = {
      version: 1,
      groups: [{ id: "custom", name: "My DBs", collapsed: false }],
      order: [{ type: "group", id: "custom", children: [{ type: "table", name: "cold", rowType: "database" }] }],
    };
    const children = applyTableVGroupsToChildren([cold, databaseNode("conn-1:loaded", "hot")], layout, { connectionId: "conn-1", objectType: "databases" });
    const offline: TreeNode = { id: "dev", type: "connection", label: "dev", connectionId: "dev" };
    const result = retainInactiveSidebarNodes([connectionNode(children), offline], [], options);
    expect(flattenTree(result).map((row) => row.id)).toEqual(["conn-1", "table-vgroup:custom", cold.id, "dev"]);
    expect(retainInactiveSidebarNodes([connectionNode([{ ...children[0], vgroupKind: "tables" }])], [], options)).toEqual([]);
  });

  it("keeps an already matched parent expandable and does not duplicate standalone database hits", () => {
    const cold = databaseNode("conn-1:cold", "cold");
    const root = connectionNode([cold]);
    const hit = { ...root, isExpanded: false, children: [] };
    expect(retainInactiveSidebarNodes([root], [hit], options)[0].isExpanded).toBe(true);
    expect(retainInactiveSidebarNodes([root], [hit], { ...options, collapsedIds: new Set([root.id]) })[0].isExpanded).toBe(false);
    expect(retainInactiveSidebarNodes([root], [cold], options)).toEqual([cold]);
  });
});
