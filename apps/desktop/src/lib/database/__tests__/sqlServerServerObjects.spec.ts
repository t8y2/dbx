import { describe, expect, it, vi } from "vitest";
import { arrangeSqlServerServerObjects, buildSqlServerServerTriggerNodes, sqlServerServerTriggerDefinitionMessageKey, sqlServerServerTriggerStatement, usesSqlServerServerObjectsFolder } from "@/lib/database/sqlServerServerObjects";
import { collectSidebarGlobalSearchIndexes, sidebarIndexedObjectGroupTypes } from "@/lib/sidebar/sidebarGlobalSearchIndex";
import { collectSidebarRemoteSearchResults } from "@/lib/sidebar/sidebarRemoteSearch";
import { resolveSidebarSearchDatabaseScope } from "@/lib/sidebar/sidebarSearchDatabaseScope";
import { mergeSidebarRegexIndexScopes, type SidebarRegexIndexScope } from "@/lib/sidebar/sidebarSearchTree";
import { sidebarTreeDisplayLabel } from "@/lib/sidebar/sidebarTreeLabel";
import { canTreeNodeExpand } from "@/lib/sidebar/sidebarTreeItemLayout";
import { treeNodeRowAction, treeNodeRowDoubleClickAction } from "@/lib/sidebar/treeNodeClick";
import type { TreeNode } from "@/types/database";

const both = { linked_servers: true, server_triggers: true };

function linkedTree() {
  const base = { connectionId: "conn", database: "master" };
  const schemaName = "__dbx_sqlserver_linked__:SRV|Sales|dbo";
  const linked = { linkedServer: "SRV", linkedCatalog: "Sales" };
  const tables: TreeNode = { ...base, ...linked, id: `conn:master:${schemaName}:__tables`, label: "Tables", type: "group-tables", schema: schemaName, linkedSchema: "dbo", children: [] };
  const procedures: TreeNode = { ...tables, id: `conn:master:${schemaName}:__procedures`, label: "Procedures", type: "group-procedures" };
  const schema: TreeNode = { ...base, ...linked, id: `conn:master:${schemaName}`, label: "dbo", type: "linked-server-schema", schema: schemaName, linkedSchema: "dbo", children: [tables, procedures] };
  const catalog: TreeNode = { ...base, ...linked, id: "conn:__linked_servers:SRV:Sales", label: "Sales", type: "linked-server-catalog", children: [schema] };
  const server: TreeNode = { ...base, linkedServer: "SRV", id: "conn:__linked_servers:SRV", label: "SRV", type: "linked-server", children: [catalog] };
  const root: TreeNode = { ...base, id: "conn:__linked_servers", label: "tree.linkedServers", type: "linked-server-root", children: [server] };
  const connection: TreeNode = { id: "conn", label: "prod", type: "connection", connectionId: "conn", children: arrangeSqlServerServerObjects(root, both) };
  return { connection, root, server, catalog, schema, tables, procedures };
}

const flatten = (nodes: readonly TreeNode[]): TreeNode[] => nodes.flatMap((node) => [node, ...flatten(node.children ?? [])]);

describe("server objects layout", () => {
  it("groups linked servers and triggers without changing the linked-server node", () => {
    const { root } = linkedTree();
    const [folder, ...rest] = arrangeSqlServerServerObjects(root, both);
    expect(rest).toEqual([]);
    expect(folder).toMatchObject({ type: "sqlserver-server-objects", label: "tree.serverObjects", connectionId: "conn" });
    expect(folder.children!.map((node) => node.type)).toEqual(["linked-server-root", "sqlserver-server-triggers"]);
    expect(folder.children![0]).toBe(root);
  });

  it("hides what the server does not support", () => {
    const { root } = linkedTree();
    expect(arrangeSqlServerServerObjects(root, { linked_servers: false, server_triggers: false })).toEqual([]);
    expect(arrangeSqlServerServerObjects(root, { linked_servers: true, server_triggers: false })).toEqual([root]);
    expect(arrangeSqlServerServerObjects(root)).toEqual([root]);
  });

  it("keeps today's layout for simple mode, the legacy driver and other databases", () => {
    expect(usesSqlServerServerObjectsFolder({ db_type: "sqlserver" }, "grouped")).toBe(true);
    expect(usesSqlServerServerObjectsFolder({ db_type: "sqlserver" }, "simple")).toBe(false);
    expect(usesSqlServerServerObjectsFolder({ db_type: "sqlserver", driver_profile: "sqlserver-legacy" }, "grouped")).toBe(false);
    expect(usesSqlServerServerObjectsFolder({ db_type: "mysql" }, "grouped")).toBe(false);
  });
});

describe("server trigger nodes", () => {
  it("are leaves that open their definition", () => {
    const trigger = { name: "audit:logon", enabled: false, events: ["LOGON"], is_clr: false };
    const [node] = buildSqlServerServerTriggerNodes({ id: "conn:__server_triggers", connectionId: "conn", database: "master" }, [trigger]);
    expect(node).toMatchObject({ id: "conn:__server_triggers:audit%3Alogon", label: "audit:logon", meta: trigger });
    expect(canTreeNodeExpand(node.type)).toBe(false);
    expect(treeNodeRowAction(node.type, false)).toBe("open-server-trigger-details");
    expect(treeNodeRowDoubleClickAction(node.type, false, "double")).toBe("open-server-trigger-details");
  });

  it("translates folder names and explains unreadable definitions", () => {
    const t = (key: string) => `t:${key}`;
    expect(linkedTree().connection.children!.map((node) => sidebarTreeDisplayLabel(node, t))).toEqual(["t:tree.serverObjects"]);
    expect(sqlServerServerTriggerDefinitionMessageKey({ status: "available", definition: "x" })).toBeNull();
    expect(sqlServerServerTriggerDefinitionMessageKey({ status: "encrypted" })).toBe("tree.serverTrigger.encrypted");
    expect(sqlServerServerTriggerDefinitionMessageKey({ status: "permission_denied" })).toBe("tree.serverTrigger.permissionDenied");
  });
});

describe("linked servers inside the server objects folder", () => {
  it("stay reachable for remote search, without loading the triggers folder", async () => {
    const tree = linkedTree();
    const discovered: string[] = [];
    const searched: string[] = [];
    await collectSidebarRemoteSearchResults({
      root: tree.connection,
      connectionId: "conn",
      databaseScope: resolveSidebarSearchDatabaseScope(tree.connection, { enabled: true, isChildrenLoaded: (id) => id === tree.catalog.id, openDatabaseKeys: new Set() }),
      signal: new AbortController().signal,
      isSimpleParent: () => false,
      discover: async (node) => {
        discovered.push(node.id);
        return node.children ?? [];
      },
      search: async (node) => {
        searched.push(node.id);
        return [];
      },
      onError: vi.fn(),
    });
    expect(searched).toEqual([tree.procedures.id]);
    expect(discovered).toEqual(["conn", tree.schema.id]);
  });

  it("stay pruned while their catalog is unopened", async () => {
    const tree = linkedTree();
    const scope = resolveSidebarSearchDatabaseScope(tree.connection, { enabled: true, isChildrenLoaded: () => false, openDatabaseKeys: new Set(["conn\x00master"]) });
    expect(scope).toEqual(new Set());
  });

  it("stay in the global index", async () => {
    const tree = linkedTree();
    const discovered: string[] = [];
    const scopes = await collectSidebarGlobalSearchIndexes(
      {
        loadCachedScopes: async () => [],
        isIndexParent: (node) => sidebarIndexedObjectGroupTypes.has(node.type),
        discover: async (node) => {
          discovered.push(node.id);
          return node.children ?? [];
        },
        loadIndex: async () => [{ name: "orders", table_type: "TABLE" }],
        onError: vi.fn(),
      },
      [tree.connection],
      "conn",
      null,
      () => false,
    );
    expect(scopes.map((scope) => scope.parentNodeId)).toEqual([tree.tables.id]);
    expect(discovered).toEqual(["conn", tree.schema.id]);
  });

  it("accept regex index scopes saved before the move, without duplicating the branch", () => {
    const tree = linkedTree();
    const path = [{ ...tree.connection }, tree.root, tree.server, tree.catalog, tree.schema, tree.tables].map(({ children: _children, ...node }) => node);
    const scope: SidebarRegexIndexScope = { parentNodeId: tree.tables.id, connectionId: "conn", database: "master", schema: tree.tables.schema, nodeType: "group-tables", path, entries: [{ name: "orders", table_type: "TABLE" }] };
    const merged = flatten(mergeSidebarRegexIndexScopes([tree.connection], [scope]));
    expect(merged.filter((node) => node.id === tree.root.id)).toHaveLength(1);
    expect(merged.filter((node) => node.label === "orders")).toHaveLength(1);
    expect(merged.some((node) => node.type === "sqlserver-server-objects")).toBe(true);
  });
});

it.each(["ENABLE", "DISABLE", "DROP"] as const)("quotes the name when it runs %s on a server trigger", (action) => {
  expect(sqlServerServerTriggerStatement(action, "a]b")).toBe(`${action} TRIGGER [a]]b] ON ALL SERVER;`);
});
