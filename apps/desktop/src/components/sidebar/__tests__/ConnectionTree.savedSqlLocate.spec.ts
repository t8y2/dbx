import { computed, nextTick, ref } from "vue";
import { describe, expect, it, vi } from "vitest";
import { compileConnectionTreeTestScript } from "./connectionTreeTestScript";
import { flattenTree } from "@/composables/useFlatTree";
import { activeTabSidebarTarget, expandSidebarLocatePath, findNodePathForTarget, findSidebarConnectionNode, findSidebarNodeForTarget } from "@/lib/sidebar/sidebarActiveTabTarget";
import { connectionShouldDiscoverJdbcSchemas, connectionUsesConnectionRootSchemaMode, connectionUsesDatabaseObjectTreeMode, effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { usesTreeSchemaMode } from "@/lib/database/databaseFeatureSupport";
import { normalizeLocateCandidate, queryContextTargetFromCandidate, queryCursorTableCandidate, resolveConnectionRootLocateSchema, resolveLoadedLocateTarget, sidebarLocateSchema } from "@/lib/sql/queryCursorTableTarget";
import type { QueryTab, SavedSqlFile, TreeNode } from "@/types/database";

const script = compileConnectionTreeTestScript(["locateTabInSidebarTarget", "ensureTreeLoadedForTarget", "tableTargetFromCandidate", "tableLocateCandidateFromTarget", "findDorisCatalogNode", "findDatabaseNode", "sameTreeName", "expandSidebarNodePath"]);

describe("ConnectionTree saved SQL locate entry", () => {
  it.each([undefined, "external"])("reconnects the library and locates the file without changing the execution target (catalog: %s)", async (catalog) => {
    const saved = { id: "saved", name: "report.sql", connectionId: "saved-connection", database: "reports", catalog, sql: "SELECT 1" } as SavedSqlFile;
    const tab = { id: "tab", mode: "query", savedSqlId: saved.id, connectionId: "editor-connection", database: "editor-db", sql: "SELECT 2" } as QueryTab;
    const originalTab = { ...tab };
    const originalSaved = { ...saved };
    const connectionId = saved.connectionId;
    const database: TreeNode = { id: "database", type: "database", label: "reports", connectionId, database: saved.database, catalog };
    const root: TreeNode = { id: connectionId, type: "connection", label: "Connection", connectionId };
    const config = { id: connectionId, db_type: catalog ? "doris" : "mysql" };
    const file: TreeNode = { id: "file", type: "saved-sql-file", label: saved.name, connectionId, savedSqlId: saved.id };
    const loadContents = vi.fn(async () => {
      database.children = [{ id: "queries", type: "saved-sql-root", label: "Queries", connectionId, children: [file] }];
    });
    const store = {
      treeNodes: [root],
      connectedIds: new Set<string>(),
      getConfig: vi.fn(() => config),
      connect: vi.fn(async () => {
        store.connectedIds.add(connectionId);
      }),
      loadDatabases: vi.fn(async () => {
        root.children = catalog ? [{ id: "catalog", type: "doris-catalog", label: catalog, catalog, connectionId, children: [database] }] : [database];
      }),
      loadTables: loadContents,
      loadDorisCatalogTables: loadContents,
      canUseLoadedTreeNodeToggle: (node: TreeNode) => !!node.children?.length,
      revealRelationalNavigationPath: vi.fn(),
      selectedTreeNodeId: "",
      selectedTreeNodeIds: [] as string[],
      treeSelectionAnchorId: "",
      connectionMultiSelectActive: true,
    };
    const cursorCandidate = vi.fn(queryCursorTableCandidate);
    const scroll = vi.fn();
    const flash = vi.fn();
    const bindings = {
      store,
      savedSqlStore: { getFile: (id: string) => (id === saved.id ? saved : undefined) },
      activeTabSidebarTarget,
      queryCursorTableCandidate: cursorCandidate,
      queryContextTargetFromCandidate,
      normalizeLocateCandidate,
      resolveConnectionRootLocateSchema,
      resolveLoadedLocateTarget,
      sidebarLocateSchema,
      effectiveDatabaseTypeForConnection,
      connectionUsesConnectionRootSchemaMode,
      connectionUsesDatabaseObjectTreeMode,
      connectionShouldDiscoverJdbcSchemas,
      usesTreeSchemaMode,
      findNodePathForTarget,
      findSidebarConnectionNode,
      findSidebarNodeForTarget,
      expandSidebarLocatePath,
      nextTick,
      isRootListPartial: ref(false),
      flatNodes: computed(() => flattenTree(store.treeNodes)),
      scrollToSidebarNode: scroll,
      flashSidebarNode: flash,
      toast: vi.fn(),
      t: (key: string) => key,
    };
    const locate = new Function(...Object.keys(bindings), `${script}; return locateTabInSidebarTarget;`)(...Object.values(bindings));
    await locate(tab, "center");
    expect(store.connect).toHaveBeenCalledExactlyOnceWith(config);
    expect(store.loadDatabases).toHaveBeenCalledExactlyOnceWith(connectionId, undefined);
    expect(store.connectedIds.has(tab.connectionId)).toBe(false);
    expect(loadContents).toHaveBeenCalledOnce();
    expect(cursorCandidate).not.toHaveBeenCalled();
    expect(store.selectedTreeNodeIds).toEqual([file.id]);
    expect(store.selectedTreeNodeId).toBe(file.id);
    expect(scroll).toHaveBeenCalledExactlyOnceWith(file.id, { align: "center" });
    expect(flash).toHaveBeenCalledExactlyOnceWith(file.id);
    expect(tab).toEqual(originalTab);
    expect(saved).toEqual(originalSaved);
  });
});
