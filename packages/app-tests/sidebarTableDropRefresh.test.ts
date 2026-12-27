import assert from "node:assert/strict";
import { shallowRef } from "vue";
import { test, vi } from "vitest";
import type { TreeNode } from "../../apps/desktop/src/types/database.ts";

const toasts: Array<{ message: string; options?: unknown }> = [];

vi.mock("vue-i18n", async () => {
  const actual = await vi.importActual<typeof import("vue-i18n")>("vue-i18n");
  return {
    ...actual,
    useI18n: () => ({ t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key) }),
  };
});

vi.mock("@/composables/useToast", () => ({
  useToast: () => ({
    toast: (message: string, options?: unknown) => {
      toasts.push({ message, options });
    },
  }),
}));

function tableNode(): TreeNode {
  return {
    id: "c1:db:public:users",
    label: "users",
    type: "table",
    connectionId: "c1",
    database: "db",
    schema: "public",
    tableName: "users",
  } as TreeNode;
}

async function createRuntime(options: { refresh: () => Promise<void> }) {
  const { useSidebarTableMutationRuntime } = await import("../../apps/desktop/src/composables/useSidebarTableMutationRuntime.ts");
  const { sidebarDangerTarget, dropTablePreviewSql } = await import("../../apps/desktop/src/components/sidebar/sidebarTreeDialogState.ts");
  const node = tableNode();
  sidebarDangerTarget.value = node;
  dropTablePreviewSql.value = 'DROP TABLE "public"."users"';
  const calls: string[] = [];
  const connectionStore = {
    ensureConnected: vi.fn(async () => {
      calls.push("connect");
    }),
    getConfig: vi.fn(() => ({ db_type: "postgres", name: "conn" })),
    removeTreeNode: vi.fn((id: string) => {
      calls.push(`remove:${id}`);
    }),
    refreshObjectListTreeNode: vi.fn(async (connectionId: string, database: string, schema?: string) => {
      calls.push(`refresh:${connectionId}:${database}:${schema}`);
      await options.refresh();
    }),
  };
  const runtime = useSidebarTableMutationRuntime({
    activeNode: shallowRef(node),
    releaseActiveNodeReference: vi.fn(),
    connectionStore: connectionStore as any,
    currentDatabaseType: () => "postgres",
    databaseTypeForNode: () => "postgres",
    executeWithProductionGuard: vi.fn(async () => ({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 0 })),
    closeDroppedTableObjectTabsForNode: vi.fn(),
    refreshMutatedTableDataTabsForNode: vi.fn(async () => {}),
  });
  return { runtime, node, calls, connectionStore, sidebarDangerTarget, dropTablePreviewSql };
}

test("dropping a table removes its row and refreshes the sidebar object list", async () => {
  toasts.length = 0;
  const { runtime, node, calls, sidebarDangerTarget, dropTablePreviewSql } = await createRuntime({ refresh: async () => {} });

  await runtime.confirmDropTable();

  assert.deepEqual(calls, ["connect", `remove:${node.id}`, "refresh:c1:db:public"]);
  assert.ok(toasts.some((entry) => entry.message.startsWith("contextMenu.dropTableSuccess")));
  sidebarDangerTarget.value = null;
  dropTablePreviewSql.value = "";
});

test("a sidebar refresh failure after dropping a table keeps the row removed and reports it", async () => {
  toasts.length = 0;
  const { runtime, node, calls, sidebarDangerTarget, dropTablePreviewSql } = await createRuntime({
    refresh: async () => {
      throw new Error("metadata unavailable");
    },
  });

  await runtime.confirmDropTable();

  assert.deepEqual(calls, ["connect", `remove:${node.id}`, "refresh:c1:db:public"]);
  const refreshWarning = toasts.find((entry) => entry.message.startsWith("contextMenu.objectDropRefreshFailed"));
  assert.ok(refreshWarning, "refresh failure must surface the persistent warning");
  assert.match(refreshWarning.message, /metadata unavailable/);
  assert.deepEqual(refreshWarning.options, { persistent: true });
  sidebarDangerTarget.value = null;
  dropTablePreviewSql.value = "";
});
