import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "vitest";

const runtimeHost = readFileSync("apps/desktop/src/components/sidebar/SidebarTreeRuntimeHost.vue", "utf8");
const connectionMutationRuntime = readFileSync("apps/desktop/src/composables/useSidebarConnectionMutationRuntime.ts", "utf8");
const databaseSpecificMutationRuntime = readFileSync("apps/desktop/src/composables/useSidebarDatabaseSpecificMutationRuntime.ts", "utf8");
const tableMutationRuntime = readFileSync("apps/desktop/src/composables/useSidebarTableMutationRuntime.ts", "utf8");
const localeSources = Object.fromEntries(["az", "en", "es", "fr", "id", "it", "ja", "ko", "pt-BR", "ru", "tr", "zh-CN", "zh-TW"].map((locale) => [locale, readFileSync(`apps/desktop/src/i18n/locales/${locale}.ts`, "utf8")]));

function functionBody(name: string): string {
  const source = [runtimeHost, connectionMutationRuntime, databaseSpecificMutationRuntime, tableMutationRuntime].find((candidate) => candidate.includes(`function ${name}(`));
  assert.ok(source, name);
  const signatureIndex = Math.max(source.indexOf(`async function ${name}(`), source.indexOf(`function ${name}(`));
  assert.notEqual(signatureIndex, -1, name);
  const bodyStart = source.indexOf("{", signatureIndex);
  let depth = 0;
  for (let index = bodyStart; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}" && --depth === 0) return source.slice(bodyStart + 1, index);
  }
  throw new Error(`Could not parse ${name}`);
}

test("mutation families retain accepted targets, failures, and refresh work", () => {
  const rename = functionBody("confirmRenameObject");
  assert.match(rename, /sidebarFormTarget\.value \?\? activeNode\.value/);
  assert.match(rename, /try \{/);
  assert.match(rename, /catch \(e: any\)/);

  for (const name of ["confirmEmptyTable", "confirmTruncateTable"]) {
    const body = functionBody(name);
    assert.match(body, /sidebarDangerTarget\.value \?\? activeNode\.value/);
    assert.match(body, /refreshMutatedTableDataTabsForNode\(node,\s*\{\s*skipPendingChanges:\s*true\s*\}\)/);
    // Failure reporting (including the tableOperationFailed toast) lives in
    // the shared runDangerOperation helper, not inlined in each confirm*
    // function.
    assert.match(body, /runDangerOperation\(/);
  }

  const runDangerOperation = functionBody("runDangerOperation");
  assert.match(runDangerOperation, /toastDangerOperationError\(/);

  for (const name of ["confirmCreateNacosNamespace", "confirmEditNacosNamespace", "confirmDropDatabase"]) {
    const body = functionBody(name);
    assert.match(body, /try \{/);
    assert.match(body, /catch \([A-Za-z]+: any\)/);
    assert.match(body, /finally \{/);
    assert.match(body, /Loading\.value = false/);
  }

  // Mongo collection mutations share a production-gated shell for failures / loading.
  const dropMongoCollection = functionBody("confirmDropMongoCollection");
  assert.match(dropMongoCollection, /runMongoSidebarMutation/);
  assert.match(dropMongoCollection, /onError:\s*toastMutationError/);
  assert.match(dropMongoCollection, /api\.mongoDropCollection/);

  const redis = functionBody("confirmFlushRedisDb");
  assert.match(redis, /updateRedisDbKeyStats/);
  assert.match(redis, /dbx-redis-db-flushed/);

  const cancel = functionBody("cancelConnectionAttempt");
  assert.match(cancel, /cancelConnecting/);
  assert.match(cancel, /connectCancelled/);
});

test("menu and dialog mutations resolve immutable accepted targets", () => {
  assert.match(runtimeHost, /createSidebarMenuContext\(node, connectionStore\.selectedTreeNodeIds/);
  assert.match(runtimeHost, /bindMenuTarget\(rawItems, menuContext\.target, menuContext\.selectedNodeIds\)/);
  assert.match(runtimeHost, /activateActionTarget\(target\)/);
  assert.match(runtimeHost, /findSidebarActionTarget\(connectionStore\.treeNodes, target\) \?\? target/);
  assert.match(runtimeHost, /routedRequest\.confirm = async \(\) => \{[\s\S]*?activateActionTarget\(target\)/);
  assert.match(runtimeHost, /createRoutedSidebarDialogController\(controller, \{[\s\S]*?wrapAction: \(action\) => \{[\s\S]*?activateActionTarget\(target\)/);
});

test("object drops distinguish completed deletes from sidebar refresh failures", () => {
  const dropObject = functionBody("confirmDropObject");
  assert.match(dropObject, /removePinnedTreeNodes\(\[node\]\)[\s\S]*?try \{[\s\S]*?await refreshTableList\(node\)[\s\S]*?catch \(error: any\) \{[\s\S]*?removeTreeNode\(node\.id\)[\s\S]*?objectDropRefreshFailed[\s\S]*?releaseActiveNodeReference\(\[node\.id\]\)/);

  const batchDrop = functionBody("confirmBatchDrop");
  const refreshBranch = batchDrop.slice(batchDrop.indexOf("const refreshScopes = new Map"));
  const removeIndex = refreshBranch.indexOf("connectionStore.removeTreeNode(target.id)");
  const successIndex = refreshBranch.indexOf('toast(t("contextMenu.batchDropSuccess"');
  const closeIndex = refreshBranch.indexOf("showBatchDropConfirm.value = false", successIndex);
  const refreshIndex = refreshBranch.indexOf("Promise.allSettled");
  const warningIndex = refreshBranch.indexOf('toast(t("contextMenu.objectDropRefreshFailed"', refreshIndex);

  assert.ok(removeIndex >= 0 && successIndex > removeIndex, "successful deletes must be reflected before the success toast");
  assert.ok(closeIndex > successIndex && refreshIndex > closeIndex, "the completed delete UI must close before metadata refreshes settle");
  assert.ok(warningIndex > refreshIndex, "refresh failures must be reported separately after deletion succeeds");
  assert.doesNotMatch(refreshBranch, /for \(const target of refreshScopes\.values\(\)\) \{\s*await refreshTableList/);
});

test("table-child object drops refresh the sidebar object list after removal", () => {
  const dropChild = functionBody("confirmDropTableChildObject");
  assert.match(dropChild, /removeTreeNode\(node\.id\)[\s\S]*?try \{[\s\S]*?await refreshTableList\(node\)[\s\S]*?catch \(error: any\) \{[\s\S]*?objectDropRefreshFailed[\s\S]*?releaseActiveNodeReference\(\[node\.id\]\)/);
});

test("all locales define the object drop refresh warning with its message placeholder", () => {
  for (const [locale, source] of Object.entries(localeSources)) {
    const keys = source.match(/\bobjectDropRefreshFailed\s*:/g) ?? [];
    assert.equal(keys.length, 1, `${locale} must define objectDropRefreshFailed exactly once`);
    assert.match(source, /objectDropRefreshFailed\s*:\s*["'][^\n]*\{message\}/, `${locale} must preserve the message placeholder`);
  }
});

test("object rename dialog prefills the current object name instead of a stale draft (#14158)", () => {
  const open = functionBody("openRenameObjectDialog");
  // The preview watcher updates currentSidebarViewRenameTargetKey on every selection change, so it
  // cannot tell whether the dialog was last opened for this object.
  assert.doesNotMatch(open, /currentSidebarViewRenameTargetKey/);
  assert.match(open, /if \(targetKey !== renameObjectDialogTargetKey\) renameObjectName\.value = node\.objectName \|\| node\.label;/);
  assert.match(open, /renameObjectDialogTargetKey = targetKey;/);
  assert.match(functionBody("openRenameDatabaseDialog"), /renameObjectDialogTargetKey = "";/);
});

test("database rename uses a maintenance connection and mutates state only after guarded script execution", () => {
  const rename = functionBody("confirmRenameObject");
  assert.ok(rename.includes("databaseRenameMaintenanceDatabase(connectionStore.getConfig(node.connectionId)?.database, node.label)"));
  assert.ok(rename.includes("api.executeQuery(node.connectionId, maintenanceDatabase, preflightSql)"));
  assert.ok(rename.includes("database: maintenanceDatabase"));
  assert.ok(rename.includes("executeAsScript: true"));
  assert.ok(rename.includes("beforeExecute: () => connectionStore.closeDatabaseConnection(node.connectionId!, node.label)"));
  assert.ok(rename.includes("if (executed === undefined) return"));

  const executionIndex = rename.indexOf("const executed = await executeTreeNodeSqlWithProductionGuard");
  const cancellationIndex = rename.indexOf("if (executed === undefined) return");
  const mutationIndex = rename.indexOf("renameApplied = true");
  assert.ok(executionIndex >= 0 && cancellationIndex > executionIndex && mutationIndex > cancellationIndex);

  assert.ok(runtimeHost.includes("beforeExecute?: () => Promise<void>"));
  const guardedExecuteIndex = runtimeHost.indexOf("execute: async () => {");
  const beforeExecuteIndex = runtimeHost.indexOf("await options.beforeExecute?.()", guardedExecuteIndex);
  const markDispatchedIndex = runtimeHost.indexOf("options.markDispatched?.()", guardedExecuteIndex);
  assert.ok(guardedExecuteIndex >= 0 && beforeExecuteIndex > guardedExecuteIndex && markDispatchedIndex > beforeExecuteIndex);
});
