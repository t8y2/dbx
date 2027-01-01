import { createPinia, setActivePinia } from "pinia";
import { effectScope } from "vue";
import { expect, it, vi } from "vitest";
import { useQuickOpen } from "@/composables/useQuickOpen";
import { arrangeSqlServerServerObjects } from "@/lib/database/sqlServerServerObjects";
import { useConnectionStore } from "@/stores/connectionStore";
import type { TreeNode } from "@/types/database";

vi.mock("vue-i18n", async (load) => ({ ...(await load<typeof import("vue-i18n")>()), useI18n: () => ({ t: (key: string) => key }) }));

function quickOpenLabels(grouped: boolean): string[] {
  setActivePinia(createPinia());
  const store = useConnectionStore();
  store.addEphemeralConnection({ id: "c", name: "SQL", db_type: "sqlserver", host: "localhost", port: 1433, username: "", password: "" });
  const table: TreeNode = { id: "t", label: "remote_orders", type: "table", connectionId: "c", database: "master", schema: "dbo", tableName: "remote_orders" };
  const root: TreeNode = { id: "c:__linked_servers", label: "tree.linkedServers", type: "linked-server-root", connectionId: "c", database: "master", children: [table] };
  store.treeNodes.push({ id: "c", label: "SQL", type: "connection", connectionId: "c", children: arrangeSqlServerServerObjects(root, grouped ? { linked_servers: true, server_triggers: true } : undefined) });
  const scope = effectScope();
  try {
    return scope.run(() => {
      const quickOpen = useQuickOpen();
      quickOpen.searchQuery.value = "remote";
      return quickOpen.matchingItems.value.map((item) => item.label);
    })!;
  } finally {
    scope.stop();
  }
}

it("finds the same linked-server objects through the server objects folder", () => {
  expect(quickOpenLabels(true)).toEqual(quickOpenLabels(false));
  expect(quickOpenLabels(true)).toContain("remote_orders");
});
