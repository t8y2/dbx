import { strict as assert } from "node:assert";
import { test } from "vitest";
import {
  deriveInitialPerFileOverrides,
  groupBatchFilesByTarget,
  isDangerousBatchSql,
  isNewTabExecutableSqlFile,
  pruneInheritedOverridesOnConnectionChange,
  resolveSqlFileTarget,
  runSqlFileNewTabQueue,
  setPerFileConnectionOverride,
  setPerFileDatabaseOverride,
  shouldConfirmLargeNewTabBatch,
  type SqlFileTargetConfig,
} from "../../apps/desktop/src/lib/sql/sqlFileBatchExecution.ts";

test("resolves global defaults and per-file connection/database overrides", () => {
  const globalTarget: SqlFileTargetConfig = { connectionId: "mysql-1", database: "app", schema: "public" };
  let overrides = setPerFileDatabaseOverride({}, "/batch/a.sql", "reporting", globalTarget);
  overrides = setPerFileConnectionOverride(overrides, "/batch/b.sql", "pg-1", globalTarget, "warehouse");

  const resolvedInherited = resolveSqlFileTarget("/batch/default.sql", globalTarget, overrides);
  assert.equal(resolvedInherited.connectionId, "mysql-1");
  assert.equal(resolvedInherited.database, "app");
  assert.equal(resolvedInherited.schema, "public");
  assert.equal(resolvedInherited.isOverridden, false);

  const resolvedDbOverride = resolveSqlFileTarget("/batch/a.sql", globalTarget, overrides);
  assert.equal(resolvedDbOverride.connectionId, "mysql-1");
  assert.equal(resolvedDbOverride.database, "reporting");
  assert.equal(resolvedDbOverride.schema, undefined);
  assert.equal(resolvedDbOverride.isOverridden, true);

  const resolvedConnOverride = resolveSqlFileTarget("/batch/b.sql", globalTarget, overrides);
  assert.equal(resolvedConnOverride.connectionId, "pg-1");
  assert.equal(resolvedConnOverride.database, "warehouse");
  assert.equal(resolvedConnOverride.connectionOverridden, true);

  const pruned = pruneInheritedOverridesOnConnectionChange(overrides, "mysql-1", "mysql-2");
  assert.equal(pruned["/batch/a.sql"], undefined);
  assert.equal(pruned["/batch/b.sql"]?.connectionId, "pg-1");
});

test("restores a remembered schema even when another database uses the same schema name", () => {
  const globalTarget = { connectionId: "pg", database: "db1", schema: "tenant" };
  const remembered = { connectionId: "pg", database: "db2", schema: "tenant" };
  const overrides = deriveInitialPerFileOverrides(["/batch/b.sql"], globalTarget, () => remembered);
  const { connectionId, database, schema } = resolveSqlFileTarget("/batch/b.sql", globalTarget, overrides);
  assert.deepEqual({ connectionId, database, schema }, remembered);
});

test("groups consecutive batch files by resolved target without reordering", () => {
  const files = ["/batch/1.sql", "/batch/2.sql", "/batch/3.sql", "/batch/4.sql"];
  const targets: SqlFileTargetConfig[] = [
    { connectionId: "c1", database: "db1" },
    { connectionId: "c1", database: "db1" },
    { connectionId: "c2", database: "db2" },
    { connectionId: "c1", database: "db1" },
  ];
  const groups = groupBatchFilesByTarget(files, (_file, index) => targets[index]!);
  assert.equal(groups.length, 3);
  assert.deepEqual(
    groups.map((group) => group.items.map((item) => item.fileIndex)),
    [[0, 1], [2], [3]],
  );
});

test("enforces sequential execution order, stop-on-error, continue-on-error, and cancellation", async () => {
  const items = [
    { filePath: "/batch/1.sql", fileName: "1.sql", target: { connectionId: "c1", database: "db1" } },
    { filePath: "/batch/2.sql", fileName: "2.sql", target: { connectionId: "c2", database: "db2" } },
    { filePath: "/batch/3.sql", fileName: "3.sql", target: { connectionId: "c1", database: "db1" } },
  ];

  const order: string[] = [];
  const sequential = await runSqlFileNewTabQueue({
    items,
    continueOnError: false,
    isCancelled: () => false,
    getItemMeta: (item) => item,
    executeItem: async (item, index) => {
      order.push(`begin:${item.fileName}`);
      await Promise.resolve();
      order.push(`end:${item.fileName}`);
      if (index === 1) return { status: "error", tabId: "t2", failureCount: 1, error: "boom" };
      return { status: "done", tabId: `t${index + 1}`, statementCount: 1, successCount: 1 };
    },
  });
  assert.deepEqual(order, ["begin:1.sql", "end:1.sql", "begin:2.sql", "end:2.sql"]);
  assert.equal(sequential.status, "error");
  assert.deepEqual(
    sequential.items.map((entry) => entry.status),
    ["done", "error", "skipped"],
  );

  let cancelled = false;
  const aborted = await runSqlFileNewTabQueue({
    items,
    continueOnError: true,
    isCancelled: () => cancelled,
    getItemMeta: (item) => item,
    executeItem: async (item) => {
      if (item.fileName === "1.sql") {
        cancelled = true;
        return { status: "done", tabId: "t1", statementCount: 1, successCount: 1 };
      }
      return { status: "done", tabId: "unexpected", statementCount: 1, successCount: 1 };
    },
  });
  assert.equal(aborted.status, "cancelled");
  assert.deepEqual(
    aborted.items.map((entry) => entry.status),
    ["cancelled", "cancelled", "cancelled"],
  );
});

test("gates archive files, large batches, remembered overrides, and dangerous SQL", () => {
  assert.equal(isNewTabExecutableSqlFile({ fileName: "report.sql" }), true);
  assert.equal(isNewTabExecutableSqlFile({ fileName: "dump.sql.gz" }), false);
  assert.equal(shouldConfirmLargeNewTabBatch(15), false);
  assert.equal(shouldConfirmLargeNewTabBatch(16), true);
  assert.equal(isDangerousBatchSql("SELECT * FROM orders;", "mysql"), false);
  assert.equal(isDangerousBatchSql("DELETE FROM orders;", "mysql"), true);

  const overrides = deriveInitialPerFileOverrides(["/batch/a.sql", "/batch/b.sql"], { connectionId: "mysql-1", database: "app" }, (path) => (path === "/batch/b.sql" ? { connectionId: "pg-1", database: "analytics" } : undefined));
  assert.deepEqual(overrides, {
    "/batch/b.sql": { connectionId: "pg-1", database: "analytics" },
  });
});
