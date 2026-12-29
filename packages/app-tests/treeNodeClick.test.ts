import { afterAll, beforeAll, test, vi } from "vitest";
import assert from "node:assert/strict";
import { copyDisplayPathForTreeNode, copyNameForTreeNode, isDocumentBrowserTreeNode, objectSourceKindForTreeNode, shouldRunTreeNodeRowAction, sidebarSelectionCopyAction, treeNodeRowAction, treeNodeRowDoubleClickAction } from "../../apps/desktop/src/lib/sidebar/treeNodeClick.ts";
import { sidebarNodeSupportsStructureEdit } from "../../apps/desktop/src/lib/sidebar/sidebarTreeStructureShortcut.ts";
import { buildDamengPartitionSelectSql } from "../../apps/desktop/src/lib/table/tableSelectSql.ts";

beforeAll(() => vi.stubGlobal("navigator", { platform: "Linux x86_64" }));
afterAll(() => vi.unstubAllGlobals());

test("table and view rows open data without toggling structure groups", () => {
  assert.equal(treeNodeRowAction("table", true), "open-data");
  assert.equal(treeNodeRowAction("view", true), "open-data");
});

test("single click navigation mode opens source-capable rows", () => {
  assert.equal(treeNodeRowAction("procedure", false), "open-source");
  assert.equal(treeNodeRowAction("trigger", false), "open-source");
  assert.equal(treeNodeRowAction("sequence", false), "open-source");
});

test("single click navigation mode opens saved SQL rows", () => {
  assert.equal(treeNodeRowAction("saved-sql-file", false, "single"), "open-saved-sql");
});

test("extension rows open their metadata details", () => {
  assert.equal(treeNodeRowAction("extension", false, "single"), "open-extension-details");
  assert.equal(treeNodeRowAction("extension", false, "double"), "none");
  assert.equal(treeNodeRowDoubleClickAction("extension", false, "double"), "open-extension-details");
});

test("dameng user and role admin rows toggle their tabs", () => {
  assert.equal(treeNodeRowAction("dameng-users", false), "toggle");
  assert.equal(treeNodeRowAction("dameng-roles", false), "toggle");
  assert.equal(treeNodeRowAction("dameng-users", true), "toggle");
  assert.equal(treeNodeRowAction("dameng-roles", true), "toggle");
});

test("double click navigation mode selects rows on single click", () => {
  assert.equal(treeNodeRowAction("table", true, "double"), "none");
  assert.equal(treeNodeRowAction("view", true, "double"), "none");
  assert.equal(treeNodeRowAction("procedure", false, "double"), "none");
  assert.equal(treeNodeRowAction("saved-sql-file", false, "double"), "none");
});

test("table double click avoids a second action in single activation mode", () => {
  assert.equal(treeNodeRowDoubleClickAction("table", true, "single"), "none");
});

test("table double click activates data in double activation mode", () => {
  assert.equal(treeNodeRowDoubleClickAction("table", true, "double"), "activate-data");
});

test("double click navigation mode opens other actionable rows on double click", () => {
  assert.equal(treeNodeRowDoubleClickAction("view", true, "double"), "open-data");
  assert.equal(treeNodeRowDoubleClickAction("materialized_view", true, "double"), "open-data");
  assert.equal(treeNodeRowDoubleClickAction("procedure", false, "double"), "open-source");
  assert.equal(treeNodeRowDoubleClickAction("saved-sql-file", false, "double"), "open-saved-sql");
});

test("double click navigation mode toggles expandable rows on double click", () => {
  assert.equal(treeNodeRowDoubleClickAction("connection", false, "double", true), "toggle");
  assert.equal(treeNodeRowDoubleClickAction("group-columns", false, "double", true), "toggle");
  assert.equal(treeNodeRowDoubleClickAction("redis-db", false, "double", false), "toggle");
  assert.equal(treeNodeRowDoubleClickAction("etcd-root", false, "double", false), "toggle");
  assert.equal(treeNodeRowDoubleClickAction("zookeeper-root", false, "double", false), "toggle");
});

test("expandable non-table rows still toggle from row clicks", () => {
  assert.equal(treeNodeRowAction("connection", true), "toggle");
  assert.equal(treeNodeRowAction("database", true), "toggle");
  assert.equal(treeNodeRowAction("schema", true), "toggle");
  assert.equal(treeNodeRowAction("group-columns", true), "toggle");
});

test("leaf data browser nodes keep their open behavior through toggle handler", () => {
  assert.equal(treeNodeRowAction("redis-db", false), "toggle");
  assert.equal(treeNodeRowAction("etcd-root", false), "toggle");
  assert.equal(treeNodeRowAction("zookeeper-root", false), "toggle");
  assert.equal(treeNodeRowAction("mongo-gridfs" as never, false), "toggle");
  assert.equal(treeNodeRowAction("mongo-collection", false), "toggle");
  assert.equal(treeNodeRowAction("mongo-bucket", false), "toggle");
});

test("document browser helper covers Mongo collections and GridFS buckets", () => {
  assert.equal(isDocumentBrowserTreeNode("mongo-collection"), true);
  assert.equal(isDocumentBrowserTreeNode("mongo-bucket"), true);
  assert.equal(isDocumentBrowserTreeNode("redis-db"), false);
});

test("double-click follow-up clicks do not repeat side-effecting row actions", () => {
  assert.equal(shouldRunTreeNodeRowAction("toggle", 1), true);
  assert.equal(shouldRunTreeNodeRowAction("toggle", 2), false);
  assert.equal(shouldRunTreeNodeRowAction("toggle", 3), false);
  assert.equal(shouldRunTreeNodeRowAction("toggle", 2, true), true);
  assert.equal(shouldRunTreeNodeRowAction("toggle", 3, true), true);
  assert.equal(shouldRunTreeNodeRowAction("open-data", 1), true);
  assert.equal(shouldRunTreeNodeRowAction("open-data", 2), false);
  assert.equal(shouldRunTreeNodeRowAction("open-source", 1), true);
  assert.equal(shouldRunTreeNodeRowAction("open-source", 2), false);
  assert.equal(shouldRunTreeNodeRowAction("none", 1), false);
});

test("plain metadata leaf rows do nothing on row clicks", () => {
  assert.equal(treeNodeRowAction("index", false), "none");
});

test("column rows locate column on single click and open structure editor on double click", () => {
  assert.equal(treeNodeRowAction("column", false, "single"), "locate-column");
  assert.equal(treeNodeRowAction("column", false, "double"), "none");
  assert.equal(treeNodeRowDoubleClickAction("column", false, "single"), "open-structure-editor");
  assert.equal(treeNodeRowDoubleClickAction("column", false, "double"), "open-structure-editor");
  assert.equal(treeNodeRowDoubleClickAction("index", false, "single"), "open-structure-editor");
  assert.equal(treeNodeRowDoubleClickAction("index", false, "double"), "open-structure-editor");
});

test("maps source-capable sidebar nodes to object source kinds", () => {
  assert.equal(objectSourceKindForTreeNode("view"), "VIEW");
  assert.equal(objectSourceKindForTreeNode("procedure"), "PROCEDURE");
  assert.equal(objectSourceKindForTreeNode("function"), "FUNCTION");
  assert.equal(objectSourceKindForTreeNode("trigger"), "TRIGGER");
  assert.equal(objectSourceKindForTreeNode("sequence"), "SEQUENCE");
  assert.equal(objectSourceKindForTreeNode("package"), "PACKAGE");
  assert.equal(objectSourceKindForTreeNode("package-body"), "PACKAGE_BODY");
  assert.equal(objectSourceKindForTreeNode("table"), null);
});

test("single-click activation expands database and schema rows without browsing when disabled", () => {
  assert.equal(treeNodeRowAction("database", true), "toggle");
  assert.equal(treeNodeRowAction("schema", true), "toggle");
  assert.equal(treeNodeRowDoubleClickAction("database", true), "none");
  assert.equal(treeNodeRowDoubleClickAction("schema", true), "none");
});

test("single-click activation expands and browses database and schema rows when enabled", () => {
  assert.equal(treeNodeRowAction("database", true, "single", "postgres", true, true), "open-object-browser-and-expand");
  assert.equal(treeNodeRowAction("schema", false, "single", "postgres", true, true), "open-object-browser");
  assert.equal(treeNodeRowDoubleClickAction("database", true, "single", true, "postgres", false, true), "none");
});

test("double-click activation keeps the first click selection-only", () => {
  assert.equal(treeNodeRowAction("database", true, "double"), "none");
  assert.equal(treeNodeRowAction("schema", true, "double"), "none");
  assert.equal(treeNodeRowAction("database", true, "double", "postgres", true, true), "none");
});

test("double-click activation only expands database and schema rows when browsing is disabled", () => {
  assert.equal(treeNodeRowDoubleClickAction("database", true, "double", true, "postgres", false, false), "toggle");
  assert.equal(treeNodeRowDoubleClickAction("schema", true, "double", false, "postgres", false, false), "none");
});

test("double-click activation expands and browses database and schema rows when enabled", () => {
  assert.equal(treeNodeRowDoubleClickAction("database", true, "double", true, "postgres", false, true), "open-object-browser-and-expand");
  assert.equal(treeNodeRowDoubleClickAction("schema", true, "double", false, "postgres", false, true), "open-object-browser");
});

test("double click does not open object browser for non-browsable rows", () => {
  assert.equal(treeNodeRowDoubleClickAction("database", false), "none");
  assert.equal(treeNodeRowDoubleClickAction("view", true), "none");
  assert.equal(treeNodeRowDoubleClickAction("materialized_view", true), "none");
  assert.equal(treeNodeRowDoubleClickAction("column", true), "open-structure-editor");
});

test("double click navigation mode copies the selected sidebar row name", () => {
  assert.equal(sidebarSelectionCopyAction({ key: "c", metaKey: true }, "MacIntel"), "copy-name");
  assert.equal(sidebarSelectionCopyAction({ key: "C", ctrlKey: true }, "Win32"), "copy-name");
});

test("single click navigation mode copies the selected sidebar row name", () => {
  assert.equal(sidebarSelectionCopyAction({ key: "c", metaKey: true }, "MacIntel"), "copy-name");
  assert.equal(sidebarSelectionCopyAction({ key: "C", ctrlKey: true }, "Win32"), "copy-name");
});

test("copying table child group rows uses the parent table name", () => {
  assert.equal(
    copyNameForTreeNode({
      id: "conn:db:public:orders:__columns",
      label: "tree.columns",
      type: "group-columns",
      tableName: "orders",
    }),
    "orders",
  );
  assert.equal(
    copyNameForTreeNode({
      id: "conn:db:public:orders:__indexes",
      label: "tree.indexes",
      type: "group-indexes",
      tableName: "orders",
    }),
    "orders",
  );
});

test("copying database object group rows uses the parent schema or database name", () => {
  assert.equal(
    copyNameForTreeNode({
      id: "conn:db:public:__tables",
      label: "tree.tables",
      type: "group-tables",
      database: "db",
      schema: "public",
    }),
    "public",
  );
  assert.equal(
    copyNameForTreeNode({
      id: "conn:db:__views",
      label: "tree.views",
      type: "group-views",
      database: "db",
    }),
    "db",
  );
});

test("copying a MySQL display path uses connection, database, and object names", () => {
  assert.equal(
    copyDisplayPathForTreeNode(
      {
        id: "conn:app",
        label: "app",
        type: "database",
        connectionId: "conn",
        database: "app",
      },
      "dev-mysql",
    ),
    "dev-mysql.app",
  );
  assert.equal(
    copyDisplayPathForTreeNode(
      {
        id: "conn:app:orders",
        label: "orders",
        type: "table",
        connectionId: "conn",
        database: "app",
        tableName: "orders",
      },
      "dev-mysql",
    ),
    "dev-mysql.app.orders",
  );
  assert.equal(
    copyDisplayPathForTreeNode(
      {
        id: "conn:app:__views:active_orders",
        label: "active_orders",
        type: "view",
        connectionId: "conn",
        database: "app",
        objectName: "active_orders",
      },
      "dev-mysql",
    ),
    "dev-mysql.app.active_orders",
  );
  assert.equal(
    copyDisplayPathForTreeNode(
      {
        id: "conn:app:orders:__triggers:audit_orders",
        label: "audit_orders",
        type: "trigger",
        connectionId: "conn",
        database: "app",
        tableName: "orders",
        objectName: "audit_orders",
      },
      "dev-mysql",
    ),
    "dev-mysql.app.audit_orders",
  );
});

test("copying display paths for schema-enabled databases (PostgreSQL, Oracle, SQL Server, SQLite)", () => {
  // PostgreSQL schema node
  assert.equal(
    copyDisplayPathForTreeNode(
      {
        id: "conn:mydb:public",
        label: "public",
        type: "schema",
        connectionId: "conn",
        database: "mydb",
        schema: "public",
      },
      "prod-pg",
    ),
    "prod-pg.mydb.public",
  );
  // PostgreSQL table under schema
  assert.equal(
    copyDisplayPathForTreeNode(
      {
        id: "conn:mydb:public:users",
        label: "users",
        type: "table",
        connectionId: "conn",
        database: "mydb",
        schema: "public",
        tableName: "users",
      },
      "prod-pg",
    ),
    "prod-pg.mydb.public.users",
  );
  // PostgreSQL routine under schema
  assert.equal(
    copyDisplayPathForTreeNode(
      {
        id: "conn:mydb:public:calculate_total",
        label: "calculate_total",
        type: "function",
        connectionId: "conn",
        database: "mydb",
        schema: "public",
        objectName: "calculate_total",
      },
      "prod-pg",
    ),
    "prod-pg.mydb.public.calculate_total",
  );
  // Oracle table (database equals schema or database omitted)
  assert.equal(
    copyDisplayPathForTreeNode(
      {
        id: "conn:HR:EMPLOYEES",
        label: "EMPLOYEES",
        type: "table",
        connectionId: "conn",
        database: "HR",
        schema: "HR",
        tableName: "EMPLOYEES",
      },
      "dev-oracle",
    ),
    "dev-oracle.HR.EMPLOYEES",
  );
  // SQL Server procedure with distinct database and schema
  assert.equal(
    copyDisplayPathForTreeNode(
      {
        id: "conn:master:dbo:sp_audit",
        label: "sp_audit",
        type: "procedure",
        connectionId: "conn",
        database: "master",
        schema: "dbo",
        objectName: "sp_audit",
      },
      "dev-mssql",
    ),
    "dev-mssql.master.dbo.sp_audit",
  );
  // SQLite table (main database)
  assert.equal(
    copyDisplayPathForTreeNode(
      {
        id: "conn:main:items",
        label: "items",
        type: "table",
        connectionId: "conn",
        database: "main",
        tableName: "items",
      },
      "local-sqlite",
    ),
    "local-sqlite.main.items",
  );
  // Additional object types: sequence, package
  assert.equal(
    copyDisplayPathForTreeNode(
      {
        id: "conn:mydb:public:user_id_seq",
        label: "user_id_seq",
        type: "sequence",
        connectionId: "conn",
        database: "mydb",
        schema: "public",
        objectName: "user_id_seq",
      },
      "prod-pg",
    ),
    "prod-pg.mydb.public.user_id_seq",
  );
});

test("copying a display path rejects incomplete and synthetic nodes", () => {
  assert.equal(
    copyDisplayPathForTreeNode(
      {
        id: "conn:app:__tables",
        label: "tree.tables",
        type: "group-tables",
        connectionId: "conn",
        database: "app",
      },
      "dev-mysql",
    ),
    null,
  );
  assert.equal(
    copyDisplayPathForTreeNode(
      {
        id: "conn:app:orders",
        label: "orders",
        type: "table",
        connectionId: "conn",
        database: "app",
      },
      "",
    ),
    null,
  );
});

test("copying column rows uses the column name without type suffix", () => {
  assert.equal(
    copyNameForTreeNode({
      id: "conn:db:public:orders:__columns:status",
      label: "status (varchar)",
      type: "column",
      meta: {
        name: "status",
        data_type: "varchar",
        is_nullable: true,
        column_default: null,
        is_primary_key: false,
        extra: null,
        comment: null,
        numeric_precision: null,
        numeric_scale: null,
        character_maximum_length: null,
      },
    }),
    "status",
  );
  assert.equal(
    copyNameForTreeNode({
      id: "conn:db:public:orders:__columns:status",
      label: "status (varchar)",
      type: "column",
    }),
    "status",
  );
});

test("MQTT 连接按配置的激活方式直接打开工作台", () => {
  assert.equal(treeNodeRowAction("connection", false, "single", "mqtt"), "toggle");
  assert.equal(treeNodeRowAction("connection", false, "double", "mqtt"), "none");
  assert.equal(treeNodeRowDoubleClickAction("connection", false, "double", false, "mqtt"), "toggle");
  assert.equal(treeNodeRowDoubleClickAction("connection", false, "single", false, "mqtt"), "none");
  assert.equal(treeNodeRowAction("connection", false, "single", "mysql"), "none");
});

test("copying partition and subpartition rows uses raw partition name and builds Dameng partition queries", () => {
  const partitionNode = {
    id: "dm-1:APP:APP:SALES:__table-partitions:P2025",
    label: "P2025 (RANGE: DATETIME'2026-01-01 00:00:00')",
    objectName: "P2025",
    type: "partition" as const,
    connectionId: "dm-1",
    database: "APP",
    schema: "APP",
    tableName: "SALES",
  };
  const subpartitionNode = {
    id: "dm-1:APP:APP:SALES:__table-subpartitions:P2025_EAST",
    label: "P2025_EAST (LIST: 'EAST')",
    type: "subpartition" as const,
    connectionId: "dm-1",
    database: "APP",
    schema: "APP",
    tableName: "SALES",
    meta: { name: "P2025_EAST", position: 1, value: "'EAST'", partition_type: "LIST", partition_key: '"REGION"' },
  };
  assert.equal(copyNameForTreeNode(partitionNode), "P2025");
  assert.equal(copyNameForTreeNode(subpartitionNode), "P2025_EAST");
  assert.equal(sidebarNodeSupportsStructureEdit(partitionNode, "dameng"), true);
  assert.equal(sidebarNodeSupportsStructureEdit(subpartitionNode, "dameng"), true);
  // Oracle partition metadata opens in the parent table's structure editor.
  // The partition tab itself remains read-only.
  for (const node of [partitionNode, subpartitionNode]) {
    for (const dialect of ["oracle", "oceanbase-oracle"] as const) {
      assert.equal(sidebarNodeSupportsStructureEdit(node, dialect), true);
      assert.equal(sidebarNodeSupportsStructureEdit({ ...node, tableName: undefined }, dialect), false);
    }
    assert.equal(sidebarNodeSupportsStructureEdit({ ...node, database: "" }, "dameng"), true);
    assert.equal(sidebarNodeSupportsStructureEdit({ ...node, database: "", tableName: undefined }, "dameng"), false);
    assert.equal(sidebarNodeSupportsStructureEdit(node, "mysql"), false);
    assert.equal(sidebarNodeSupportsStructureEdit(node, "sqlite"), false);
  }
  const constraint = { ...partitionNode, type: "constraint" as const };
  assert.equal(sidebarNodeSupportsStructureEdit(constraint, "postgres"), true);
  assert.equal(sidebarNodeSupportsStructureEdit(constraint, "mysql"), false);

  assert.equal(buildDamengPartitionSelectSql({ schema: "APP", tableName: "SALES", partitionName: "P2025" }), 'SELECT * FROM "APP"."SALES" PARTITION ("P2025");');
  assert.equal(buildDamengPartitionSelectSql({ database: "APP", tableName: "SALES", partitionName: "P2025_EAST", isSubpartition: true }), 'SELECT * FROM "APP"."SALES" SUBPARTITION ("P2025_EAST");');
  assert.equal(buildDamengPartitionSelectSql({ schema: 'A"B', tableName: "mixed_sales", partitionName: "p_2025", quoteIdentifiers: false }), 'SELECT * FROM "A""B"."mixed_sales" PARTITION ("p_2025");');
  assert.equal(buildDamengPartitionSelectSql({ schema: "APP", tableName: "SALES", partitionName: "P2025", quoteIdentifiers: false }), "SELECT * FROM APP.SALES PARTITION (P2025);");
});
