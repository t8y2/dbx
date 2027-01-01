import { describe, expect, it } from "vitest";
import {
  applySidebarDatabaseStorage,
  applySidebarTableStorage,
  formatSidebarObjectStorage,
  formatSidebarTableStatistics,
  indexSidebarTableStorage,
  sidebarDatabaseNames,
  sidebarTableStorageScopes,
  supportsSidebarDatabaseStorage,
  supportsSidebarTableStorage,
} from "@/lib/sidebar/sidebarDatabaseStorage";
import type { ConnectionConfig, TreeNode } from "@/types/database";

function config(dbType: ConnectionConfig["db_type"]): ConnectionConfig {
  return { id: "connection", name: "connection", db_type: dbType } as ConnectionConfig;
}

describe("sidebar database storage", () => {
  it("keeps database totals PostgreSQL-specific while reusing supported table statistics", () => {
    expect(supportsSidebarDatabaseStorage(config("postgres"))).toBe(true);
    expect(supportsSidebarDatabaseStorage(config("mysql"))).toBe(false);
    expect(supportsSidebarDatabaseStorage({ ...config("postgres"), driver_profile: "cockroachdb" })).toBe(false);

    for (const dbType of ["mysql", "postgres", "sqlserver", "oracle", "clickhouse", "dameng", "gaussdb", "kingbase", "gbase", "doris", "starrocks"] as const) {
      expect(supportsSidebarTableStorage(config(dbType))).toBe(true);
    }
    expect(supportsSidebarTableStorage(config("jdbc"))).toBe(false);
    expect(supportsSidebarTableStorage({ ...config("postgres"), driver_profile: "cockroachdb" })).toBe(false);
    expect(supportsSidebarTableStorage({ ...config("gbase8s"), driver_profile: "gbase8s" })).toBe(false);
  });

  it("requests and applies only visible database nodes", () => {
    const nodes: TreeNode[] = [
      { id: "a", label: "app", type: "database", connectionId: "connection", database: "app" },
      { id: "b", label: "hidden", type: "database", connectionId: "connection", database: "hidden" },
      { id: "utility", label: "users", type: "user-admin", connectionId: "connection" },
    ];
    expect(sidebarDatabaseNames(nodes)).toEqual(["app", "hidden"]);
    expect(applySidebarDatabaseStorage(nodes, [{ name: "app", size_bytes: 2048 }])).toBe(true);
    expect(nodes[0].sizeBytes).toBe(2048);
    expect(nodes[1].sizeBytes).toBeUndefined();
  });

  it("keeps unavailable values blank and formats known sizes compactly", () => {
    expect(formatSidebarObjectStorage(null)).toBe("");
    expect(formatSidebarObjectStorage(0)).toBe("0 B");
    expect(formatSidebarObjectStorage(1536)).toBe("1.5 KB");
    expect(formatSidebarObjectStorage(15 * 1024 * 1024)).toBe("15 MB");
    expect(formatSidebarObjectStorage(15.25 * 1024 * 1024)).toBe("15.3 MB");
  });

  it("collects table scopes and applies PostgreSQL table sizes without crossing schemas", () => {
    const publicTable: TreeNode = { id: "public-users", label: "users", type: "table", connectionId: "connection", database: "app", schema: "public" };
    const auditTable: TreeNode = { id: "audit-users", label: "users", type: "table", connectionId: "connection", database: "app", schema: "audit" };
    const nodes: TreeNode[] = [
      { id: "public", label: "public", type: "schema", connectionId: "connection", database: "app", schema: "public", children: [publicTable] },
      { id: "audit", label: "audit", type: "schema", connectionId: "connection", database: "app", schema: "audit", children: [auditTable] },
    ];

    expect(sidebarTableStorageScopes([publicTable, auditTable])).toEqual([
      { connectionId: "connection", database: "app", schema: "public" },
      { connectionId: "connection", database: "app", schema: "audit" },
    ]);
    expect(applySidebarTableStorage(nodes, { connectionId: "connection", database: "app", schema: "public" }, [{ name: "users", schema: "public", total_bytes: 8192 }])).toBe(true);
    expect(publicTable.sizeBytes).toBe(8192);
    expect(auditTable.sizeBytes).toBeUndefined();
  });

  it("keeps row estimates for the requested schema, including zero, and clears stale estimates", () => {
    const table: TreeNode = { id: "t", type: "table", label: "users", connectionId: "c", database: "db", schema: "public" };
    const scope = { connectionId: "c", database: "db", schema: "public" };
    const index = indexSidebarTableStorage(scope, [
      { name: "users", schema: "public", estimated_rows: 0, total_bytes: 1024 },
      { name: "users", schema: "audit", estimated_rows: 20, total_bytes: 2048 },
    ]);
    const rows = (count: number) => count + " 行";
    expect(formatSidebarTableStatistics(index.get("users"), rows)).toBe("≈0 行 · 1 KB");
    expect(applySidebarTableStorage([table], scope, index)).toBe(true);
    expect(formatSidebarTableStatistics(table, rows)).toBe("≈0 行 · 1 KB");
    expect(applySidebarTableStorage([table], scope, index)).toBe(false);
    expect(applySidebarTableStorage([table], scope, [{ name: "users", total_bytes: 1024 }])).toBe(true);
    expect(formatSidebarTableStatistics(table, rows)).toBe("1 KB");
    expect(formatSidebarTableStatistics({ estimatedRows: 12 }, rows)).toBe("≈12 行");
    for (const estimatedRows of [-1, NaN, Infinity, undefined, null]) {
      expect(formatSidebarTableStatistics({ estimatedRows }, rows)).toBe("");
    }
  });

  it("applies database-scoped MySQL statistics to tree nodes without a schema", () => {
    const table: TreeNode = { id: "products", label: "products", type: "table", connectionId: "connection", database: "shop" };
    expect(applySidebarTableStorage([table], { connectionId: "connection", database: "shop", schema: "" }, [{ name: "products", schema: "shop", total_bytes: 49152 }])).toBe(true);
    expect(table.sizeBytes).toBe(49152);
  });

  it("sizes Doris/StarRocks tables in the internal catalog without touching external catalogs", () => {
    const internalTable: TreeNode = { id: "orders", label: "orders", type: "table", connectionId: "connection", database: "shop" };
    const externalTable: TreeNode = { id: "orders-catalog", label: "orders", type: "table", connectionId: "connection", database: "shop", catalog: "hive" };

    // The statistics RPC has no catalog dimension, so only internal-catalog
    // tables become scopes; external catalogs would otherwise read a same-named
    // database from the default catalog.
    expect(sidebarTableStorageScopes([internalTable, externalTable])).toEqual([{ connectionId: "connection", database: "shop", schema: "" }]);

    expect(applySidebarTableStorage([internalTable, externalTable], { connectionId: "connection", database: "shop", schema: "" }, [{ name: "orders", total_bytes: 4096 }])).toBe(true);
    expect(internalTable.sizeBytes).toBe(4096);
    expect(externalTable.sizeBytes).toBeUndefined();
  });
});
