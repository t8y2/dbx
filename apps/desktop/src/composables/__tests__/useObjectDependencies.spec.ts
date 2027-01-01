// @vitest-environment happy-dom
import { createApp, h, ref } from "vue";
import { expect, it, vi } from "vitest";
import { useObjectDependencies } from "../useObjectDependencies";
import { objectDependencyTarget } from "@/lib/database/objectDependencyDetails";

const executeQuery = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backend/api", () => ({ executeQuery, cancelQuery: vi.fn() }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ ensureConnected: vi.fn() }) }));

it("distinguishes a SQL Server permission error from an empty dependency list and retries on the same object", async () => {
  const target = ref(objectDependencyTarget({ connectionId: "c", database: "shop", schema: "reports", name: "orders", objectType: "VIEW" }, "sqlserver"));
  executeQuery.mockResolvedValueOnce({ execution_error: true, error: "permission denied on sys.sql_expression_dependencies", rows: [] });
  let state!: ReturnType<typeof useObjectDependencies>;
  const app = createApp({
    setup() {
      state = useObjectDependencies(target, ref(true));
      return () => h("div");
    },
  });
  app.mount(document.createElement("div"));
  try {
    await vi.waitFor(() => expect(state.error.value).toContain("permission denied"));
    expect(state.loaded.value).toBe(false);
    expect(executeQuery.mock.calls[0].slice(0, 4)).toEqual(["c", "shop", expect.stringContaining("sys.sql_expression_dependencies"), "reports"]);
    executeQuery.mockResolvedValueOnce({ columns: ["DIRECTION", "OBJECT_OWNER", "OBJECT_NAME", "OBJECT_TYPE", "REFERENCED_OWNER", "REFERENCED_NAME", "REFERENCED_TYPE", "DEPENDENCY_TYPE", "REFERENCED_LINK_NAME"], rows: [] });
    await state.refresh();
    expect(state.loaded.value).toBe(true);
    expect(state.error.value).toBe("");
    expect(state.rows.value).toEqual([]);
    expect(executeQuery.mock.calls[1].slice(0, 4)).toEqual(executeQuery.mock.calls[0].slice(0, 4));
  } finally {
    app.unmount();
  }
});
