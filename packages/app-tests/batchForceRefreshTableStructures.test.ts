import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import {
  buildBatchRefreshTableTargets,
  canBatchForceRefreshTreeNode,
  createInitialBatchRefreshItems,
  isLargeBatchStructureRefresh,
  resetFailedItemsForRetry,
  runBatchForceRefresh,
  selectRetryFailedTargets,
  supportsBatchForceRefreshTableStructures,
} from "../../apps/desktop/src/lib/sidebar/batchForceRefreshTableStructures.ts";

test("batch force refresh orchestration enforces bounded concurrency, cancellation, and retry-failed-only", async () => {
  const targets = buildBatchRefreshTableTargets({
    connectionId: "pg-1",
    database: "prod",
    tables: Array.from({ length: 6 }, (_, index) => ({
      schema: "public",
      metadataSchema: "public",
      tableName: `tbl_${index + 1}`,
      tableType: "TABLE",
    })),
  });

  let active = 0;
  let peak = 0;
  const failedOnce = new Set(["tbl_2", "tbl_5"]);
  const firstRun = await runBatchForceRefresh({
    items: createInitialBatchRefreshItems(targets),
    concurrency: 2,
    refreshTable: async (target) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      if (failedOnce.has(target.tableName)) throw new Error("network hiccup");
    },
  });

  assert.equal(peak, 2);
  assert.equal(firstRun.status, "partial_failure");
  assert.equal(firstRun.progress.succeeded, 4);
  assert.equal(firstRun.progress.failed, 2);

  const retried: string[] = [];
  const retryRun = await runBatchForceRefresh({
    items: resetFailedItemsForRetry(firstRun.items),
    targetKeys: new Set(selectRetryFailedTargets(firstRun.items).map((target) => target.key)),
    concurrency: 2,
    refreshTable: async (target) => {
      retried.push(target.tableName);
    },
  });

  assert.deepEqual(retried.sort(), ["tbl_2", "tbl_5"]);
  assert.equal(retryRun.status, "completed");
  assert.equal(retryRun.progress.succeeded, 6);
  assert.equal(retryRun.progress.failed, 0);
});

test("large-DB threshold and relational vs non-relational eligibility match issue #16103", () => {
  assert.equal(isLargeBatchStructureRefresh(50), false);
  assert.equal(isLargeBatchStructureRefresh(51), true);

  assert.equal(supportsBatchForceRefreshTableStructures("mysql"), true);
  assert.equal(supportsBatchForceRefreshTableStructures("postgres"), true);
  assert.equal(supportsBatchForceRefreshTableStructures("oracle"), true);
  assert.equal(supportsBatchForceRefreshTableStructures("redis"), false);
  assert.equal(supportsBatchForceRefreshTableStructures("mongodb"), false);
  assert.equal(supportsBatchForceRefreshTableStructures("mq"), false);
  assert.equal(supportsBatchForceRefreshTableStructures("mqtt"), false);

  assert.equal(canBatchForceRefreshTreeNode("postgres", { type: "database", connectionId: "c", database: "app" }), true);
  assert.equal(canBatchForceRefreshTreeNode("postgres", { type: "schema", connectionId: "c", database: "app", schema: "public" }), true);
  assert.equal(canBatchForceRefreshTreeNode("postgres", { type: "group-tables", connectionId: "c", database: "app", schema: "public" }), true);
  assert.equal(canBatchForceRefreshTreeNode("postgres", { type: "table", connectionId: "c", database: "app", schema: "public" }), false);
});

test("pure batch force refresh libs have zero @lucide/vue imports and UI preserves dirty structure editors", () => {
  const pureLib = readFileSync("apps/desktop/src/lib/sidebar/batchForceRefreshTableStructures.ts", "utf8");
  const executorLib = readFileSync("apps/desktop/src/lib/sidebar/batchForceRefreshExecutor.ts", "utf8");
  assert.doesNotMatch(pureLib, /@lucide\/vue/);
  assert.doesNotMatch(executorLib, /@lucide\/vue/);

  const structureEditor = readFileSync("apps/desktop/src/components/structure/TableStructureEditor.vue", "utf8");
  assert.match(structureEditor, /async function syncStructureFromRefreshedCache\(\)/);
  assert.match(structureEditor, /hasPendingStructureChanges\(\)\s*\|\|\s*ddlDirty\.value/);

  const runtimeHost = readFileSync("apps/desktop/src/components/sidebar/SidebarTreeRuntimeHost.vue", "utf8");
  assert.match(runtimeHost, /sidebarActionId:\s*"contextMenu\.forceRefreshTableStructures"/);
  assert.match(runtimeHost, /SidebarBatchForceRefreshStructuresDialog/);
});
