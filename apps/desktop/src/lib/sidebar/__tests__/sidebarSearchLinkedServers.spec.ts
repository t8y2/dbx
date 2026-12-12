import { describe, expect, it, vi } from "vitest";
import type { TableInfo, TreeNode } from "@/types/database";
import { collectSidebarRemoteSearchResults } from "@/lib/sidebar/sidebarRemoteSearch";
import { collectSidebarGlobalSearchIndexes, sidebarIndexedObjectGroupTypes } from "@/lib/sidebar/sidebarGlobalSearchIndex";
import { resolveSidebarSearchDatabaseScope } from "@/lib/sidebar/sidebarSearchDatabaseScope";
import type { SidebarRegexIndexScope } from "@/lib/sidebar/sidebarSearchTree";

function sqlServerTree(options?: { closedCatalogHasStaleSchema?: boolean }) {
  const localProcGroup: TreeNode = {
    id: "conn:app:dbo:__procedures",
    label: "Procedures",
    type: "group-procedures",
    connectionId: "conn",
    database: "app",
    schema: "dbo",
    children: [],
  };
  const localTableGroup: TreeNode = {
    id: "conn:app:dbo:__tables",
    label: "Tables",
    type: "group-tables",
    connectionId: "conn",
    database: "app",
    schema: "dbo",
    children: [],
  };
  const localSchema: TreeNode = {
    id: "conn:app:dbo",
    label: "dbo",
    type: "schema",
    connectionId: "conn",
    database: "app",
    schema: "dbo",
    children: [localTableGroup, localProcGroup],
  };
  const openedLocalDb: TreeNode = {
    id: "conn:app",
    label: "app",
    type: "database",
    connectionId: "conn",
    database: "app",
    children: [localSchema],
  };
  const unopenedLocalDb: TreeNode = {
    id: "conn:reporting",
    label: "reporting",
    type: "database",
    connectionId: "conn",
    database: "reporting",
    children: [],
  };

  const openedLinkedProcGroup: TreeNode = {
    id: "conn:master:__dbx_sqlserver_linked__:SRV_OPENED|CatOpened|dbo:__procedures",
    label: "Procedures",
    type: "group-procedures",
    connectionId: "conn",
    database: "master",
    schema: "__dbx_sqlserver_linked__:SRV_OPENED|CatOpened|dbo",
    linkedServer: "SRV_OPENED",
    linkedCatalog: "CatOpened",
    linkedSchema: "dbo",
    children: [],
  };
  const openedLinkedTableGroup: TreeNode = {
    id: "conn:master:__dbx_sqlserver_linked__:SRV_OPENED|CatOpened|dbo:__tables",
    label: "Tables",
    type: "group-tables",
    connectionId: "conn",
    database: "master",
    schema: "__dbx_sqlserver_linked__:SRV_OPENED|CatOpened|dbo",
    linkedServer: "SRV_OPENED",
    linkedCatalog: "CatOpened",
    linkedSchema: "dbo",
    children: [],
  };
  const openedLinkedSchema: TreeNode = {
    id: "conn:master:__dbx_sqlserver_linked__:SRV_OPENED|CatOpened|dbo",
    label: "dbo",
    type: "linked-server-schema",
    connectionId: "conn",
    database: "master",
    schema: "__dbx_sqlserver_linked__:SRV_OPENED|CatOpened|dbo",
    linkedServer: "SRV_OPENED",
    linkedCatalog: "CatOpened",
    linkedSchema: "dbo",
    children: [openedLinkedTableGroup, openedLinkedProcGroup],
  };
  const openedLinkedCatalog: TreeNode = {
    id: "conn:__linked_servers:SRV_OPENED:CatOpened",
    label: "CatOpened",
    type: "linked-server-catalog",
    connectionId: "conn",
    database: "master",
    linkedServer: "SRV_OPENED",
    linkedCatalog: "CatOpened",
    children: [openedLinkedSchema],
  };

  const closedLinkedProcGroup: TreeNode = {
    id: "conn:master:__dbx_sqlserver_linked__:SRV_OPENED|CatClosed|dbo:__procedures",
    label: "Procedures",
    type: "group-procedures",
    connectionId: "conn",
    database: "master",
    schema: "__dbx_sqlserver_linked__:SRV_OPENED|CatClosed|dbo",
    linkedServer: "SRV_OPENED",
    linkedCatalog: "CatClosed",
    linkedSchema: "dbo",
    children: [],
  };
  const closedLinkedTableGroup: TreeNode = {
    id: "conn:master:__dbx_sqlserver_linked__:SRV_OPENED|CatClosed|dbo:__tables",
    label: "Tables",
    type: "group-tables",
    connectionId: "conn",
    database: "master",
    schema: "__dbx_sqlserver_linked__:SRV_OPENED|CatClosed|dbo",
    linkedServer: "SRV_OPENED",
    linkedCatalog: "CatClosed",
    linkedSchema: "dbo",
    children: [],
  };
  const closedLinkedSchema: TreeNode = {
    id: "conn:master:__dbx_sqlserver_linked__:SRV_OPENED|CatClosed|dbo",
    label: "dbo",
    type: "linked-server-schema",
    connectionId: "conn",
    database: "master",
    schema: "__dbx_sqlserver_linked__:SRV_OPENED|CatClosed|dbo",
    linkedServer: "SRV_OPENED",
    linkedCatalog: "CatClosed",
    linkedSchema: "dbo",
    children: [closedLinkedTableGroup, closedLinkedProcGroup],
  };
  const closedLinkedCatalog: TreeNode = {
    id: "conn:__linked_servers:SRV_OPENED:CatClosed",
    label: "CatClosed",
    type: "linked-server-catalog",
    connectionId: "conn",
    database: "master",
    linkedServer: "SRV_OPENED",
    linkedCatalog: "CatClosed",
    children: options?.closedCatalogHasStaleSchema ? [closedLinkedSchema] : [],
  };

  const expandedLinkedServer: TreeNode = {
    id: "conn:__linked_servers:SRV_OPENED",
    label: "SRV_OPENED",
    type: "linked-server",
    connectionId: "conn",
    database: "master",
    linkedServer: "SRV_OPENED",
    children: [openedLinkedCatalog, closedLinkedCatalog],
  };
  const unexpandedLinkedServer: TreeNode = {
    id: "conn:__linked_servers:SRV_UNOPENED",
    label: "SRV_UNOPENED",
    type: "linked-server",
    connectionId: "conn",
    database: "master",
    linkedServer: "SRV_UNOPENED",
    children: [],
  };
  const linkedRoot: TreeNode = {
    id: "conn:__linked_servers",
    label: "tree.linkedServers",
    type: "linked-server-root",
    connectionId: "conn",
    database: "master",
    children: [expandedLinkedServer, unexpandedLinkedServer],
  };
  const root: TreeNode = {
    id: "conn",
    label: "sqlserver-prod",
    type: "connection",
    connectionId: "conn",
    children: [openedLocalDb, unopenedLocalDb, linkedRoot],
  };

  return {
    root,
    openedLocalDb,
    unopenedLocalDb,
    localProcGroup,
    localTableGroup,
    linkedRoot,
    expandedLinkedServer,
    unexpandedLinkedServer,
    openedLinkedCatalog,
    closedLinkedCatalog,
    openedLinkedSchema,
    closedLinkedSchema,
    openedLinkedProcGroup,
    openedLinkedTableGroup,
    closedLinkedProcGroup,
    closedLinkedTableGroup,
  };
}

describe("sidebar linked-server search scope (#15665)", () => {
  it("remote search skips auto-discovery on linked-server containers and prunes unopened catalogs in opened-only mode", async () => {
    const tree = sqlServerTree({ closedCatalogHasStaleSchema: true });
    const loadedIds = new Set([tree.root.id, tree.openedLocalDb.id, tree.linkedRoot.id, tree.expandedLinkedServer.id, tree.openedLinkedCatalog.id]);
    const databaseScope = resolveSidebarSearchDatabaseScope(tree.root, {
      enabled: true,
      isChildrenLoaded: (id) => loadedIds.has(id),
      // Even when a local "master" tab is open, unopened linked-server catalogs
      // (whose runtime database is "master") must stay pruned.
      openDatabaseKeys: new Set(["conn\x00master"]),
    });

    const discoveredIds: string[] = [];
    const searchedIds: string[] = [];
    const onError = vi.fn();

    const results = await collectSidebarRemoteSearchResults({
      root: tree.root,
      connectionId: "conn",
      databaseScope,
      signal: new AbortController().signal,
      isSimpleParent: () => false,
      discover: async (node) => {
        discoveredIds.push(node.id);
        return node.children ?? [];
      },
      search: async (node) => {
        searchedIds.push(node.id);
        return [{ id: `${node.id}:hit`, label: "sp_orders", type: "procedure", connectionId: "conn", database: node.database }];
      },
      onError,
    });

    expect(discoveredIds).not.toContain(tree.linkedRoot.id);
    expect(discoveredIds).not.toContain(tree.expandedLinkedServer.id);
    expect(discoveredIds).not.toContain(tree.unexpandedLinkedServer.id);
    expect(discoveredIds).not.toContain(tree.openedLinkedCatalog.id);
    expect(discoveredIds).not.toContain(tree.closedLinkedCatalog.id);
    expect(discoveredIds).not.toContain(tree.unopenedLocalDb.id);
    expect(searchedIds).toEqual([tree.localProcGroup.id, tree.openedLinkedProcGroup.id]);
    expect(results.map((result) => result.parentNodeId)).toEqual([tree.localProcGroup.id, tree.openedLinkedProcGroup.id]);
    expect(onError).not.toHaveBeenCalled();
  });

  it("remote search in full scope never auto-discovers unexpanded linked servers while still searching pre-loaded linked catalogs", async () => {
    const tree = sqlServerTree({ closedCatalogHasStaleSchema: true });
    const discoveredIds: string[] = [];
    const searchedIds: string[] = [];

    await collectSidebarRemoteSearchResults({
      root: tree.root,
      connectionId: "conn",
      databaseScope: null,
      signal: new AbortController().signal,
      isSimpleParent: (node) => node.type === "schema" || node.type === "linked-server-schema",
      discover: async (node) => {
        discoveredIds.push(node.id);
        return node.children ?? [];
      },
      search: async (node) => {
        searchedIds.push(node.id);
        return [];
      },
      onError: vi.fn(),
    });

    expect(discoveredIds).not.toContain(tree.linkedRoot.id);
    expect(discoveredIds).not.toContain(tree.expandedLinkedServer.id);
    expect(discoveredIds).not.toContain(tree.unexpandedLinkedServer.id);
    expect(discoveredIds).not.toContain(tree.openedLinkedCatalog.id);
    expect(discoveredIds).not.toContain(tree.closedLinkedCatalog.id);
    expect(discoveredIds).toContain(tree.unopenedLocalDb.id);
    expect(searchedIds).toEqual([tree.openedLocalDb.children![0].id, tree.openedLinkedSchema.id, tree.closedLinkedSchema.id]);
  });

  it("remote search stops visiting discovered children when aborted mid-discover", async () => {
    const tree = sqlServerTree();
    const controller = new AbortController();
    const search = vi.fn(async () => []);

    const results = await collectSidebarRemoteSearchResults({
      root: tree.root,
      connectionId: "conn",
      databaseScope: null,
      signal: controller.signal,
      isSimpleParent: () => false,
      discover: async (node) => {
        if (node.id === tree.root.id) controller.abort();
        return node.children ?? [];
      },
      search,
      onError: vi.fn(),
    });

    expect(search).not.toHaveBeenCalled();
    expect(results).toEqual([]);
  });

  it("global index search excludes cached linked-server scopes for unopened catalogs and respects cancellation", async () => {
    const tree = sqlServerTree({ closedCatalogHasStaleSchema: true });
    const loadedIds = new Set([tree.root.id, tree.openedLocalDb.id, tree.linkedRoot.id, tree.expandedLinkedServer.id, tree.openedLinkedCatalog.id]);
    const openedOnlyScope = resolveSidebarSearchDatabaseScope(tree.root, {
      enabled: true,
      isChildrenLoaded: (id) => loadedIds.has(id),
      openDatabaseKeys: new Set(["conn\x00master"]),
    });

    const openedCachedScope: SidebarRegexIndexScope = {
      parentNodeId: tree.openedLinkedTableGroup.id,
      connectionId: "conn",
      database: "master",
      schema: tree.openedLinkedSchema.schema,
      nodeType: "group-tables",
      path: [tree.root, tree.linkedRoot, tree.expandedLinkedServer, tree.openedLinkedCatalog, tree.openedLinkedSchema, tree.openedLinkedTableGroup],
      entries: [{ name: "remote_opened_orders", table_type: "TABLE" }],
    };
    const closedCachedScope: SidebarRegexIndexScope = {
      parentNodeId: tree.closedLinkedTableGroup.id,
      connectionId: "conn",
      database: "master",
      schema: tree.closedLinkedSchema.schema,
      nodeType: "group-tables",
      path: [tree.root, tree.linkedRoot, tree.expandedLinkedServer, tree.closedLinkedCatalog, tree.closedLinkedSchema, tree.closedLinkedTableGroup],
      entries: [{ name: "remote_closed_orders", table_type: "TABLE" }],
    };
    const emptyPathCachedScope: SidebarRegexIndexScope = {
      parentNodeId: "conn:orphan:__tables",
      connectionId: "conn",
      database: "orphan",
      nodeType: "group-tables",
      path: [],
      entries: [{ name: "orphan_orders", table_type: "TABLE" }],
    };

    const discoveredIds: string[] = [];
    const indexedIds: string[] = [];
    const scopes = await collectSidebarGlobalSearchIndexes(
      {
        loadCachedScopes: async () => [openedCachedScope, closedCachedScope, emptyPathCachedScope],
        isIndexParent: (node) => sidebarIndexedObjectGroupTypes.has(node.type),
        discover: async (node) => {
          discoveredIds.push(node.id);
          return node.children ?? [];
        },
        loadIndex: async (node): Promise<TableInfo[]> => {
          indexedIds.push(node.id);
          return [{ name: `${node.id}:orders`, table_type: "TABLE" }];
        },
        onError: vi.fn(),
      },
      [tree.root],
      "conn",
      openedOnlyScope,
      () => false,
    );

    expect(discoveredIds).not.toContain(tree.linkedRoot.id);
    expect(discoveredIds).not.toContain(tree.expandedLinkedServer.id);
    expect(discoveredIds).not.toContain(tree.unexpandedLinkedServer.id);
    expect(discoveredIds).not.toContain(tree.openedLinkedCatalog.id);
    expect(discoveredIds).not.toContain(tree.closedLinkedCatalog.id);
    expect(indexedIds).toEqual([tree.localTableGroup.id, tree.openedLinkedTableGroup.id]);
    expect(scopes.map((scope) => scope.parentNodeId)).toEqual([tree.openedLinkedTableGroup.id, tree.localTableGroup.id]);

    // Full scope retains cached linked-server scopes and walks pre-loaded catalogs.
    const fullScopes = await collectSidebarGlobalSearchIndexes(
      {
        loadCachedScopes: async () => [openedCachedScope, closedCachedScope],
        isIndexParent: (node) => sidebarIndexedObjectGroupTypes.has(node.type),
        discover: async (node) => node.children ?? [],
        loadIndex: async (node): Promise<TableInfo[]> => [{ name: `${node.id}:orders`, table_type: "TABLE" }],
        onError: vi.fn(),
      },
      [tree.root],
      "conn",
      null,
      () => false,
    );
    expect(fullScopes.map((scope) => scope.parentNodeId).sort()).toEqual([tree.closedLinkedTableGroup.id, tree.localTableGroup.id, tree.openedLinkedTableGroup.id].sort());

    // Cancellation during discover stops traversal immediately.
    let cancelled = false;
    const loadIndex = vi.fn(async (): Promise<TableInfo[]> => []);
    await collectSidebarGlobalSearchIndexes(
      {
        loadCachedScopes: async () => [],
        isIndexParent: (node) => sidebarIndexedObjectGroupTypes.has(node.type),
        discover: async (node) => {
          if (node.id === tree.root.id) cancelled = true;
          return node.children ?? [];
        },
        loadIndex,
        onError: vi.fn(),
      },
      [tree.root],
      "conn",
      null,
      () => cancelled,
    );
    expect(loadIndex).not.toHaveBeenCalled();
  });
});
