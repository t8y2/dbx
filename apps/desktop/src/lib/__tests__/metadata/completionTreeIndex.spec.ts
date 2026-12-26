import { describe, expect, it } from "vitest";
import { completionSchemasFromTree, completionTablesFromTree } from "@/lib/metadata/completionTreeIndex";
import type { TreeNode } from "@/types/database";

describe("completionTreeIndex", () => {
  it("preserves PostgreSQL table spelling within a single schema", () => {
    const tree: TreeNode[] = ["Users", "users"].map((label) => ({ id: label, label, type: "table", connectionId: "conn", database: "app", schema: "public" }));
    expect(completionTablesFromTree(tree, "conn", "app", "public", undefined, { exactSchema: true }).map((table) => table.name)).toEqual(["Users", "users"]);
    expect(completionTablesFromTree(tree, "conn", "app", "public")).toHaveLength(1);
  });

  it("retains same-named tables in distinct PostgreSQL schemas", () => {
    const tree: TreeNode[] = ["Tenant", "tenant"].map((schema) => ({
      id: schema,
      label: schema,
      type: "schema",
      schema,
      connectionId: "conn",
      database: "app",
      children: [{ id: schema + ".users", label: "users", type: "table", connectionId: "conn", database: "app", schema }],
    }));
    const options = { exactSchema: true };
    expect(completionSchemasFromTree(tree, "conn", "app", options)).toEqual(["Tenant", "tenant"]);
    expect(completionTablesFromTree(tree, "conn", "app", undefined, undefined, options).map((table) => table.schema)).toEqual(["Tenant", "tenant"]);
    expect(completionTablesFromTree(tree, "conn", "app", "Tenant", undefined, options).map((table) => table.schema)).toEqual(["Tenant"]);
  });

  it("extracts PrestoSQL schemas and loaded grouped tables from the sidebar tree", () => {
    const tree: TreeNode[] = [
      {
        id: "conn",
        label: "PrestoSQL",
        type: "connection",
        connectionId: "conn",
        children: [
          {
            id: "conn:hive",
            label: "hive",
            type: "database",
            connectionId: "conn",
            database: "hive",
            children: [
              {
                id: "conn:hive:sales_analytics",
                label: "sales_analytics",
                type: "schema",
                connectionId: "conn",
                database: "hive",
                schema: "sales_analytics",
                children: [
                  {
                    id: "conn:hive:sales_analytics:__tables",
                    label: "tree.tables",
                    type: "group-tables",
                    connectionId: "conn",
                    database: "hive",
                    schema: "sales_analytics",
                    children: [
                      {
                        id: "conn:hive:sales_analytics:__tables:daily_revenue",
                        label: "daily_revenue",
                        type: "table",
                        connectionId: "conn",
                        database: "hive",
                        schema: "sales_analytics",
                        comment: "Daily revenue summary",
                      },
                      {
                        id: "conn:hive:sales_analytics:__tables:daily_revenue_view",
                        label: "daily_revenue_view",
                        type: "view",
                        connectionId: "conn",
                        database: "hive",
                        schema: "sales_analytics",
                      },
                      {
                        id: "conn:hive:sales_analytics:__tables:daily_revenue_mv",
                        label: "daily_revenue_mv",
                        type: "materialized_view",
                        connectionId: "conn",
                        database: "hive",
                        schema: "sales_analytics",
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ];

    expect(completionSchemasFromTree(tree, "conn", "hive")).toEqual(["sales_analytics"]);
    const expected = [
      { name: "daily_revenue", schema: "sales_analytics", type: "table", detail: "→ Daily revenue summary", comment: "Daily revenue summary" },
      { name: "daily_revenue_view", schema: "sales_analytics", type: "view" },
      { name: "daily_revenue_mv", schema: "sales_analytics", type: "materialized_view" },
    ];
    expect(completionTablesFromTree(tree, "conn", "hive", "sales_analytics")).toEqual(expected);
    expect(completionTablesFromTree(tree, "conn", "hive")).toEqual(expected);
  });

  it("isolates Doris internal and external catalog tables with the same database name", () => {
    const tree: TreeNode[] = [
      {
        id: "internal-orders",
        label: "orders",
        type: "table",
        connectionId: "doris",
        database: "sales",
      },
      {
        id: "hive-orders",
        label: "orders",
        type: "table",
        connectionId: "doris",
        catalog: "hive_catalog",
        database: "sales",
      },
    ];

    expect(completionTablesFromTree(tree, "doris", "sales")).toEqual([{ name: "orders", schema: undefined, type: "table" }]);
    expect(completionTablesFromTree(tree, "doris", "sales", undefined, "hive_catalog")).toEqual([{ name: "orders", catalog: "hive_catalog", schema: undefined, type: "table" }]);
  });

  it("preserves TDengine stable metadata from the sidebar tree", () => {
    const tree: TreeNode[] = [
      {
        id: "tdengine-stable",
        label: "test_tb",
        type: "table",
        tableType: "STABLE",
        connectionId: "tdengine",
        database: "issue_5685",
      },
    ];

    expect(completionTablesFromTree(tree, "tdengine", "issue_5685")).toEqual([{ name: "test_tb", schema: undefined, type: "table", tableType: "STABLE" }]);
  });

  it("matches connection-root-schema Dameng tree nodes across database labels when matchAnyDatabase is enabled", () => {
    const tree: TreeNode[] = [
      {
        id: "dm-conn",
        label: "Dameng",
        type: "connection",
        connectionId: "dm-1",
        children: [
          {
            id: "dm-1:SYSDBA",
            label: "SYSDBA",
            type: "schema",
            connectionId: "dm-1",
            database: "SYSDBA",
            schema: "SYSDBA",
            children: [
              {
                id: "dm-1:SYSDBA:SYS_USER",
                label: "SYS_USER",
                type: "table",
                connectionId: "dm-1",
                database: "SYSDBA",
                schema: "SYSDBA",
              },
            ],
          },
          {
            id: "dm-1:DMHR",
            label: "DMHR",
            type: "schema",
            connectionId: "dm-1",
            database: "DMHR",
            schema: "DMHR",
            children: [
              {
                id: "dm-1:DMHR:EMPLOYEE",
                label: "EMPLOYEE",
                type: "table",
                connectionId: "dm-1",
                database: "DMHR",
                schema: "DMHR",
              },
            ],
          },
        ],
      },
      {
        id: "other-conn:SYSDBA:SYS_USER",
        label: "OTHER_TABLE",
        type: "table",
        connectionId: "dm-2",
        database: "SYSDBA",
        schema: "SYSDBA",
      },
    ];

    expect(completionSchemasFromTree(tree, "dm-1", "")).toEqual([]);
    expect(completionSchemasFromTree(tree, "dm-1", "", { matchAnyDatabase: true })).toEqual(["SYSDBA", "DMHR"]);
    expect(completionTablesFromTree(tree, "dm-1", "", undefined, undefined, { matchAnyDatabase: true })).toEqual([
      { name: "SYS_USER", schema: "SYSDBA", type: "table" },
      { name: "EMPLOYEE", schema: "DMHR", type: "table" },
    ]);
    expect(completionTablesFromTree(tree, "dm-1", "", "dmhr", undefined, { matchAnyDatabase: true })).toEqual([{ name: "EMPLOYEE", schema: "DMHR", type: "table" }]);
  });
});
