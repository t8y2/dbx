import { syncPinnedTreeNodeStateInPlace, treeNodePinKey } from "@/lib/app/pinnedItems";
import { describe, expect, it } from "vitest";
import {
  appendTableTreeLoadMoreNode,
  buildGroupedObjectTreeNodes,
  buildObjectGroupPlaceholderNodes,
  buildSimpleObjectTreeNodes,
  buildTableTreeNodes,
  mergeTableInfosIntoObjects,
  mergeTableTreePageChildren,
  partitionPageTables,
  tablePageRowAnchorKey,
  tablePartitionGroups,
  syncTablePartitionGroups,
  withoutTableTreeLoadMoreNodes,
} from "@/lib/table/tableTree";
import type { ObjectInfo, TableInfo, TreeNode } from "@/types/database";
import { decorateDatabaseSavedSqlTreeNodes } from "@/lib/savedSql/savedSqlDatabaseTree";
import { objectSourceTargetForTreeNode } from "@/lib/sidebar/treeNodeClick";

const context = {
  nodeId: "connection:db",
  connectionId: "connection",
  database: "db",
};

describe("table order after incremental loads", () => {
  it("uses the merged name order when a newly located table belongs before existing rows", () => {
    const current = buildTableTreeNodes({
      ...context,
      tables: [
        { name: "orders_10", table_type: "TABLE" },
        { name: "users", table_type: "TABLE" },
      ],
    });
    const page = buildTableTreeNodes({ ...context, tables: [{ name: "orders_2", table_type: "TABLE" }] });
    syncPinnedTreeNodeStateInPlace(current, new Set());

    const merged = mergeTableTreePageChildren(current, page, context.connectionId, context.database);
    syncPinnedTreeNodeStateInPlace(merged, new Set([treeNodePinKey(current[1]!)]));
    expect(merged.map((node) => node.label)).toEqual(["users", "orders_2", "orders_10"]);
    syncPinnedTreeNodeStateInPlace(merged, new Set());
    expect(merged.map((node) => node.label)).toEqual(["orders_2", "orders_10", "users"]);
  });

  it("reorders late partitions without moving them out of their parent", () => {
    const current = buildTableTreeNodes({
      ...context,
      tables: [
        { name: "meters", table_type: "STABLE" },
        { name: "meter_10", table_type: "TABLE", parent_name: "meters" },
      ],
    });
    syncPinnedTreeNodeStateInPlace(current, new Set());
    const page = buildTableTreeNodes({ ...context, tables: [{ name: "meter_2", table_type: "TABLE", parent_name: "meters" }] });
    const merged = mergeTableTreePageChildren(current, page, context.connectionId, context.database);
    syncPinnedTreeNodeStateInPlace(merged, new Set());
    expect(merged.map((node) => node.label)).toEqual(["meters"]);
    expect(tablePartitionGroups(merged[0])[0].children?.map((node) => node.label)).toEqual(["meter_2", "meter_10"]);
  });
});

describe("case-sensitive database objects", () => {
  it.each(["oracle", "oceanbase-oracle", "dameng"] as const)("preserves schema index identities in both %s layouts", (databaseType) => {
    const objects: ObjectInfo[] = [{ name: " Ix (a) ", object_type: "INDEX", schema: " Index Owner ", parent_schema: "Table Owner", parent_name: " T(a) " }];
    const simple = buildSimpleObjectTreeNodes({ ...context, databaseType, objects });
    const grouped = buildGroupedObjectTreeNodes({ ...context, databaseType, objects }).find((group) => group.type === "group-database-indexes")?.children;
    for (const nodes of [simple, grouped]) {
      expect(nodes).toHaveLength(1);
      expect(nodes?.[0]).toMatchObject({ type: "index", objectScope: "schema", objectName: " Ix (a) ", schema: " Index Owner ", parentSchema: "Table Owner", parentName: " T(a) " });
    }
  });

  it("keeps space-padded table identifiers as separate tree nodes", () => {
    const nodes = buildTableTreeNodes({
      ...context,
      tables: [
        { name: " orders", table_type: "BASE TABLE" },
        { name: "orders", table_type: "BASE TABLE" },
      ],
    });

    expect(nodes.map((node) => node.tableName)).toEqual(expect.arrayContaining([" orders", "orders"]));
    expect(new Set(nodes.map((node) => node.id)).size).toBe(2);
  });

  it("keeps space-padded table identifiers as separate nodes in non-MySQL dialects too", () => {
    const nodes = buildTableTreeNodes({
      ...context,
      schema: " public ",
      tables: [
        { name: " orders ", table_type: "BASE TABLE" },
        { name: "orders", table_type: "BASE TABLE" },
      ],
    });

    expect(nodes.map((node) => node.label)).toEqual([" orders ", "orders"]);
    expect(nodes.map((node) => node.tableName)).toEqual([" orders ", "orders"]);
    expect(nodes.map((node) => node.schema)).toEqual([" public ", " public "]);
    expect(new Set(nodes.map((node) => node.id)).size).toBe(2);
  });

  it.each(["mysql", "doris", "starrocks", "goldendb"] as const)("keeps space-padded table identifiers through the %s grouped object tree", (databaseType) => {
    const objects: ObjectInfo[] = [
      { name: " orders ", object_type: "TABLE", schema: " app " },
      { name: "orders", object_type: "TABLE", schema: " app " },
    ];

    const grouped = buildGroupedObjectTreeNodes({ ...context, schema: "app", objects, databaseType });
    const tableGroup = grouped.find((node) => node.type === "group-tables");

    expect(tableGroup?.children?.map((node) => [node.tableName, node.schema, node.label])).toEqual([
      [" orders ", " app ", " orders "],
      ["orders", " app ", "orders"],
    ]);
    expect(new Set(tableGroup?.children?.map((node) => node.id) ?? []).size).toBe(2);
  });

  it("keeps space-padded table identifiers through a non-MySQL grouped object tree", () => {
    const objects: ObjectInfo[] = [
      { name: " orders ", object_type: "TABLE", schema: " Mixed " },
      { name: "orders", object_type: "TABLE", schema: " Mixed " },
    ];

    const grouped = buildGroupedObjectTreeNodes({ ...context, schema: "Mixed", objects, databaseType: "oceanbase-oracle" });
    const tableGroup = grouped.find((node) => node.type === "group-tables");

    expect(tableGroup?.objectCount).toBe(2);
    expect(tableGroup?.children?.map((node) => [node.tableName, node.schema])).toEqual([
      [" orders ", " Mixed "],
      ["orders", " Mixed "],
    ]);
  });

  it("merges table metadata without folding a space-padded identifier", () => {
    const tables: TableInfo[] = [
      { name: " orders ", table_type: "TABLE" },
      { name: "orders", table_type: "TABLE" },
    ];

    const merged = mergeTableInfosIntoObjects([], tables, "app");

    expect(merged.map((object) => object.name)).toEqual([" orders ", "orders"]);
    expect(merged.map((object) => object.schema)).toEqual(["app", "app"]);
  });

  it("publishes each changed partition group once per page while retaining exact identities", () => {
    const current = buildTableTreeNodes({
      ...context,
      tables: [
        { name: "stable", table_type: "STABLE" },
        { name: "child_0", table_type: "TABLE", parent_name: "stable" },
      ],
    });
    const group = tablePartitionGroups(current[0])[0];
    let children = group.children;
    let publications = 0;
    Object.defineProperty(group, "children", {
      configurable: true,
      get: () => children,
      set: (value: TreeNode[]) => {
        publications++;
        children = value;
      },
    });
    const names = [...Array.from({ length: 200 }, (_, i) => `child_${200 - i}`), "Foo", "foo", "child_0"];
    const page = buildTableTreeNodes({ ...context, tables: names.map((name) => ({ name, table_type: "TABLE", parent_name: "stable" })) });
    mergeTableTreePageChildren(current, page, context.connectionId, context.database);
    expect(publications).toBe(1);
    expect(group.objectCount).toBe(203);
    expect(new Set(children?.map((child) => child.label))).toEqual(new Set(["child_0", ...names]));
    expect(children?.slice(0, 3).map((child) => child.label)).toEqual(["child_0", "child_1", "child_2"]);
    expect(children?.slice(-2).map((child) => child.label)).toEqual(["Foo", "foo"]);
  });

  it("retains all 12722 child identities across decorated thousand-row TDengine pages", () => {
    const expected = new Map<string, string[]>();
    const rows: TableInfo[] = [];
    for (const [parent, count] of [
      ["stable_a", 5476],
      ["stable_b", 7246],
    ] as const) {
      const names = Array.from({ length: count }, (_, index) => `${parent}_${String(index).padStart(5, "0")}`);
      expected.set(parent, names);
      rows.push({ name: parent, table_type: "STABLE" }, ...names.map((name) => ({ name, table_type: "TABLE", parent_name: parent })));
    }
    let current: TreeNode[] = [];
    for (let offset = 0; offset < rows.length; offset += 1000) {
      const page = buildTableTreeNodes({ ...context, tables: rows.slice(offset, offset + 1000) });
      current = mergeTableTreePageChildren(current, page, context.connectionId, context.database);
      current = decorateDatabaseSavedSqlTreeNodes(current, new Map(), current);
    }
    expect(current.map((node) => node.label)).toEqual([...expected.keys()]);
    for (const node of current) {
      const group = tablePartitionGroups(node)[0];
      expect(group.children?.map((child) => child.label)).toEqual(expected.get(node.label));
      expect(new Set(group.children?.map((child) => child.id)).size).toBe(expected.get(node.label)!.length);
      expect(group.objectCount).toBe(expected.get(node.label)!.length);
    }
  });

  const views: ObjectInfo[] = [
    { name: "dbx_issue4529_case_V1", object_type: "VIEW", schema: "dbx_test" },
    { name: "dbx_issue4529_case_v1", object_type: "VIEW", schema: "dbx_test" },
  ];

  it("keeps table metadata entries whose names differ only by case", () => {
    const tables: TableInfo[] = views.map((view) => ({ name: view.name, table_type: "VIEW", comment: null }));

    const merged = mergeTableInfosIntoObjects([], tables, "dbx_test");

    expect(merged.map((object) => object.name)).toEqual(["dbx_issue4529_case_V1", "dbx_issue4529_case_v1"]);
  });

  it("keeps simple tree nodes whose names differ only by case", () => {
    const nodes = buildSimpleObjectTreeNodes({ ...context, schema: "dbx_test", objects: views });

    expect(nodes.map((node) => node.label)).toEqual(["dbx_issue4529_case_V1", "dbx_issue4529_case_v1"]);
    expect(new Set(nodes.map((node) => node.id)).size).toBe(2);
  });

  it("keeps grouped tree nodes whose names differ only by case", () => {
    const groups = buildGroupedObjectTreeNodes({ ...context, schema: "dbx_test", objects: views });
    const viewGroup = groups.find((node) => node.type === "group-views");

    expect(viewGroup?.objectCount).toBe(2);
    expect(viewGroup?.children?.map((node) => node.label)).toEqual(["dbx_issue4529_case_V1", "dbx_issue4529_case_v1"]);
    expect(new Set(viewGroup?.children?.map((node) => node.id) ?? []).size).toBe(2);
  });

  it("preserves view validity in simple and grouped trees", () => {
    const objects: ObjectInfo[] = [
      { name: "VALID_VIEW", object_type: "VIEW", schema: "dbx_test", valid: true },
      { name: "INVALID_VIEW", object_type: "VIEW", schema: "dbx_test", valid: false },
    ];

    const simple = buildSimpleObjectTreeNodes({ ...context, schema: "dbx_test", objects });
    expect(simple.map((node) => node.valid)).toEqual([false, true]);

    const grouped = buildGroupedObjectTreeNodes({ ...context, schema: "dbx_test", objects });
    expect(grouped.find((node) => node.type === "group-views")?.children?.map((node) => node.valid)).toEqual([false, true]);
  });

  it("preserves view validity when building the table-like tree path", () => {
    const tables: TableInfo[] = [
      { name: "VALID_VIEW", table_type: "VIEW", valid: true },
      { name: "INVALID_VIEW", table_type: "VIEW", valid: false },
    ];
    const nodes = buildTableTreeNodes({
      ...context,
      schema: "dbx_test",
      tables,
    });

    expect(nodes.map((node) => node.valid)).toEqual([false, true]);

    const grouped = buildGroupedObjectTreeNodes({
      ...context,
      schema: "dbx_test",
      objects: mergeTableInfosIntoObjects([], tables, "dbx_test"),
    });
    expect(grouped.find((node) => node.type === "group-views")?.children?.map((node) => node.valid)).toEqual([false, true]);
  });

  it("stores the canonical table name separately from the display label", () => {
    const nodes = buildTableTreeNodes({
      ...context,
      schema: "public",
      tables: [
        { name: "users", table_type: "BASE TABLE" },
        { name: "active_users", table_type: "VIEW" },
      ],
    });
    const table = nodes.find((node) => node.type === "table");
    const view = nodes.find((node) => node.type === "view");

    expect(table).toMatchObject({ type: "table", label: "users", tableName: "users" });
    expect(view).toMatchObject({ type: "view", label: "active_users" });
    expect(view?.tableName).toBeUndefined();
  });

  it("keeps table nodes whose names differ only by case across pages", () => {
    const firstPage = buildTableTreeNodes({
      ...context,
      schema: "dbx_test",
      tables: [{ name: "dbx_issue4529_case_T1", table_type: "BASE TABLE", comment: null }],
    });
    const secondPage = buildTableTreeNodes({
      ...context,
      schema: "dbx_test",
      tables: [{ name: "dbx_issue4529_case_t1", table_type: "BASE TABLE", comment: null }],
    });

    const merged = mergeTableTreePageChildren(firstPage, secondPage, context.connectionId, context.database);

    expect(merged.map((node) => node.label)).toEqual(["dbx_issue4529_case_T1", "dbx_issue4529_case_t1"]);
  });
});

describe("PostgreSQL overloaded routines", () => {
  it("keeps routines with the same name distinct by identity arguments", () => {
    const objects: ObjectInfo[] = [
      { name: "calc", object_type: "FUNCTION", schema: "public", signature: "integer" },
      { name: "calc", object_type: "FUNCTION", schema: "public", signature: "integer, integer" },
      { name: "calc", object_type: "FUNCTION", schema: "public", signature: "numeric" },
    ];

    const nodes = buildSimpleObjectTreeNodes({ ...context, schema: "public", objects });

    expect(nodes.map((node) => ({ label: node.label, objectName: node.objectName, signature: node.signature }))).toEqual(
      expect.arrayContaining([
        { label: "calc(integer)", objectName: "calc", signature: "integer" },
        { label: "calc(integer, integer)", objectName: "calc", signature: "integer, integer" },
        { label: "calc(numeric)", objectName: "calc", signature: "numeric" },
      ]),
    );
    expect(new Set(nodes.map((node) => node.id)).size).toBe(3);
  });

  it("keeps grouped routine nodes distinct by identity arguments", () => {
    const objects: ObjectInfo[] = [
      { name: "calc", object_type: "FUNCTION", schema: "public", signature: "integer" },
      { name: "calc", object_type: "FUNCTION", schema: "public", signature: "integer, integer" },
      { name: "calc", object_type: "FUNCTION", schema: "public", signature: "numeric" },
    ];

    const groups = buildGroupedObjectTreeNodes({ ...context, schema: "public", objects });
    const functionGroup = groups.find((node) => node.type === "group-functions");

    expect(functionGroup?.children?.map((node) => ({ label: node.label, objectName: node.objectName, signature: node.signature }))).toEqual([
      { label: "calc(integer)", objectName: "calc", signature: "integer" },
      { label: "calc(integer, integer)", objectName: "calc", signature: "integer, integer" },
      { label: "calc(numeric)", objectName: "calc", signature: "numeric" },
    ]);
    expect(new Set(functionGroup?.children?.map((node) => node.id) ?? []).size).toBe(3);
  });
});

describe("Oracle sequence identifiers", () => {
  it.each(["simple", "grouped"] as const)("keeps quoted names and owners distinct in the %s tree", (layout) => {
    const objects = ["Seq", " Seq ", " "].map((name) => ({ name, schema: " Owner ", object_type: "SEQUENCE" }));
    const options = { ...context, objects, databaseType: "oracle" as const };
    const nodes = layout === "simple" ? buildSimpleObjectTreeNodes(options) : buildGroupedObjectTreeNodes(options).flatMap((group) => group.children ?? []);
    expect(new Set(nodes.map((node) => node.id)).size).toBe(3);
    expect(new Set(nodes.map((node) => node.objectName))).toEqual(new Set(objects.map((object) => object.name)));
    expect(nodes.every((node) => node.schema === " Owner " && node.type === "sequence")).toBe(true);
  });
});

describe("Kingbase overloaded procedures", () => {
  it.each(["simple", "grouped"] as const)("keeps missing routine signatures and empty non-routine signatures absent in the %s tree", (layout) => {
    const objects: ObjectInfo[] = [
      { name: "unknown", object_type: "PROCEDURE", schema: "app", signature: null },
      { name: "orders_view", object_type: "VIEW", schema: "app", signature: "" },
      { name: "orders_seq", object_type: "SEQUENCE", schema: "app", signature: "" },
    ];
    const options = { ...context, schema: "app", objects, databaseType: "kingbase" as const };
    const nodes = layout === "simple" ? buildSimpleObjectTreeNodes(options) : buildGroupedObjectTreeNodes(options).flatMap((group) => group.children ?? []);

    expect(nodes).toHaveLength(3);
    expect(nodes.every((node) => node.signature === undefined)).toBe(true);
  });

  it.each(["simple", "grouped"] as const)("preserves overloads and the zero-argument signature in the %s tree", (layout) => {
    const objects: ObjectInfo[] = [
      { name: "run", object_type: "PROCEDURE", schema: "app", signature: "" },
      { name: "run", object_type: "PROCEDURE", schema: "app", signature: "v integer" },
      { name: "run", object_type: "PROCEDURE", schema: "app", signature: "v text" },
      { name: "run", object_type: "PROCEDURE", schema: "app", signature: "v text" },
    ];
    const options = { ...context, schema: "app", objects, databaseType: "kingbase" as const };
    const nodes = layout === "simple" ? buildSimpleObjectTreeNodes(options) : buildGroupedObjectTreeNodes(options).find((node) => node.type === "group-procedures")!.children!;

    expect(nodes).toHaveLength(3);
    expect(new Set(nodes.map((node) => node.id)).size).toBe(3);
    expect(nodes.map(objectSourceTargetForTreeNode)).toEqual(
      expect.arrayContaining([
        { name: "run", schema: "app", objectType: "PROCEDURE", signature: "" },
        { name: "run", schema: "app", objectType: "PROCEDURE", signature: "v integer" },
        { name: "run", schema: "app", objectType: "PROCEDURE", signature: "v text" },
      ]),
    );
  });
});

describe("PostgreSQL custom type metadata", () => {
  it("preserves type kind and member capability in simple and grouped trees", () => {
    const objects: ObjectInfo[] = [
      { name: "address", object_type: "TYPE", schema: "public", custom_type_kind: "composite", has_members: true },
      { name: "email", object_type: "TYPE", schema: "public", custom_type_kind: "domain", has_members: false },
    ];

    const simple = buildSimpleObjectTreeNodes({ ...context, schema: "public", objects });
    expect(simple.map((node) => ({ name: node.label, kind: node.customTypeKind, hasMembers: node.hasMembers }))).toEqual([
      { name: "address", kind: "composite", hasMembers: true },
      { name: "email", kind: "domain", hasMembers: false },
    ]);

    const grouped = buildGroupedObjectTreeNodes({ ...context, schema: "public", objects });
    expect(grouped.find((node) => node.type === "group-types")?.children?.map((node) => ({ name: node.label, kind: node.customTypeKind, hasMembers: node.hasMembers }))).toEqual([
      { name: "address", kind: "composite", hasMembers: true },
      { name: "email", kind: "domain", hasMembers: false },
    ]);
  });
});

describe("programmable database objects", () => {
  it("renders only the synonym group for the Xugu public-synonym scope", () => {
    const groups = buildObjectGroupPlaceholderNodes({
      ...context,
      schema: "\u0000DBX_XUGU_PUBLIC_SYNONYMS",
      objectTypes: ["SYNONYM"],
    });

    expect(groups).toEqual([expect.objectContaining({ type: "group-synonyms", label: "tree.synonyms" })]);
  });

  it("coalesces Xugu package specification and body into one top-level node", () => {
    const objects: ObjectInfo[] = [
      { name: "DBX_UI_PKG", object_type: "PACKAGE", schema: "APP", valid: true },
      { name: "DBX_UI_PKG", object_type: "PACKAGE_BODY", schema: "APP", valid: false },
    ];

    const nodes = buildSimpleObjectTreeNodes({ ...context, schema: "APP", objects, databaseType: "xugu" });
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toEqual(
      expect.objectContaining({
        type: "package",
        objectName: "DBX_UI_PKG",
        valid: false,
        xuguPackageBodyAvailable: true,
        xuguPackageBodyValid: false,
      }),
    );
  });

  it("keeps the package body as metadata for the expandable Xugu package node", () => {
    const objects: ObjectInfo[] = [
      { name: "DBX_UI_PKG", object_type: "PACKAGE", schema: "APP", valid: true },
      { name: "DBX_UI_PKG", object_type: "PACKAGE_BODY", schema: "APP", valid: true },
    ];

    const groups = buildGroupedObjectTreeNodes({ ...context, schema: "APP", objects, databaseType: "xugu" });
    const packageGroup = groups.find((node) => node.type === "group-packages");
    expect(packageGroup?.objectCount).toBe(1);
    expect(packageGroup?.children).toEqual([expect.objectContaining({ type: "package", objectName: "DBX_UI_PKG" })]);
  });

  it("keeps a body-only Xugu metadata response visible as a package", () => {
    const nodes = buildSimpleObjectTreeNodes({
      ...context,
      schema: "APP",
      objects: [{ name: "BODY_ONLY_PKG", object_type: "PACKAGE_BODY", schema: "APP", valid: true }],
      databaseType: "xugu",
    });

    expect(nodes).toEqual([
      expect.objectContaining({
        type: "package",
        objectName: "BODY_ONLY_PKG",
        xuguPackageBodyAvailable: true,
        xuguPackageBodyValid: true,
      }),
    ]);
  });

  it("does not advertise a body child for a specification-only Xugu package", () => {
    const nodes = buildSimpleObjectTreeNodes({
      ...context,
      schema: "APP",
      objects: [{ name: "SPEC_ONLY_PKG", object_type: "PACKAGE", schema: "APP", valid: true }],
      databaseType: "xugu",
    });

    expect(nodes[0]).toEqual(expect.objectContaining({ type: "package", xuguPackageBodyAvailable: undefined }));
  });

  it("does not merge package and package body for other databases", () => {
    const objects: ObjectInfo[] = [
      { name: "DBX_UI_PKG", object_type: "PACKAGE", schema: "APP" },
      { name: "DBX_UI_PKG", object_type: "PACKAGE_BODY", schema: "APP" },
    ];

    const nodes = buildSimpleObjectTreeNodes({ ...context, schema: "APP", objects, databaseType: "oracle" });
    expect(nodes.map((node) => node.type)).toEqual(["package", "package-body"]);
  });

  it("keeps Xugu trigger/type nodes distinct and preserves an invalid status", () => {
    const objects: ObjectInfo[] = [
      { name: "TRG_AUDIT", object_type: "TRIGGER", schema: "APP", valid: false },
      { name: "ADDRESS_T", object_type: "TYPE", schema: "APP", valid: true, xugu_type_members_expandable: true },
      { name: "ADDRESS_LIST", object_type: "TYPE", schema: "APP", valid: true, xugu_type_members_expandable: false },
      { name: "ADDRESS_T", object_type: "TYPE_BODY", schema: "APP", valid: true },
    ];

    const nodes = buildSimpleObjectTreeNodes({ ...context, schema: "APP", objects });

    expect(nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "trigger", objectName: "TRG_AUDIT", valid: false }),
        expect.objectContaining({ type: "type", objectName: "ADDRESS_T", valid: true, xuguTypeMembersExpandable: true }),
        expect.objectContaining({ type: "type", objectName: "ADDRESS_LIST", valid: true, xuguTypeMembersExpandable: false }),
        expect.objectContaining({ type: "type-body", objectName: "ADDRESS_T", valid: true }),
      ]),
    );
  });

  it("preserves Xugu trigger details for the schema trigger group", () => {
    const trigger = {
      name: "TRG_AUDIT",
      event: "INSERT OR UPDATE",
      timing: "BEFORE",
      level: "FOR EACH ROW",
      enabled: false,
      valid: false,
      condition: "NEW_VALUE >= 0",
      language: "PL/SQL",
      comment: "row audit trigger",
      created_at: "2026-08-10 09:30:00",
    };
    const groups = buildGroupedObjectTreeNodes({
      ...context,
      schema: "APP",
      objects: [{ name: trigger.name, object_type: "TRIGGER", schema: "APP", valid: false, comment: trigger.comment, trigger }],
    });
    const triggerGroup = groups.find((node) => node.type === "group-triggers");

    expect(triggerGroup?.children).toEqual([
      expect.objectContaining({
        type: "trigger",
        objectName: trigger.name,
        valid: false,
        comment: trigger.comment,
        meta: trigger,
      }),
    ]);
  });

  it("groups MySQL scheduled events under a dedicated Events group", () => {
    const objects: ObjectInfo[] = [{ name: "event_daily_middle_db_sync", object_type: "EVENT", schema: "shop" }];

    const groups = buildGroupedObjectTreeNodes({ ...context, schema: "shop", objects, databaseType: "mysql" });
    const eventGroup = groups.find((node) => node.type === "group-events");

    expect(eventGroup).toEqual(expect.objectContaining({ objectCount: 1, label: "tree.events" }));
    expect(eventGroup?.children).toEqual([expect.objectContaining({ type: "event", objectName: "event_daily_middle_db_sync" })]);
  });

  it("keeps table-scoped Kingbase triggers distinct and source-addressable", () => {
    const objects: ObjectInfo[] = [
      { name: "audit_before", object_type: "TRIGGER", schema: "public", parent_schema: "public", parent_name: "items" },
      { name: "audit_before", object_type: "TRIGGER", schema: "public", parent_schema: "public", parent_name: "orders" },
    ];

    const simple = buildSimpleObjectTreeNodes({ ...context, schema: "public", objects, databaseType: "kingbase" });
    expect(simple.map((node) => ({ label: node.label, tableName: node.tableName }))).toEqual([
      { label: "audit_before (items)", tableName: "items" },
      { label: "audit_before (orders)", tableName: "orders" },
    ]);
    expect(new Set(simple.map((node) => node.id)).size).toBe(2);

    const grouped = buildGroupedObjectTreeNodes({ ...context, schema: "public", objects, databaseType: "kingbase" });
    const triggers = grouped.find((node) => node.type === "group-triggers")?.children ?? [];
    expect(triggers.map((node) => ({ label: node.label, objectName: node.objectName, tableName: node.tableName }))).toEqual([
      { label: "audit_before (items)", objectName: "audit_before", tableName: "items" },
      { label: "audit_before (orders)", objectName: "audit_before", tableName: "orders" },
    ]);
    expect(new Set(triggers.map((node) => node.id)).size).toBe(2);
  });

  it("groups Xugu private synonyms as source objects", () => {
    const objects: ObjectInfo[] = [{ name: "SYN_SHOP_USERS", object_type: "SYNONYM", schema: "SYSDBA", valid: true }];

    const groups = buildGroupedObjectTreeNodes({ ...context, schema: "SYSDBA", objects });
    const synonymGroup = groups.find((node) => node.type === "group-synonyms");

    expect(synonymGroup).toEqual(expect.objectContaining({ objectCount: 1, label: "tree.synonyms" }));
    expect(synonymGroup?.children).toEqual([expect.objectContaining({ type: "synonym", objectName: "SYN_SHOP_USERS", valid: true })]);
  });

  it("groups user-defined types with an object count", () => {
    const objects: ObjectInfo[] = [
      { name: "status", object_type: "TYPE", schema: "app", comment: "order status" },
      { name: "email", object_type: "TYPE", schema: "app" },
    ];

    const groups = buildGroupedObjectTreeNodes({ ...context, schema: "app", objects });
    const typeGroup = groups.find((node) => node.type === "group-types");

    expect(typeGroup).toEqual(expect.objectContaining({ objectCount: 2, label: "tree.types" }));
    expect(typeGroup?.children?.map((node) => node.type)).toEqual(["type", "type"]);
    expect(typeGroup?.children?.map((node) => node.objectName)).toEqual(["email", "status"]);
    expect(typeGroup?.children?.[0]?.comment).toBeUndefined();
    expect(typeGroup?.children?.[1]?.comment).toBe("order status");
  });
});

describe("PostgreSQL table hierarchy", () => {
  it("matches partition parents case-insensitively", () => {
    const nodes = buildTableTreeNodes({
      ...context,
      schema: "public",
      tables: [
        { name: "Orders", table_type: "PARTITIONED TABLE", comment: null },
        { name: "orders_2026", table_type: "TABLE", comment: null, parent_schema: "PUBLIC", parent_name: "orders" },
      ],
    });

    expect(nodes.map((node) => node.label)).toEqual(["Orders"]);
    expect(tablePartitionGroups(nodes[0])[0].children?.map((node) => node.label)).toEqual(["orders_2026"]);
  });

  it("prefers the exact partition parent when folded names are ambiguous", () => {
    const nodes = buildTableTreeNodes({
      ...context,
      schema: "public",
      tables: [
        { name: "Orders", table_type: "PARTITIONED TABLE", comment: null },
        { name: "orders", table_type: "PARTITIONED TABLE", comment: null },
        { name: "Orders_2026", table_type: "TABLE", comment: null, parent_schema: "public", parent_name: "Orders" },
      ],
    });

    const upperParent = nodes.find((node) => node.label === "Orders");
    const lowerParent = nodes.find((node) => node.label === "orders");

    expect(tablePartitionGroups(upperParent!)[0].children?.map((node) => node.label)).toEqual(["Orders_2026"]);
    expect(tablePartitionGroups(lowerParent!)).toHaveLength(0);
  });

  it("prefers the exact partition parent when merging later pages", () => {
    const firstPage = buildTableTreeNodes({
      ...context,
      schema: "public",
      tables: [
        { name: "Orders", table_type: "PARTITIONED TABLE", comment: null },
        { name: "orders", table_type: "PARTITIONED TABLE", comment: null },
      ],
    });
    const secondPage = buildTableTreeNodes({
      ...context,
      schema: "public",
      tables: [{ name: "Orders_2026", table_type: "TABLE", comment: null, parent_schema: "public", parent_name: "Orders" }],
    });

    const merged = mergeTableTreePageChildren(firstPage, secondPage, context.connectionId, context.database);
    const upperParent = merged.find((node) => node.label === "Orders");
    const lowerParent = merged.find((node) => node.label === "orders");

    expect(tablePartitionGroups(upperParent!)[0].children?.map((node) => node.label)).toEqual(["Orders_2026"]);
    expect(tablePartitionGroups(lowerParent!)).toHaveLength(0);
  });

  it("keeps schema pagination visible at the table-group root when a page ends inside nested partitions", () => {
    const nodes = buildTableTreeNodes({
      ...context,
      schema: "public",
      tables: [
        { name: "orders", table_type: "BASE TABLE", comment: null },
        { name: "orders_2026", table_type: "BASE TABLE", comment: null, parent_schema: "public", parent_name: "orders" },
        { name: "orders_2026_01", table_type: "BASE TABLE", comment: null, parent_schema: "public", parent_name: "orders_2026" },
      ],
    });
    const loadMore: TreeNode = {
      id: "load-more:1000",
      label: "tree.loadMore",
      type: "load-more",
      connectionId: context.connectionId,
      database: context.database,
      loadMore: { parentId: "connection:db:__tables", offset: 1000, pageSize: 1000 },
    };

    const withLoadMore = appendTableTreeLoadMoreNode(nodes, loadMore, { schema: "public", name: "orders_2026" });

    expect(withLoadMore.map((node) => node.label)).toEqual(["orders", "tree.loadMore"]);
    const yearPartition = tablePartitionGroups(withLoadMore[0])[0].children?.[0];
    expect(yearPartition?.label).toBe("orders_2026");
    expect(tablePartitionGroups(yearPartition!)[0].children?.map((node) => node.label)).toEqual(["orders_2026_01"]);
  });
});

describe("PostgreSQL root-paged table windows", () => {
  const table = (name: string, parentName?: string): TableInfo => ({
    name,
    table_type: "BASE TABLE",
    comment: null,
    ...(parentName ? { parent_schema: "public", parent_name: parentName } : {}),
  });

  it("keeps every partition below the roots that fit the page", () => {
    const tables = [table("orders"), table("orders_2025", "orders"), table("orders_2026", "orders"), table("orders_2026_01", "orders_2026"), table("users"), table("users_2026", "users")];

    expect(partitionPageTables(tables, 2)).toEqual(tables);
  });

  it("drops the probe root with its complete multi-level subtree", () => {
    const tables = [table("orders"), table("orders_2026", "orders"), table("orders_2026_01", "orders_2026"), table("users"), table("users_2026", "users"), table("z_probe"), table("z_probe_2026", "z_probe"), table("z_probe_2026_01", "z_probe_2026")];

    expect(partitionPageTables(tables, 2).map((row) => row.name)).toEqual(["orders", "orders_2026", "orders_2026_01", "users", "users_2026"]);
  });

  it("matches roots by name when the backend resolves a blank schema", () => {
    const tables = [table("orders"), table("orders_2026", "orders"), table("z_probe"), table("z_probe_2026", "z_probe")];

    expect(partitionPageTables(tables, 1)).toEqual([tables[0], tables[1]]);
  });

  it("keeps roots whose names differ only by case distinct", () => {
    const tables = [table("Orders"), table("orders"), table("z_probe")];

    expect(partitionPageTables(tables, 2)).toEqual([tables[0], tables[1]]);
  });
});

describe("TDengine table hierarchy", () => {
  it("synchronizes only partition groups and keeps hidden-only loaded children usable", () => {
    const nodes = decorateDatabaseSavedSqlTreeNodes(
      buildTableTreeNodes({
        ...context,
        tables: [
          { name: "meters", table_type: "STABLE" },
          { name: "meter_0", table_type: "TABLE", parent_name: "meters" },
        ],
      }),
      [],
    );
    const table = nodes[0];
    const columns: TreeNode = { id: "columns", label: "Columns", type: "group-columns", children: [] };
    table.hiddenChildren!.push(columns);
    const cursor: TreeNode = { id: "more", label: "More", type: "load-more", loadMore: { parentId: context.nodeId, offset: 2, pageSize: 2 } };
    appendTableTreeLoadMoreNode(nodes, cursor, { name: "meters" });
    expect(table.hiddenChildren).toContain(columns);
    expect(table.hiddenChildren!.find((node) => node.type === "group-partitions")).toBe(table.children![0]);
    expect(table.children![0].children).toContain(cursor);
    table.children = [];
    const hidden = table.hiddenChildren;
    syncTablePartitionGroups(table);
    expect(table.hiddenChildren).toBe(hidden);
    const merged = mergeTableTreePageChildren(withoutTableTreeLoadMoreNodes(nodes), buildTableTreeNodes({ ...context, tables: [{ name: "meter_1", table_type: "TABLE", parent_name: "meters" }] }), context.connectionId, context.database);
    expect(merged[0].children).toEqual([]);
    expect(tablePartitionGroups(merged[0])[0].children!.map((node) => node.label)).toEqual(["meter_0", "meter_1"]);
    expect(tablePartitionGroups(merged[0])[0].objectCount).toBe(2);
  });

  it("merges into the visible multi-level partition parent after saved-SQL decoration", () => {
    const first = decorateDatabaseSavedSqlTreeNodes(
      buildTableTreeNodes({
        ...context,
        schema: "public",
        tables: [
          { name: "events", table_type: "TABLE" },
          { name: "events_2026", table_type: "TABLE", parent_name: "events" },
          { name: "events_jan", table_type: "TABLE", parent_name: "events_2026" },
        ],
      }),
      [],
    );
    const page = () =>
      buildTableTreeNodes({
        ...context,
        schema: "public",
        tables: [
          { name: "events_feb", table_type: "TABLE", parent_name: "events_2026" },
          { name: "orphan", table_type: "TABLE", parent_name: "absent" },
        ],
      });
    const merged = mergeTableTreePageChildren(first, page(), context.connectionId, context.database);
    const parent = merged[0].children![0].children![0];
    expect(parent.label).toBe("events_2026");
    expect(parent.partitionParentName).toBe("events");
    expect(parent.children![0].children!.map((node) => [node.label, node.partitionParentName])).toEqual([
      ["events_feb", "events_2026"],
      ["events_jan", "events_2026"],
    ]);
    expect(parent.hiddenChildren![0]).toBe(parent.children![0]);
    expect(merged.map((node) => node.label)).toEqual(["events", "orphan"]);
    const repeated = mergeTableTreePageChildren(decorateDatabaseSavedSqlTreeNodes(merged, []), page(), context.connectionId, context.database);
    expect(repeated[0].children![0].children![0].children![0].objectCount).toBe(2);
    expect(repeated).toHaveLength(2);
  });

  it("groups child tables under their supertable and keeps ordinary tables flat", () => {
    const tables: TableInfo[] = [
      { name: "meters", table_type: "STABLE", comment: null },
      { name: "device_b", table_type: "TABLE", comment: null, parent_name: "meters" },
      { name: "standalone", table_type: "TABLE", comment: null },
      { name: "device_a", table_type: "TABLE", comment: null, parent_name: "meters" },
    ];

    const nodes = buildTableTreeNodes({ ...context, tables });

    expect(nodes.map((node) => node.label)).toEqual(["meters", "standalone"]);
    expect(nodes[0].children).toHaveLength(1);
    expect(nodes[0].children?.[0]).toMatchObject({
      type: "group-partitions",
      label: "tree.childTables",
      objectCount: 2,
      isExpanded: true,
    });
    expect(nodes[0].children?.[0].children?.map((node) => node.label)).toEqual(["device_a", "device_b"]);
  });

  it("keeps all supertables visible at the root when a supertable has many child tables (#13728)", () => {
    const childTables = Array.from({ length: 998 }, (_, i) => ({
      name: `sub_${String(i).padStart(4, "0")}`,
      table_type: "TABLE",
      comment: null,
      parent_name: "stable_b",
    }));
    const tables: TableInfo[] = [{ name: "stable_a", table_type: "STABLE", comment: null }, { name: "stable_b", table_type: "STABLE", comment: null }, { name: "stable_c", table_type: "STABLE", comment: null }, ...childTables.slice(0, 997)];

    const nodes = buildTableTreeNodes({ ...context, tables });

    expect(nodes.map((node) => node.label)).toEqual(["stable_a", "stable_b", "stable_c"]);
    expect(nodes[1].children?.[0]).toMatchObject({
      type: "group-partitions",
      label: "tree.childTables",
      objectCount: 997,
    });
  });

  it("attaches child tables loaded on later pages to the existing supertable", () => {
    const firstPage = buildTableTreeNodes({
      ...context,
      tables: [{ name: "meters", table_type: "STABLE", comment: null }],
    });
    const secondPage = buildTableTreeNodes({
      ...context,
      tables: [{ name: "device_a", table_type: "TABLE", comment: null, parent_name: "meters" }],
    });

    const merged = mergeTableTreePageChildren(firstPage, secondPage, context.connectionId, context.database);

    expect(merged).toHaveLength(1);
    expect(merged[0].children?.[0]).toMatchObject({
      type: "group-partitions",
      label: "tree.childTables",
      objectCount: 1,
      isExpanded: true,
    });
    expect(merged[0].children?.[0].children?.[0].label).toBe("device_a");
  });

  it("keeps pagination inside the child table group across pages", () => {
    const firstPage = buildTableTreeNodes({
      ...context,
      tables: [
        { name: "meters", table_type: "STABLE", comment: null },
        { name: "device_a", table_type: "TABLE", comment: null, parent_name: "meters" },
      ],
    });
    const firstLoadMore: TreeNode = {
      id: "load-more:1",
      label: "tree.loadMore",
      type: "load-more",
      connectionId: context.connectionId,
      database: context.database,
      loadMore: { parentId: "connection:db:__tables", offset: 2, pageSize: 2 },
    };

    appendTableTreeLoadMoreNode(firstPage, firstLoadMore, { name: "meters" });

    expect(firstPage.map((node) => node.type)).toEqual(["table"]);
    expect(tablePartitionGroups(firstPage[0])[0].children?.map((node) => node.type)).toEqual(["table", "load-more"]);

    const secondPage = buildTableTreeNodes({
      ...context,
      tables: [{ name: "device_b", table_type: "TABLE", comment: null, parent_name: "meters" }],
    });
    const withoutLoadMore = withoutTableTreeLoadMoreNodes(firstPage);
    const merged = mergeTableTreePageChildren(withoutLoadMore, secondPage, context.connectionId, context.database);
    const secondLoadMore = { ...firstLoadMore, id: "load-more:2", loadMore: { ...firstLoadMore.loadMore!, offset: 4 } };

    appendTableTreeLoadMoreNode(merged, secondLoadMore, { name: "meters" });

    expect(merged).toHaveLength(1);
    expect(tablePartitionGroups(merged[0])[0]).toMatchObject({ objectCount: 2 });
    expect(tablePartitionGroups(merged[0])[0].children?.map((node) => node.label)).toEqual(["device_a", "device_b", "tree.loadMore"]);
  });

  it("keeps the partition label for non-TDengine parent tables", () => {
    const nodes = buildTableTreeNodes({
      ...context,
      schema: "public",
      tables: [
        { name: "orders", table_type: "PARTITIONED TABLE", comment: null },
        { name: "orders_2026", table_type: "TABLE", comment: null, parent_schema: "public", parent_name: "orders" },
      ],
    });

    expect(nodes[0].children?.[0]).toMatchObject({ label: "tree.partitions", isExpanded: false });
  });

  it("nests second-level partitions under Kingbase-style lowercase parent names", () => {
    // KingbaseES returns lowercase relation names and a direct `parent_name`;
    // a partition that is itself a partitioned parent must nest recursively.
    const nodes = buildTableTreeNodes({
      ...context,
      schema: "partition_demo",
      tables: [
        { name: "catalog_nested", table_type: "BASE TABLE", comment: null },
        { name: "catalog_nested_2024", table_type: "BASE TABLE", comment: null, parent_schema: "partition_demo", parent_name: "catalog_nested" },
        { name: "catalog_nested_2024_asia", table_type: "BASE TABLE", comment: null, parent_schema: "partition_demo", parent_name: "catalog_nested_2024" },
        { name: "catalog_nested_2024_eu", table_type: "BASE TABLE", comment: null, parent_schema: "partition_demo", parent_name: "catalog_nested_2024" },
        { name: "catalog_nested_2025", table_type: "BASE TABLE", comment: null, parent_schema: "partition_demo", parent_name: "catalog_nested" },
      ],
    });

    expect(nodes.map((node) => node.label)).toEqual(["catalog_nested"]);
    const level1 = tablePartitionGroups(nodes[0])[0].children ?? [];
    expect(level1.map((node) => node.label)).toEqual(["catalog_nested_2024", "catalog_nested_2025"]);
    const yearPartition = level1.find((node) => node.label === "catalog_nested_2024");
    expect(tablePartitionGroups(yearPartition!)[0].children?.map((node) => node.label)).toEqual(["catalog_nested_2024_asia", "catalog_nested_2024_eu"]);
  });
});

describe("tablePageRowAnchorKey", () => {
  it("identifies a paged row without depending on the server's casing", () => {
    expect(tablePageRowAnchorKey("Orders", "App", "Orders_2024")).toBe(tablePageRowAnchorKey("orders", "app", "orders_2024"));
  });

  it("keeps a partition's parent in the key so same-named child tables stay distinct", () => {
    expect(tablePageRowAnchorKey("p_2024", "app", "orders")).not.toBe(tablePageRowAnchorKey("p_2024", "app", "customers"));
    expect(tablePageRowAnchorKey("p_2024", "app")).not.toBe(tablePageRowAnchorKey("p_2024", "app", "orders"));
  });
});

describe("package and package body groups (#13239)", () => {
  function pkg(type: string, name: string): ObjectInfo {
    return { name, object_type: type, schema: "app" } as ObjectInfo;
  }

  it("splits packages and package bodies into separate groups", () => {
    const nodes = buildGroupedObjectTreeNodes({
      ...context,
      objects: [pkg("PACKAGE", "ledger"), pkg("PACKAGE_BODY", "ledger"), pkg("PACKAGE", "reports")],
      databaseType: "oracle",
    });
    const packagesGroup = nodes.find((node) => node.type === "group-packages");
    const bodiesGroup = nodes.find((node) => node.type === "group-package-bodies");
    expect(bodiesGroup).toBeDefined();
    const packageChildren = packagesGroup!.children!.map((node) => node.label);
    expect(packageChildren).toEqual(["ledger", "reports"]);
    expect(bodiesGroup!.children!.map((node) => node.label)).toEqual(["ledger"]);
  });

  it("keeps the body-only package visible inside the bodies group", () => {
    const nodes = buildGroupedObjectTreeNodes({
      ...context,
      objects: [pkg("PACKAGE_BODY", "orphan")],
      databaseType: "oracle",
    });
    const bodiesGroup = nodes.find((node) => node.type === "group-package-bodies");
    expect(bodiesGroup!.children!.map((node) => node.label)).toEqual(["orphan"]);
    // Empty groups may be omitted entirely rather than rendered with zero children.
    const packagesGroup = nodes.find((node) => node.type === "group-packages");
    expect(!packagesGroup || (packagesGroup.children ?? []).length === 0).toBe(true);
  });
});

describe("withoutTableTreeLoadMoreNodes", () => {
  const loadMore = (id: string, objectType?: "INDEX"): TreeNode => ({ id, label: "More", type: "load-more", loadMore: { parentId: "p", offset: 1, pageSize: 1, ...(objectType ? { objectType } : {}) } });

  it("drops nested table load-more cursors, keeps index cursors and always returns a fresh list", () => {
    const untouchedChildren: TreeNode[] = [{ id: "c", label: "c", type: "column" }];
    const untouched: TreeNode = { id: "t0", label: "t0", type: "table", children: untouchedChildren };
    const partitions: TreeNode = { id: "g", label: "g", type: "group-partitions", children: [{ id: "t1", label: "t1", type: "table" }, loadMore("nested")] };
    const indexCursor = loadMore("idx", "INDEX");
    const input = [untouched, partitions, loadMore("top"), indexCursor];

    const result = withoutTableTreeLoadMoreNodes(input);

    expect(result.map((node) => node.id)).toEqual(["t0", "g", "idx"]);
    expect(partitions.children!.map((node) => node.id)).toEqual(["t1"]);
    expect(untouched.children).toBe(untouchedChildren);
    expect(withoutTableTreeLoadMoreNodes(result)).not.toBe(result);
    expect(withoutTableTreeLoadMoreNodes(undefined)).toEqual([]);
  });
});

describe("table identifier stability", () => {
  // Identifiers only differ from their normalized form when the server reported
  // surrounding whitespace, so every dialect must agree on the node ids: the id
  // carries the expanded/collapsed state and the merge bucket of the sidebar.
  const dialects = ["mysql", "doris", "starrocks", "goldendb", "postgres", "oracle", "oceanbase-oracle", "sqlite", "dameng"] as const;
  const tables: ObjectInfo[] = [
    { name: "orders", object_type: "TABLE", schema: "app" },
    { name: "Orders", object_type: "TABLE", schema: "app" },
    { name: " orders", object_type: "TABLE", schema: "app" },
  ];
  const expectedIds = ["connection:db:__tables:app:orders", "connection:db:__tables:app:Orders", "connection:db:__tables:app: orders"];

  function groupedTableIds(databaseType: (typeof dialects)[number]) {
    return (
      buildGroupedObjectTreeNodes({ ...context, schema: "app", objects: tables, databaseType })
        .find((node) => node.type === "group-tables")
        ?.children?.map((node) => node.id) ?? []
    );
  }

  it.each(dialects)("builds one node per identifier with the same ids in %s", (databaseType) => {
    const ids = groupedTableIds(databaseType);

    expect(ids).toHaveLength(3);
    expect(new Set(ids)).toEqual(new Set(expectedIds));
  });

  it("keeps every table node id when the same page is rebuilt", () => {
    const firstPage = buildSimpleObjectTreeNodes({ ...context, schema: "app", objects: tables, databaseType: "postgres" });
    const rebuilt = buildSimpleObjectTreeNodes({ ...context, schema: "app", objects: tables, databaseType: "postgres" });

    expect(rebuilt.map((node) => node.id)).toEqual(firstPage.map((node) => node.id));
    expect(firstPage.map((node) => node.id)).toHaveLength(3);
    expect(new Set(firstPage.map((node) => node.id))).toEqual(new Set(["connection:db:app:orders", "connection:db:app:Orders", "connection:db:app: orders"]));
  });

  it.each(["mysql", "postgres"] as const)("keeps an expanded table node across a paginated refresh in %s", (databaseType) => {
    const page = () => buildSimpleObjectTreeNodes({ ...context, schema: "app", objects: tables, databaseType });
    const firstPage = page();
    const padded = firstPage.find((node) => node.label === " orders")!;
    padded.isExpanded = true;

    const merged = mergeTableTreePageChildren(firstPage, page(), context.connectionId, context.database);

    expect(merged).toHaveLength(3);
    expect(merged.find((node) => node.label === " orders")).toBe(padded);
    expect(padded.isExpanded).toBe(true);
  });
});
