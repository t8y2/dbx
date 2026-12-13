import { describe, expect, it, vi } from "vitest";
import {
  buildBatchRefreshTableTargets,
  canBatchForceRefreshTreeNode,
  createInitialBatchRefreshItems,
  DEFAULT_BATCH_STRUCTURE_REFRESH_CONCURRENCY,
  isLargeBatchStructureRefresh,
  LARGE_BATCH_STRUCTURE_REFRESH_THRESHOLD,
  matchOpenTableViewKind,
  resetFailedItemsForRetry,
  runBatchForceRefresh,
  selectRetryFailedTargets,
  summarizeBatchRefreshItems,
  supportsBatchForceRefreshTableStructures,
  tableTargetCachePrefixes,
  type BatchStructureRefreshTableTarget,
} from "@/lib/sidebar/batchForceRefreshTableStructures";
import type { ConnectionConfig, DatabaseType, QueryTab, TreeNode } from "@/types/database";

function makeTargets(count: number, schema = "public"): BatchStructureRefreshTableTarget[] {
  return buildBatchRefreshTableTargets({
    connectionId: "conn-1",
    database: "app",
    tables: Array.from({ length: count }, (_, index) => ({
      schema,
      metadataSchema: schema,
      tableName: `t_${index + 1}`,
      tableType: "TABLE",
    })),
  });
}

describe("batchForceRefreshTableStructures", () => {
  describe("database & tree node eligibility", () => {
    it.each<DatabaseType>(["mysql", "postgres", "sqlite", "sqlserver", "oracle", "dameng", "kingbase", "clickhouse", "doris", "starrocks", "duckdb", "jdbc"])("enables batch force refresh for relational database type %s", (dbType) => {
      expect(supportsBatchForceRefreshTableStructures(dbType)).toBe(true);
    });

    it.each<DatabaseType>([
      "redis",
      "mq",
      "mqtt",
      "mongodb",
      "elasticsearch",
      "easysearch",
      "meilisearch",
      "solr",
      "couchdb",
      "qdrant",
      "milvus",
      "weaviate",
      "chromadb",
      "etcd",
      "zookeeper",
      "nacos",
      "consul",
      "hbase",
      "neo4j",
      "nebula",
      "dynamodb",
      "influxdb",
      "influxdb3",
      "victoriametrics",
      "salesforce",
      "plugin",
    ])("hides batch force refresh for non-relational / unsupported type %s", (dbType) => {
      expect(supportsBatchForceRefreshTableStructures(dbType)).toBe(false);
    });

    it("allows database, schema, and group-tables nodes on relational databases and rejects other nodes", () => {
      const base = { connectionId: "c1", database: "app", schema: "public" };
      expect(canBatchForceRefreshTreeNode("postgres", { ...base, type: "database" })).toBe(true);
      expect(canBatchForceRefreshTreeNode("postgres", { ...base, type: "schema" })).toBe(true);
      expect(canBatchForceRefreshTreeNode("postgres", { ...base, type: "group-tables" })).toBe(true);
      expect(canBatchForceRefreshTreeNode("mysql", { connectionId: "c1", database: "shop", type: "database" })).toBe(true);
      expect(canBatchForceRefreshTreeNode("mysql", { connectionId: "c1", database: "shop", type: "group-tables" })).toBe(true);

      expect(canBatchForceRefreshTreeNode("postgres", { ...base, type: "connection" })).toBe(false);
      expect(canBatchForceRefreshTreeNode("postgres", { ...base, type: "table" })).toBe(false);
      expect(canBatchForceRefreshTreeNode("postgres", { ...base, type: "view" })).toBe(false);
      expect(canBatchForceRefreshTreeNode("postgres", { ...base, type: "group-views" })).toBe(false);
      expect(canBatchForceRefreshTreeNode("sqlserver", { ...base, type: "database", linkedServer: "REMOTE" })).toBe(false);
      expect(canBatchForceRefreshTreeNode("redis", { connectionId: "r1", database: "0", type: "redis-db" } as TreeNode)).toBe(false);
      expect(canBatchForceRefreshTreeNode("mongodb", { connectionId: "m1", database: "shop", type: "mongo-db" } as TreeNode)).toBe(false);
      expect(canBatchForceRefreshTreeNode("postgres", { connectionId: "c1", database: "app", schema: "", type: "schema" })).toBe(false);
      expect(canBatchForceRefreshTreeNode("spanner", { connectionId: "s1", database: "projects/p/instances/i/databases/d", schema: "", type: "schema" })).toBe(true);
    });
  });

  describe("target normalization, cache prefixes, and large-DB threshold", () => {
    it("filters out views, deduplicates tables, and qualifies multi-schema display names", () => {
      const targets = buildBatchRefreshTableTargets({
        connectionId: "c1",
        database: "app",
        multiSchema: true,
        tables: [
          { schema: "public", metadataSchema: "public", tableName: "users", tableType: "TABLE" },
          { schema: "public", metadataSchema: "public", tableName: "users", tableType: "BASE TABLE" },
          { schema: "public", metadataSchema: "public", tableName: "v_users", tableType: "VIEW" },
          { schema: "sales", metadataSchema: "sales", tableName: "mv_orders", tableType: "MATERIALIZED_VIEW" },
          { schema: "sales", metadataSchema: "sales", tableName: "orders", tableType: "TABLE" },
        ],
      });
      expect(targets.map((t) => t.displayName)).toEqual(["public.users", "sales.orders"]);
    });

    it("builds exact per-table cache prefixes even when metadataSchema is empty", () => {
      const prefixes = tableTargetCachePrefixes({
        connectionId: "c1",
        database: "app",
        schema: "",
        metadataSchema: "",
        tableName: "orders",
      });
      expect(prefixes).toContain("object-meta:v1:c1:app::orders:");
      expect(prefixes).toContain("object-ddl:v1:c1:app::orders:");
      expect(prefixes).toContain("object-meta:v1:c1:app:app:orders:");
      expect(prefixes).toContain("object-ddl:v1:c1:app:app:orders:");
    });

    it("detects large scopes above the threshold", () => {
      expect(LARGE_BATCH_STRUCTURE_REFRESH_THRESHOLD).toBe(50);
      expect(DEFAULT_BATCH_STRUCTURE_REFRESH_CONCURRENCY).toBe(4);
      expect(isLargeBatchStructureRefresh(0)).toBe(false);
      expect(isLargeBatchStructureRefresh(50)).toBe(false);
      expect(isLargeBatchStructureRefresh(51)).toBe(true);
      expect(isLargeBatchStructureRefresh(11, 10)).toBe(true);
    });
  });

  describe("runBatchForceRefresh orchestration", () => {
    it("handles empty table list immediately", async () => {
      const refreshTable = vi.fn();
      const result = await runBatchForceRefresh({ items: [], refreshTable });
      expect(result.status).toBe("empty");
      expect(result.progress.total).toBe(0);
      expect(result.progress.percent).toBe(100);
      expect(refreshTable).not.toHaveBeenCalled();
    });

    it("enforces bounded concurrency across the worker pool", async () => {
      const targets = makeTargets(10);
      const items = createInitialBatchRefreshItems(targets);
      let inFlight = 0;
      let maxInFlight = 0;

      const result = await runBatchForceRefresh({
        items,
        concurrency: 3,
        refreshTable: async () => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 10));
          inFlight--;
        },
      });

      expect(result.status).toBe("completed");
      expect(maxInFlight).toBeLessThanOrEqual(3);
      expect(maxInFlight).toBe(3);
      expect(result.progress.succeeded).toBe(10);
      expect(result.progress.failed).toBe(0);
      expect(result.progress.percent).toBe(100);
    });

    it("supports partial failures and retrying ONLY failed tables", async () => {
      const targets = makeTargets(5);
      const initial = createInitialBatchRefreshItems(targets);
      const failOnce = new Set(["t_2", "t_4"]);
      const attemptedFirst: string[] = [];

      const firstRun = await runBatchForceRefresh({
        items: initial,
        concurrency: 2,
        refreshTable: async (target) => {
          attemptedFirst.push(target.tableName);
          if (failOnce.has(target.tableName)) {
            throw new Error(`timeout on ${target.tableName}`);
          }
        },
      });

      expect(firstRun.status).toBe("partial_failure");
      expect(firstRun.progress.succeeded).toBe(3);
      expect(firstRun.progress.failed).toBe(2);
      expect(firstRun.failedTargets.map((t) => t.tableName)).toEqual(["t_2", "t_4"]);
      expect(firstRun.items.find((item) => item.target.tableName === "t_2")?.error).toContain("timeout on t_2");

      // Retry ONLY failed tables: already-succeeded tables must NOT be re-run!
      const failedKeys = new Set(selectRetryFailedTargets(firstRun.items).map((t) => t.key));
      const resetItems = resetFailedItemsForRetry(firstRun.items);
      const attemptedRetry: string[] = [];

      const retryRun = await runBatchForceRefresh({
        items: resetItems,
        targetKeys: failedKeys,
        concurrency: 2,
        refreshTable: async (target) => {
          attemptedRetry.push(target.tableName);
        },
      });

      expect(attemptedRetry.sort()).toEqual(["t_2", "t_4"]);
      expect(retryRun.status).toBe("completed");
      expect(retryRun.progress.succeeded).toBe(5);
      expect(retryRun.progress.failed).toBe(0);
      expect(retryRun.succeededTargets.map((t) => t.tableName).sort()).toEqual(["t_2", "t_4"]);
    });

    it("cancels queued tables cleanly when AbortSignal triggers mid-run", async () => {
      const targets = makeTargets(6);
      const items = createInitialBatchRefreshItems(targets);
      const controller = new AbortController();
      const started: string[] = [];
      let releaseFirst!: () => void;

      const promise = runBatchForceRefresh({
        items,
        concurrency: 2,
        signal: controller.signal,
        refreshTable: async (target, signal) => {
          started.push(target.tableName);
          if (target.tableName === "t_1") {
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
          } else {
            await new Promise<void>((_, reject) => {
              const abort = () => {
                const err = new Error("Aborted");
                err.name = "AbortError";
                reject(err);
              };
              if (signal.aborted) abort();
              else signal.addEventListener("abort", abort, { once: true });
            });
          }
        },
      });

      await vi.waitFor(() => expect(started).toEqual(["t_1", "t_2"]));
      controller.abort();
      releaseFirst();
      const result = await promise;

      expect(result.status).toBe("cancelled");
      expect(started).toEqual(["t_1", "t_2"]);
      expect(result.progress.succeeded).toBe(1);
      expect(result.progress.cancelled).toBe(5);
      expect(result.progress.failed).toBe(0);
      expect(summarizeBatchRefreshItems(result.items).pending).toBe(0);
    });
  });

  describe("open tab matching", () => {
    const pgConn = { id: "pg-1", db_type: "postgres", name: "PG", host: "localhost", port: 5432, username: "postgres", password: "" } as ConnectionConfig;
    const mysqlConn = { id: "my-1", db_type: "mysql", name: "MySQL", host: "localhost", port: 3306, username: "root", password: "" } as ConnectionConfig;

    it("matches open Table Structure and TABLE DDL viewer tabs while ignoring views and unrelated tables", () => {
      const targets = buildBatchRefreshTableTargets({
        connectionId: "pg-1",
        database: "app",
        tables: [{ schema: "public", metadataSchema: "public", tableName: "users", tableType: "TABLE" }],
      });

      const structureTab = { mode: "structure", connectionId: "pg-1", database: "app", schema: "public", structureTableName: "USERS" } as QueryTab;
      const exactMismatch = { mode: "structure", connectionId: "pg-1", database: "app", schema: "public", structureTableName: "USERS", structureExactIdentity: true } as QueryTab;
      const exactMatch = { mode: "structure", connectionId: "pg-1", database: "app", schema: "public", structureTableName: "users", structureExactIdentity: true } as QueryTab;
      const ddlTableTab = { mode: "query", connectionId: "pg-1", database: "app", ddlViewer: { schema: "public", tableName: "users", objectType: "TABLE" } } as QueryTab;
      const ddlViewTab = { mode: "query", connectionId: "pg-1", database: "app", ddlViewer: { schema: "public", tableName: "users", objectType: "VIEW" } } as QueryTab;
      const otherDbTab = { mode: "structure", connectionId: "pg-1", database: "other", schema: "public", structureTableName: "users" } as QueryTab;

      expect(matchOpenTableViewKind(structureTab, targets, pgConn)).toBe("structure");
      expect(matchOpenTableViewKind(exactMismatch, targets, pgConn)).toBeNull();
      expect(matchOpenTableViewKind(exactMatch, targets, pgConn)).toBe("structure");
      expect(matchOpenTableViewKind(ddlTableTab, targets, pgConn)).toBe("ddl");
      expect(matchOpenTableViewKind(ddlViewTab, targets, pgConn)).toBeNull();
      expect(matchOpenTableViewKind(otherDbTab, targets, pgConn)).toBeNull();
    });

    it("matches MySQL flat database tabs where schema defaults to database", () => {
      const targets = buildBatchRefreshTableTargets({
        connectionId: "my-1",
        database: "shop",
        tables: [{ schema: "", metadataSchema: "shop", tableName: "orders", tableType: "TABLE" }],
      });
      const structureTab = { mode: "structure", connectionId: "my-1", database: "shop", structureTableName: "orders" } as QueryTab;
      const ddlTab = { mode: "query", connectionId: "my-1", database: "shop", ddlViewer: { tableName: "orders" } } as QueryTab;

      expect(matchOpenTableViewKind(structureTab, targets, mysqlConn)).toBe("structure");
      expect(matchOpenTableViewKind(ddlTab, targets, mysqlConn)).toBe("ddl");
    });
  });
});
