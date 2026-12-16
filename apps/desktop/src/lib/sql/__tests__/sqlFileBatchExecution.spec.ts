import { describe, expect, it } from "vitest";
import {
  INHERIT_DEFAULT_TARGET_OPTION,
  SQL_FILE_NEW_TABS_LARGE_BATCH_THRESHOLD,
  clearPerFileOverride,
  deriveInitialPerFileOverrides,
  groupBatchFilesByTarget,
  hasDistinctExecutionTargets,
  isDangerousBatchSql,
  isNewTabExecutableSqlFile,
  pruneInheritedOverridesOnConnectionChange,
  resolveSqlFileTarget,
  runSqlFileNewTabQueue,
  setPerFileConnectionOverride,
  setPerFileDatabaseOverride,
  setPerFileSchemaOverride,
  shouldConfirmLargeNewTabBatch,
  summarizeExecutedQueryTab,
  type SqlFilePerFileTargetOverride,
  type SqlFileTargetConfig,
} from "../sqlFileBatchExecution";

describe("sqlFileBatchExecution", () => {
  const globalTarget: SqlFileTargetConfig = {
    connectionId: "mysql-1",
    database: "app",
    schema: "public",
  };

  it("checks large batch threshold and archive file eligibility", () => {
    expect(shouldConfirmLargeNewTabBatch(SQL_FILE_NEW_TABS_LARGE_BATCH_THRESHOLD)).toBe(false);
    expect(shouldConfirmLargeNewTabBatch(SQL_FILE_NEW_TABS_LARGE_BATCH_THRESHOLD + 1)).toBe(true);
    expect(isNewTabExecutableSqlFile({ fileName: "query.sql" })).toBe(true);
    expect(isNewTabExecutableSqlFile({ fileName: "backup.sql.gz" })).toBe(false);
    expect(isNewTabExecutableSqlFile({ fileName: "dump.zip" })).toBe(false);
    expect(isNewTabExecutableSqlFile({ fileName: "dump.nb3" })).toBe(false);
    expect(isNewTabExecutableSqlFile({ fileName: "part.sql", packageFilePaths: ["/tmp/p1.sql"] })).toBe(false);
  });

  it("resolves inherited targets and per-file connection/database/schema overrides without cross-leaking", () => {
    const overrides: Record<string, SqlFilePerFileTargetOverride> = {
      "/sql/b.sql": { database: "analytics" },
      "/sql/c.sql": { connectionId: "pg-1", database: "warehouse", schema: "bi" },
      "/sql/d.sql": { connectionId: "pg-2" },
    };

    expect(resolveSqlFileTarget("/sql/a.sql", globalTarget, overrides)).toEqual({
      connectionId: "mysql-1",
      database: "app",
      schema: "public",
      isOverridden: false,
      connectionOverridden: false,
      databaseOverridden: false,
      schemaOverridden: false,
    });

    // Overriding database drops the inherited schema from the global database.
    expect(resolveSqlFileTarget("/sql/b.sql", globalTarget, overrides)).toEqual({
      connectionId: "mysql-1",
      database: "analytics",
      isOverridden: true,
      connectionOverridden: false,
      databaseOverridden: true,
      schemaOverridden: false,
    });

    // Overriding connection uses that connection's own database and schema.
    expect(resolveSqlFileTarget("/sql/c.sql", globalTarget, overrides)).toEqual({
      connectionId: "pg-1",
      database: "warehouse",
      schema: "bi",
      isOverridden: true,
      connectionOverridden: true,
      databaseOverridden: true,
      schemaOverridden: true,
    });

    // Switching connection with no database chosen does not leak globalTarget.database/schema.
    expect(resolveSqlFileTarget("/sql/d.sql", globalTarget, overrides)).toEqual({
      connectionId: "pg-2",
      database: "",
      isOverridden: true,
      connectionOverridden: true,
      databaseOverridden: false,
      schemaOverridden: false,
    });
  });

  it("updates, clears, and prunes per-file overrides cleanly", () => {
    let overrides: Record<string, SqlFilePerFileTargetOverride> = {};
    overrides = setPerFileDatabaseOverride(overrides, "/sql/a.sql", "analytics", globalTarget);
    expect(overrides["/sql/a.sql"]).toEqual({ database: "analytics", schema: undefined });

    overrides = setPerFileSchemaOverride(overrides, "/sql/a.sql", "reporting", globalTarget);
    expect(overrides["/sql/a.sql"]).toEqual({ database: "analytics", schema: "reporting" });

    // Setting back to global default removes redundant override.
    overrides = setPerFileDatabaseOverride(overrides, "/sql/a.sql", "app", globalTarget);
    expect(overrides["/sql/a.sql"]).toBeUndefined();

    // Connection override persists across global connection switches, while unpinned DB override prunes.
    overrides = setPerFileDatabaseOverride(overrides, "/sql/unpinned.sql", "staging", globalTarget);
    overrides = setPerFileConnectionOverride(overrides, "/sql/pinned.sql", "pg-1", globalTarget, "bi_db");
    const pruned = pruneInheritedOverridesOnConnectionChange(overrides, "mysql-1", "mysql-2");
    expect(pruned["/sql/unpinned.sql"]).toBeUndefined();
    expect(pruned["/sql/pinned.sql"]).toEqual({ connectionId: "pg-1", database: "bi_db", schema: undefined });

    expect(setPerFileConnectionOverride(pruned, "/sql/pinned.sql", INHERIT_DEFAULT_TARGET_OPTION, globalTarget)).toEqual({});
    expect(clearPerFileOverride(pruned, "/sql/pinned.sql")).toEqual({});
  });

  it("derives initial per-file overrides only for remembered targets that differ from global", () => {
    const remembered: Record<string, SqlFileTargetConfig> = {
      "/sql/1.sql": { connectionId: "mysql-1", database: "app", schema: "public" },
      "/sql/2.sql": { connectionId: "mysql-1", database: "analytics" },
      "/sql/3.sql": { connectionId: "pg-1", database: "dw", schema: "bi" },
    };
    const derived = deriveInitialPerFileOverrides(["/sql/1.sql", "/sql/2.sql", "/sql/3.sql", "/sql/4.sql"], globalTarget, (p) => remembered[p]);
    expect(derived).toEqual({
      "/sql/2.sql": { database: "analytics", schema: "" },
      "/sql/3.sql": { connectionId: "pg-1", database: "dw", schema: "bi" },
    });
  });

  it("groups consecutive files by target while preserving exact execution order", () => {
    const files = ["a.sql", "b.sql", "c.sql", "d.sql"];
    const targets: SqlFileTargetConfig[] = [
      { connectionId: "mysql-1", database: "app" },
      { connectionId: "mysql-1", database: "app" },
      { connectionId: "pg-1", database: "analytics", schema: "bi" },
      { connectionId: "mysql-1", database: "app" },
    ];
    expect(hasDistinctExecutionTargets(targets)).toBe(true);
    expect(hasDistinctExecutionTargets([targets[0]!, targets[1]!])).toBe(false);

    const groups = groupBatchFilesByTarget(files, (_f, idx) => targets[idx]!);
    expect(groups).toHaveLength(3);
    expect(groups[0]!.items.map((item) => item.file)).toEqual(["a.sql", "b.sql"]);
    expect(groups[1]!.items.map((item) => item.fileIndex)).toEqual([2]);
    expect(groups[1]!.target).toEqual({ connectionId: "pg-1", database: "analytics", schema: "bi" });
    expect(groups[2]!.items.map((item) => item.file)).toEqual(["d.sql"]);
  });

  it("detects dangerous SQL without false positives on read queries or comments", () => {
    expect(isDangerousBatchSql("SELECT * FROM users; -- DROP TABLE users;", "mysql")).toBe(false);
    expect(isDangerousBatchSql("SELECT 'DELETE FROM users';", "postgres")).toBe(false);
    expect(isDangerousBatchSql("INSERT INTO logs VALUES (1);", "mysql")).toBe(false);
    expect(isDangerousBatchSql("DELETE FROM users WHERE id = 1;", "mysql")).toBe(true);
    expect(isDangerousBatchSql("DROP TABLE temp_reports;", "postgres")).toBe(true);
    expect(isDangerousBatchSql("WITH doomed AS (SELECT id FROM users) DELETE FROM users USING doomed WHERE users.id = doomed.id;", "postgres")).toBe(true);
  });

  it("summarizes executed query tab results including multi-statement errors", () => {
    expect(summarizeExecutedQueryTab(undefined)).toEqual({
      statementCount: 0,
      successCount: 0,
      failureCount: 0,
      affectedRows: 0,
    });
    expect(
      summarizeExecutedQueryTab({
        result: { columns: ["id"], rows: [[1]], affected_rows: 1, execution_time_ms: 5 },
        results: [
          { columns: ["id"], rows: [[1]], affected_rows: 2, execution_time_ms: 5 },
          { columns: ["Error"], rows: [["relation does not exist"]], affected_rows: 0, execution_time_ms: 0, execution_error: true },
        ],
      }),
    ).toEqual({
      statementCount: 2,
      successCount: 1,
      failureCount: 1,
      affectedRows: 2,
      firstError: "relation does not exist",
    });
  });

  it("executes queued new-tab items strictly sequentially in order", async () => {
    const events: string[] = [];
    const items = [
      { filePath: "/sql/1.sql", fileName: "1.sql", target: { connectionId: "c1", database: "db1" } },
      { filePath: "/sql/2.sql", fileName: "2.sql", target: { connectionId: "c2", database: "db2" } },
      { filePath: "/sql/3.sql", fileName: "3.sql", target: { connectionId: "c1", database: "db1" } },
    ];
    let inFlight = 0;
    let maxInFlight = 0;

    const result = await runSqlFileNewTabQueue({
      items,
      continueOnError: true,
      isCancelled: () => false,
      getItemMeta: (item) => item,
      executeItem: async (item, index) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        events.push(`start:${item.fileName}`);
        await Promise.resolve();
        events.push(`end:${item.fileName}`);
        inFlight -= 1;
        return {
          status: "done",
          tabId: `tab-${index + 1}`,
          statementCount: 1,
          successCount: 1,
          failureCount: 0,
          affectedRows: index + 1,
        };
      },
    });

    expect(maxInFlight).toBe(1);
    expect(events).toEqual(["start:1.sql", "end:1.sql", "start:2.sql", "end:2.sql", "start:3.sql", "end:3.sql"]);
    expect(result.status).toBe("done");
    expect(result.completedFiles).toBe(3);
    expect(result.successCount).toBe(3);
    expect(result.failureCount).toBe(0);
    expect(result.affectedRows).toBe(6);
    expect(result.items.map((item) => item.tabId)).toEqual(["tab-1", "tab-2", "tab-3"]);
  });

  it("respects stop-on-error vs continue-on-error in queued execution", async () => {
    const items = [
      { filePath: "/sql/1.sql", fileName: "1.sql", target: { connectionId: "c1", database: "db1" } },
      { filePath: "/sql/2.sql", fileName: "2.sql", target: { connectionId: "c1", database: "db1" } },
      { filePath: "/sql/3.sql", fileName: "3.sql", target: { connectionId: "c1", database: "db1" } },
    ];

    const stopped = await runSqlFileNewTabQueue({
      items,
      continueOnError: false,
      isCancelled: () => false,
      getItemMeta: (item) => item,
      executeItem: async (_item, index) => {
        if (index === 1) return { status: "error", tabId: "tab-2", statementCount: 1, failureCount: 1, error: "syntax error" };
        return { status: "done", tabId: `tab-${index + 1}`, statementCount: 1, successCount: 1 };
      },
    });

    expect(stopped.status).toBe("error");
    expect(stopped.firstError).toBe("syntax error");
    expect(stopped.items.map((i) => i.status)).toEqual(["done", "error", "skipped"]);

    const continued = await runSqlFileNewTabQueue({
      items,
      continueOnError: true,
      isCancelled: () => false,
      getItemMeta: (item) => item,
      executeItem: async (_item, index) => {
        if (index === 1) throw new Error("timeout");
        return { status: "done", tabId: `tab-${index + 1}`, statementCount: 1, successCount: 1 };
      },
    });

    expect(continued.status).toBe("done");
    expect(continued.successCount).toBe(2);
    expect(continued.failureCount).toBe(1);
    expect(continued.items.map((i) => i.status)).toEqual(["done", "error", "done"]);
  });

  it("stops launching remaining files when cancelled mid-queue", async () => {
    let cancelled = false;
    const executed: string[] = [];
    const items = [
      { filePath: "/sql/1.sql", fileName: "1.sql", target: { connectionId: "c1", database: "db1" } },
      { filePath: "/sql/2.sql", fileName: "2.sql", target: { connectionId: "c1", database: "db1" } },
      { filePath: "/sql/3.sql", fileName: "3.sql", target: { connectionId: "c1", database: "db1" } },
    ];

    const result = await runSqlFileNewTabQueue({
      items,
      continueOnError: true,
      isCancelled: () => cancelled,
      getItemMeta: (item) => item,
      executeItem: async (item) => {
        executed.push(item.fileName);
        if (item.fileName === "2.sql") {
          cancelled = true;
          return { status: "cancelled", tabId: "tab-2" };
        }
        return { status: "done", tabId: "tab-1", statementCount: 1, successCount: 1 };
      },
    });

    expect(executed).toEqual(["1.sql", "2.sql"]);
    expect(result.status).toBe("cancelled");
    expect(result.items.map((i) => i.status)).toEqual(["done", "cancelled", "cancelled"]);
  });
});
