import { describe, expect, it } from "vitest";
import type { TreeNode } from "@/types/database";
import {
  copyNameForTreeNode,
  isDirectNavigationTreeNode,
  isRepeatableNavigationTreeNode,
  normalizeSidebarTableDoubleClickAction,
  objectBrowserFilterForGroupNode,
  objectSourceKindForTreeNode,
  objectSourceTargetForTreeNode,
  packageMemberFocusForTreeNode,
  shouldActivateTreeNodeOnSingleClick,
  shouldBrowseObjectsOnDatabaseActivation,
  shouldOpenQueryOnTreeNodeActivation,
  shouldRunTreeNodeRowAction,
  sidebarTablePointerClickPolicy,
  sidebarTablePointerDoubleClickPolicy,
  treeNodeRowAction,
  treeNodeRowDoubleClickAction,
} from "@/lib/sidebar/treeNodeClick";

describe("treeNodeClick", () => {
  it("keeps extension groups and management leaves aligned with activation preferences", () => {
    expect(treeNodeRowAction("connection-extensions", true, "single")).toBe("toggle");
    expect(treeNodeRowAction("connection-extensions", true, "double")).toBe("none");
    expect(treeNodeRowDoubleClickAction("connection-extensions", false, "double", true)).toBe("toggle");
    for (const type of ["process-list", "server-dashboard"] as const) {
      expect(treeNodeRowAction(type, false, "single")).toBe("toggle");
      expect(treeNodeRowAction(type, false, "double")).toBe("none");
      expect(treeNodeRowDoubleClickAction(type, false, "double", false)).toBe("toggle");
    }
  });
  it("copies the raw Schema index name rather than its decorated tree label", () => {
    expect(copyNameForTreeNode({ id: "index", type: "index", objectScope: "schema", objectName: ' Ix (a)" ', label: ' Ix (a)"  (TABLE)', connectionId: "ob", database: "service" })).toBe(' Ix (a)" ');
  });
  it("opens DynamoDB tables in the document browser on single or double activation", () => {
    expect(treeNodeRowAction("dynamodb-table", false, "single", "dynamodb")).toBe("toggle");
    expect(treeNodeRowDoubleClickAction("dynamodb-table", false, "double", false, "dynamodb")).toBe("toggle");
  });

  it("opens the object browser for a database-level trigger group", () => {
    expect(objectBrowserFilterForGroupNode("group-triggers")).toBe("triggers");
  });

  it("keeps a table-scoped trigger group on its table instead of the database object browser", () => {
    expect(objectBrowserFilterForGroupNode("group-triggers", "orders")).toBeUndefined();
    // Double-click activation falls through to the table node's expand behavior.
    expect(treeNodeRowDoubleClickAction("group-triggers", true, "double", true, "mysql", false, false)).toBe("toggle");
  });

  it("opens synonym nodes as synonym source", () => {
    expect(objectSourceKindForTreeNode("synonym")).toBe("SYNONYM");
    expect(treeNodeRowAction("synonym", false)).toBe("open-source");
  });

  it("opens Oracle-family and Xugu type sources on single click", () => {
    expect(treeNodeRowAction("type", false, "single", "xugu")).toBe("open-source");
    for (const dbType of ["oracle", "oceanbase-oracle", "dameng"] as const) {
      expect(treeNodeRowAction("type", false, "single", dbType), dbType).toBe("open-source");
      expect(treeNodeRowAction("type-body", false, "single", dbType), dbType).toBe("open-source");
      expect(treeNodeRowAction("type", true, "single", dbType), dbType).toBe("toggle");
    }
    for (const dbType of ["postgres", "opengauss", "gaussdb", "kingbase", "vastbase"] as const) {
      expect(treeNodeRowAction("type", true, "single", dbType), String(dbType)).toBe("toggle");
      expect(treeNodeRowAction("type", false, "single", dbType), String(dbType)).toBe("none");
    }
    // Unknown connection type keeps the conservative no-action behavior.
    expect(treeNodeRowAction("type", false, "single", undefined)).toBe("none");
  });

  it("opens Oracle-family and Xugu type sources on double click", () => {
    expect(treeNodeRowDoubleClickAction("type", false, "double", false, "xugu")).toBe("open-source");
    for (const dbType of ["oracle", "oceanbase-oracle", "dameng"] as const) {
      expect(treeNodeRowDoubleClickAction("type", false, "double", false, dbType), dbType).toBe("open-source");
      expect(treeNodeRowDoubleClickAction("type-body", false, "double", false, dbType), dbType).toBe("open-source");
    }
    for (const dbType of ["postgres", "opengauss", "gaussdb", "kingbase", "vastbase"] as const) {
      expect(treeNodeRowDoubleClickAction("type", false, "double", true, dbType), String(dbType)).toBe("toggle");
      expect(treeNodeRowDoubleClickAction("type", false, "double", false, dbType), String(dbType)).toBe("none");
    }
    expect(treeNodeRowDoubleClickAction("type", false, "double", false, undefined)).toBe("none");
  });

  it("keeps source actions for non-type source nodes on PG-family databases", () => {
    for (const type of ["procedure", "function", "trigger", "sequence", "package", "package-body"] as const) {
      expect(treeNodeRowAction(type, false, "single", "postgres"), type).toBe("open-source");
    }
    expect(treeNodeRowAction("type-body", false, "single", "xugu")).toBe("open-source");
  });

  it("opens Consul navigation entries on one click regardless of object activation preference", () => {
    expect(isDirectNavigationTreeNode("consul-root")).toBe(true);
    expect(isDirectNavigationTreeNode("consul-overview")).toBe(true);
    expect(isDirectNavigationTreeNode("table")).toBe(false);
    expect(shouldActivateTreeNodeOnSingleClick("consul-root", "double")).toBe(true);
    expect(shouldActivateTreeNodeOnSingleClick("consul-overview", "double")).toBe(true);
    expect(shouldActivateTreeNodeOnSingleClick("table", "double")).toBe(false);
    expect(treeNodeRowAction("consul-root", false, "double")).toBe("toggle");
    expect(treeNodeRowAction("consul-overview", false, "double")).toBe("toggle");
  });

  it("opens Meilisearch system management as a direct leaf navigation entry", () => {
    expect(isDirectNavigationTreeNode("meilisearch-system")).toBe(true);
    expect(shouldActivateTreeNodeOnSingleClick("meilisearch-system", "double")).toBe(true);
    expect(treeNodeRowAction("meilisearch-system", false, "double")).toBe("toggle");
  });

  it("honors the sidebar single/double-click activation preference for native job admin nodes like user-admin", () => {
    for (const type of ["user-admin", "database-job-admin", "dameng-job-admin"] as const) {
      expect(isDirectNavigationTreeNode(type), type).toBe(false);
      expect(shouldActivateTreeNodeOnSingleClick(type, "single"), type).toBe(true);
      expect(shouldActivateTreeNodeOnSingleClick(type, "double"), type).toBe(false);
      expect(treeNodeRowAction(type, false, "single", "oracle"), type).toBe("toggle");
      expect(treeNodeRowDoubleClickAction(type, false, "single", false, "oracle"), type).toBe("none");
      expect(treeNodeRowAction(type, false, "double", "oracle"), type).toBe("none");
      expect(treeNodeRowDoubleClickAction(type, false, "double", false, "oracle"), type).toBe("toggle");
    }
  });

  it("opens etcd workspaces on one click regardless of object activation preference", () => {
    for (const type of ["etcd-root", "etcd-access-control", "etcd-dashboard"] as const) {
      expect(isDirectNavigationTreeNode(type), type).toBe(true);
      expect(shouldActivateTreeNodeOnSingleClick(type, "double"), type).toBe(true);
      const action = treeNodeRowAction(type, false, "double");
      expect(action, type).toBe("toggle");
      expect(isRepeatableNavigationTreeNode(type), type).toBe(true);
      expect(shouldRunTreeNodeRowAction(action, 2, isRepeatableNavigationTreeNode(type)), type).toBe(true);
      expect(shouldRunTreeNodeRowAction(action, 3, isRepeatableNavigationTreeNode(type)), type).toBe(true);
    }
  });

  it("keeps Nacos namespace and access-control navigation responsive during rapid row switching", () => {
    for (const type of ["nacos-namespace", "nacos-access-control"] as const) {
      expect(isDirectNavigationTreeNode(type), type).toBe(true);
      expect(shouldActivateTreeNodeOnSingleClick(type, "double"), type).toBe(true);
      const action = treeNodeRowAction(type, false, "double");
      expect(action, type).toBe("toggle");
      expect(isRepeatableNavigationTreeNode(type), type).toBe(true);
      expect(shouldRunTreeNodeRowAction(action, 2, isRepeatableNavigationTreeNode(type)), type).toBe(true);
    }

    expect(isRepeatableNavigationTreeNode("database")).toBe(false);
    expect(shouldRunTreeNodeRowAction("toggle", 2, false)).toBe(false);
  });

  it("opens the connection database browser only when the capability is enabled", () => {
    expect(treeNodeRowDoubleClickAction("connection", false, "single", true, "postgres", true)).toBe("open-database-browser");
    expect(treeNodeRowDoubleClickAction("connection", false, "double", true, "postgres", false)).toBe("toggle");
  });

  it("expands the connection node on double-click activation even when the database browser is available", () => {
    expect(treeNodeRowDoubleClickAction("connection", false, "double", true, "postgres", true)).toBe("toggle");
    expect(treeNodeRowDoubleClickAction("connection", false, "double", true, "mysql", true)).toBe("toggle");
    expect(treeNodeRowDoubleClickAction("connection", false, "double", false, "postgres", true)).toBe("none");
  });

  it("browses objects on single-click activation only when enabled", () => {
    expect(treeNodeRowAction("database", true, "single", "postgres", true, true, true)).toBe("open-object-browser-and-expand");
    expect(treeNodeRowAction("database", false, "single", "postgres", true, true)).toBe("open-object-browser");
    expect(treeNodeRowAction("schema", true, "single", "postgres", true, true, true)).toBe("open-object-browser-and-expand");
    expect(treeNodeRowAction("database", true, "single", "postgres", false, true)).toBe("toggle");
    expect(treeNodeRowAction("schema", true, "single", "postgres", false, true)).toBe("toggle");
  });

  it.each(["database", "schema", "mongo-db"] as const)("expands %s by default and preserves expansion when opted out", (type) => {
    expect(treeNodeRowAction(type, true, "single", "mysql", true, true)).toBe("open-object-browser-and-expand");
    expect(treeNodeRowAction(type, true, "single", "mysql", true, true, false)).toBe("open-object-browser");
    expect(treeNodeRowDoubleClickAction(type, true, "double", true, "mysql", false, true)).toBe("open-object-browser-and-expand");
    expect(treeNodeRowDoubleClickAction(type, true, "double", true, "mysql", false, true, false)).toBe("open-object-browser");
    for (const autoExpand of [false, true]) {
      expect(treeNodeRowAction(type, true, "single", "mysql", false, true, autoExpand)).toBe("toggle");
      expect(treeNodeRowDoubleClickAction(type, true, "double", true, "mysql", false, false, autoExpand)).toBe("toggle");
      expect(treeNodeRowAction(type, true, "single", "mysql", true, false, autoExpand)).toBe("toggle");
      expect(treeNodeRowDoubleClickAction(type, false, "double", true, "mysql", false, true, autoExpand)).toBe("toggle");
      expect(treeNodeRowAction(type, false, "single", "mysql", true, true, autoExpand)).toBe("open-object-browser");
      expect(treeNodeRowDoubleClickAction(type, true, "double", false, "mysql", false, true, autoExpand)).toBe("open-object-browser");
    }
  });

  it("keeps the first click selection-only in double-click activation", () => {
    expect(treeNodeRowAction("database", true, "double", "postgres", true, true)).toBe("none");
    expect(treeNodeRowAction("schema", true, "double", "postgres", true, true)).toBe("none");
    expect(treeNodeRowAction("database", true, "double", "postgres", false, true)).toBe("none");
  });

  it("does not run a second database action after single-click activation", () => {
    expect(treeNodeRowDoubleClickAction("database", true, "single", true, "postgres", false, true)).toBe("none");
    expect(treeNodeRowDoubleClickAction("database", true, "single", true, "postgres", false, false)).toBe("none");
    expect(treeNodeRowDoubleClickAction("schema", true, "single", true, "postgres", false, true)).toBe("none");
  });

  it("browses objects on double-click activation only when enabled", () => {
    expect(treeNodeRowDoubleClickAction("database", true, "double", true, "postgres", false, true, true)).toBe("open-object-browser-and-expand");
    expect(treeNodeRowDoubleClickAction("schema", true, "double", false, "postgres", false, true)).toBe("open-object-browser");
    expect(treeNodeRowDoubleClickAction("database", true, "double", true, "postgres", false, false)).toBe("toggle");
    expect(treeNodeRowDoubleClickAction("schema", true, "double", false, "postgres", false, false)).toBe("none");
  });

  it("falls back to expansion when object browsing is unsupported", () => {
    expect(treeNodeRowAction("database", true, "single", "postgres", true, false)).toBe("toggle");
    expect(treeNodeRowAction("database", true, "double", "postgres", true, false)).toBe("none");
    expect(treeNodeRowDoubleClickAction("database", false, "double", true, "postgres", false, true)).toBe("toggle");
  });

  it("does not route non-database nodes through the database activation switch", () => {
    expect(treeNodeRowAction("table", false, "single", "postgres", true, true)).toBe("open-data");
    expect(treeNodeRowAction("table", false, "double", "postgres", true, true)).toBe("none");
    expect(shouldBrowseObjectsOnDatabaseActivation("table", true)).toBe(false);
    expect(shouldBrowseObjectsOnDatabaseActivation("database", true)).toBe(true);
    expect(shouldBrowseObjectsOnDatabaseActivation("database", false)).toBe(false);
    expect(shouldBrowseObjectsOnDatabaseActivation("mongo-db", true)).toBe(true);
    expect(shouldBrowseObjectsOnDatabaseActivation("object-browser", true)).toBe(false);
    expect(treeNodeRowDoubleClickAction("object-browser", true, "double", false, "postgres", false, false)).toBe("open-object-browser");
  });

  it("opens the MongoDB object browser from mongo-db nodes like SQL databases", () => {
    expect(treeNodeRowAction("mongo-db", true, "single", "mongodb", true, true, true)).toBe("open-object-browser-and-expand");
    expect(treeNodeRowAction("mongo-db", true, "single", "mongodb", false, true)).toBe("toggle");
    expect(treeNodeRowDoubleClickAction("mongo-db", true, "single", true, "mongodb", false, true)).toBe("none");
    expect(treeNodeRowDoubleClickAction("mongo-db", true, "double", true, "mongodb", false, true, true)).toBe("open-object-browser-and-expand");
  });

  it("expands package containers while preserving source behavior for leaf packages", () => {
    expect(treeNodeRowAction("package", true)).toBe("toggle");
    expect(treeNodeRowAction("package", false)).toBe("open-source");
  });

  it("toggles an expandable Xugu type node before opening its source", () => {
    expect(treeNodeRowAction("type", true, "single", "xugu")).toBe("toggle");
    expect(treeNodeRowAction("type", false, "single", "xugu")).toBe("open-source");
  });

  it("routes package members to their owning package body", () => {
    expect(
      objectSourceTargetForTreeNode({
        id: "pkg:member",
        label: "calculate(p_value IN INT)",
        type: "function",
        objectName: "calculate",
        parentName: "business_api",
        parentSchema: "app_schema",
        parentType: "package",
        schema: "ignored_schema",
        signature: "p_value IN INT",
      }),
    ).toEqual({
      name: "business_api",
      schema: "app_schema",
      objectType: "PACKAGE_BODY",
    });
  });

  it("keeps the member signature out of the package body source identity", () => {
    const member: TreeNode = {
      id: "pkg:member",
      label: "calculate(p_value IN INT)",
      type: "function",
      objectName: "calculate",
      parentName: "business_api",
      parentSchema: "app_schema",
      parentType: "package",
      schema: "ignored_schema",
      signature: "p_value IN INT",
    };
    // Same package body for every member: one tab, not one per overload.
    expect(objectSourceTargetForTreeNode(member)?.signature).toBeUndefined();
    expect(packageMemberFocusForTreeNode(member)).toEqual({ name: "calculate", kind: "function", signature: "p_value IN INT" });
  });

  it("reports no package member focus for a standalone routine", () => {
    expect(packageMemberFocusForTreeNode({ id: "proc", label: "standalone_proc", type: "procedure", schema: "app" })).toBeNull();
  });

  it("routes the package body action to the owning package source", () => {
    expect(
      objectSourceTargetForTreeNode({
        id: "pkg:body",
        label: "business_api",
        type: "package-body",
        objectName: "business_api",
        schema: "app_schema",
      }),
    ).toEqual({
      name: "business_api",
      schema: "app_schema",
      objectType: "PACKAGE_BODY",
      signature: undefined,
    });
  });

  it("keeps standalone routine source routing unchanged", () => {
    expect(objectSourceTargetForTreeNode({ id: "proc", label: "standalone_proc", type: "procedure", schema: "app" })).toEqual({
      name: "standalone_proc",
      schema: "app",
      objectType: "PROCEDURE",
      signature: undefined,
    });
  });

  it("does not reinterpret unrelated parent metadata as a package member", () => {
    expect(objectSourceTargetForTreeNode({ id: "routine", label: "child_routine", type: "function", schema: "app", parentName: "other_parent" })).toEqual({
      name: "child_routine",
      schema: "app",
      objectType: "FUNCTION",
      signature: undefined,
    });
  });

  it("opens MongoDB fields in the collection browser once per activation", () => {
    expect(treeNodeRowAction("column", false, "single", "mongodb")).toBe("open-mongo-field");
    expect(treeNodeRowDoubleClickAction("column", false, "single", false, "mongodb")).toBe("none");
    expect(treeNodeRowAction("column", false, "double", "mongodb")).toBe("none");
    expect(treeNodeRowDoubleClickAction("column", false, "double", false, "mongodb")).toBe("open-mongo-field");
  });

  it("keeps column single-click navigation and opens structure editor on double click", () => {
    expect(treeNodeRowAction("column", false, "single")).toBe("locate-column");
    expect(treeNodeRowAction("column", false, "double")).toBe("none");
    expect(treeNodeRowDoubleClickAction("column", false, "single")).toBe("open-structure-editor");
    expect(treeNodeRowDoubleClickAction("column", false, "double")).toBe("open-structure-editor");
    expect(treeNodeRowDoubleClickAction("index", false, "single")).toBe("open-structure-editor");
    expect(treeNodeRowDoubleClickAction("index", false, "double")).toBe("open-structure-editor");
  });

  it("opens the query page on activation only for sql-backed connection scopes", () => {
    for (const type of ["connection", "database", "schema", "mongo-db"] as const) {
      expect(shouldOpenQueryOnTreeNodeActivation({ type, connectionId: "c1" }, "postgres", true), type).toBe(true);
    }
    expect(shouldOpenQueryOnTreeNodeActivation({ type: "connection", connectionId: "c1" }, "mongodb", true)).toBe(true);
    expect(shouldOpenQueryOnTreeNodeActivation({ type: "connection", connectionId: "c1" }, "postgres", false)).toBe(false);
    expect(shouldOpenQueryOnTreeNodeActivation({ type: "connection" }, "postgres", true)).toBe(false);
  });

  it("keeps specialized workbench connections out of the query-on-activation path", () => {
    for (const dbType of ["nacos", "consul", "hbase", "zookeeper", "plugin", "mq", "mqtt", "meilisearch", "salesforce"] as const) {
      expect(shouldOpenQueryOnTreeNodeActivation({ type: "connection", connectionId: "c1" }, dbType, true), dbType).toBe(false);
      expect(shouldOpenQueryOnTreeNodeActivation({ type: "database", connectionId: "c1" }, dbType, true), dbType).toBe(false);
    }
    // Object rows and connection-less nodes never hijack activation either.
    expect(shouldOpenQueryOnTreeNodeActivation({ type: "table", connectionId: "c1" }, "postgres", true)).toBe(false);
    expect(shouldOpenQueryOnTreeNodeActivation({ type: "nacos-namespace" }, "nacos", true)).toBe(false);
    expect(shouldOpenQueryOnTreeNodeActivation({ type: "connection" }, undefined, true)).toBe(false);
  });

  it("normalizes the sidebar table double-click action and its legacy boolean", () => {
    expect(normalizeSidebarTableDoubleClickAction("default")).toBe("default");
    expect(normalizeSidebarTableDoubleClickAction("new-tab")).toBe("new-tab");
    expect(normalizeSidebarTableDoubleClickAction("structure")).toBe("structure");
    expect(normalizeSidebarTableDoubleClickAction(undefined, true)).toBe("new-tab");
    expect(normalizeSidebarTableDoubleClickAction(undefined, false)).toBe("default");
    expect(normalizeSidebarTableDoubleClickAction("structure", true)).toBe("structure");
    for (const invalid of ["open", "", 0, 1, null, {}]) {
      expect(normalizeSidebarTableDoubleClickAction(invalid)).toBe("default");
    }
  });

  it("maps sidebar table double-click preferences to pointer click and double-click policies", () => {
    expect(sidebarTablePointerClickPolicy("default")).toBe("default");
    expect(sidebarTablePointerClickPolicy("new-tab")).toBe("locate-only");
    expect(sidebarTablePointerClickPolicy("structure")).toBe("locate-only");

    expect(sidebarTablePointerDoubleClickPolicy("default", true)).toBe("default");
    expect(sidebarTablePointerDoubleClickPolicy("default", false)).toBe("default");
    expect(sidebarTablePointerDoubleClickPolicy("new-tab", true)).toBe("open-data-reuse");
    expect(sidebarTablePointerDoubleClickPolicy("new-tab", false)).toBe("open-data-reuse");
    expect(sidebarTablePointerDoubleClickPolicy("structure", true)).toBe("open-structure");
    expect(sidebarTablePointerDoubleClickPolicy("structure", false)).toBe("open-data-reuse");
  });
});
