// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ConnectionConfig, TreeNode } from "@/types/database";
import type { BatchStructureRefreshTableTarget, OpenTableViewDescriptor, OpenTableViewSyncSummary } from "@/lib/sidebar/batchForceRefreshTableStructures";

const mocks = vi.hoisted(() => ({
  discoverBatchRefreshTables: vi.fn<(...args: unknown[]) => Promise<BatchStructureRefreshTableTarget[]>>(),
  forceRefreshSingleTableStructure: vi.fn<(...args: unknown[]) => Promise<void>>(),
  ensureConnected: vi.fn(),
  invalidateCompletionTableCache: vi.fn(),
  invalidateCompletionCache: vi.fn(),
  refreshTableColumnsTree: vi.fn(),
  findMatchingOpenTableViews: vi.fn<(...args: unknown[]) => OpenTableViewDescriptor[]>(),
  syncRefreshedTableViews: vi.fn<(...args: unknown[]) => Promise<OpenTableViewSyncSummary>>(),
  connection: {
    id: "pg-1",
    name: "Production PG",
    db_type: "postgres",
    host: "localhost",
    port: 5432,
    username: "postgres",
    password: "",
    database: "app",
  } as ConnectionConfig,
}));

vi.mock("@/lib/sidebar/batchForceRefreshExecutor", () => ({
  discoverBatchRefreshTables: mocks.discoverBatchRefreshTables,
  forceRefreshSingleTableStructure: mocks.forceRefreshSingleTableStructure,
}));

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    getConfig: (id: string) => (id === mocks.connection.id ? mocks.connection : undefined),
    ensureConnected: mocks.ensureConnected,
    invalidateCompletionTableCache: mocks.invalidateCompletionTableCache,
    invalidateCompletionCache: mocks.invalidateCompletionCache,
    refreshTableColumnsTree: mocks.refreshTableColumnsTree,
  }),
}));

vi.mock("@/stores/queryStore", () => ({
  useQueryStore: () => ({
    findMatchingOpenTableViews: mocks.findMatchingOpenTableViews,
    syncRefreshedTableViews: mocks.syncRefreshedTableViews,
  }),
}));

import SidebarBatchForceRefreshStructuresDialog from "../SidebarBatchForceRefreshStructuresDialog.vue";

function makeTargets(count: number): BatchStructureRefreshTableTarget[] {
  return Array.from({ length: count }, (_, idx) => ({
    key: `\u0000public\u0000table_${idx + 1}`,
    connectionId: "pg-1",
    database: "app",
    schema: "public",
    metadataSchema: "public",
    tableName: `table_${idx + 1}`,
    displayName: `table_${idx + 1}`,
  }));
}

const schemaNode: TreeNode = {
  id: "pg-1:app:public",
  type: "schema",
  label: "public",
  connectionId: "pg-1",
  database: "app",
  schema: "public",
};

const cleanupFns: Array<() => void> = [];

function mountDialog(node: TreeNode = schemaNode, onClose = vi.fn()) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp(defineComponent({ setup: () => () => h(SidebarBatchForceRefreshStructuresDialog, { node, onClose }) }));
  app.use(i18n);
  app.mount(host);
  cleanupFns.push(() => {
    app.unmount();
    host.remove();
  });
  return { onClose };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.ensureConnected.mockResolvedValue(undefined);
  mocks.refreshTableColumnsTree.mockResolvedValue(undefined);
  mocks.findMatchingOpenTableViews.mockReturnValue([]);
  mocks.syncRefreshedTableViews.mockResolvedValue({
    syncedStructureCount: 0,
    syncedDdlCount: 0,
    skippedDirtyTabs: [],
    failedCount: 0,
  });
});

afterEach(() => {
  while (cleanupFns.length) cleanupFns.pop()!();
  document.body.innerHTML = "";
});

describe("SidebarBatchForceRefreshStructuresDialog", () => {
  it("shows large-DB confirmation warning above threshold along with dirty open-view protection hint", async () => {
    mocks.discoverBatchRefreshTables.mockResolvedValue(makeTargets(55));
    mocks.findMatchingOpenTableViews.mockReturnValue([
      { tabId: "t1", title: "Structure: table_1", kind: "structure", tableName: "table_1", dirty: false },
      { tabId: "t2", title: "Structure: table_2", kind: "structure", tableName: "table_2", dirty: true },
    ]);

    mountDialog();

    await vi.waitFor(() => {
      expect(document.body.querySelector("[data-testid='batch-refresh-large-warning']")).not.toBeNull();
    });
    expect(document.body.querySelector("[data-testid='batch-refresh-dirty-preview']")).not.toBeNull();
    expect(document.body.querySelector("[data-testid='batch-refresh-start-btn']")?.textContent).toContain("55");
  });

  it("handles partial failure, reports skipped dirty tabs, and retries ONLY failed tables", async () => {
    mocks.discoverBatchRefreshTables.mockResolvedValue(makeTargets(3));
    const failOnce = new Set(["table_2"]);
    const calledTables: string[] = [];

    mocks.forceRefreshSingleTableStructure.mockImplementation(async (options: unknown) => {
      const target = (options as { target: BatchStructureRefreshTableTarget }).target;
      calledTables.push(target.tableName);
      if (failOnce.has(target.tableName)) {
        failOnce.delete(target.tableName);
        throw new Error("permission denied for table_2");
      }
    });

    mocks.syncRefreshedTableViews
      .mockResolvedValueOnce({
        syncedStructureCount: 1,
        syncedDdlCount: 1,
        skippedDirtyTabs: [{ tabId: "dirty-1", title: "Structure: table_3", tableName: "table_3" }],
        failedCount: 0,
      })
      .mockResolvedValueOnce({
        syncedStructureCount: 1,
        syncedDdlCount: 0,
        skippedDirtyTabs: [],
        failedCount: 0,
      });

    mountDialog();

    await vi.waitFor(() => expect(document.body.querySelector("[data-testid='batch-refresh-start-btn']")).not.toBeNull());
    (document.body.querySelector("[data-testid='batch-refresh-start-btn']") as HTMLButtonElement).click();

    await vi.waitFor(() => expect(document.body.querySelector("[data-testid='batch-refresh-retry-failed-btn']")).not.toBeNull());
    expect(calledTables.sort()).toEqual(["table_1", "table_2", "table_3"]);
    expect(document.body.querySelector("[data-testid='batch-refresh-skipped-dirty-views']")?.textContent).toContain("table_3");
    expect(document.body.querySelector("[data-testid='batch-refresh-synced-views']")).not.toBeNull();

    // Filter to failed only
    (document.body.querySelector("[data-testid='batch-refresh-filter-failed']") as HTMLButtonElement).click();
    await nextTick();
    const failedRows = document.body.querySelectorAll("[data-testid='batch-refresh-table-list'] li");
    expect(failedRows).toHaveLength(1);
    expect(failedRows[0]?.textContent).toContain("table_2");
    expect(failedRows[0]?.textContent).toContain("permission denied for table_2");

    // Click Retry Failed Tables — must call ONLY table_2!
    calledTables.length = 0;
    (document.body.querySelector("[data-testid='batch-refresh-retry-failed-btn']") as HTMLButtonElement).click();

    await vi.waitFor(() => expect(document.body.querySelector("[data-testid='batch-refresh-retry-failed-btn']")).toBeNull());
    expect(calledTables).toEqual(["table_2"]);
    expect(document.body.querySelector("[data-testid='batch-refresh-outcome-banner']")).not.toBeNull();
  });

  it("renders empty state when scope has zero tables", async () => {
    mocks.discoverBatchRefreshTables.mockResolvedValue([]);
    mountDialog();

    await vi.waitFor(() => expect(document.body.querySelector("[data-testid='batch-refresh-start-btn']")).toBeNull());
    await vi.waitFor(() => expect(document.body.textContent).toContain(i18n.global.t("batchStructureRefresh.emptyTitle")));
  });
});
