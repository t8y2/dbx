// @vitest-environment happy-dom

import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick } from "vue";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import type { QueryResult } from "@/types/database";
import DataGrid from "../DataGrid.vue";

vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  listPlugins: vi.fn(async () => []),
  buildDataGridColumnValueFilterCondition: vi.fn(async () => "city = 'demo'"),
  buildTableSelectSql: vi.fn(async () => "SELECT * FROM orders"),
}));

it("leaves the header filter draft alone while the IME is consuming Escape or Enter", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  const result: QueryResult = { columns: ["city"], rows: [["east"]], affected_rows: 0, execution_time_ms: 1 };
  const execute = vi.fn(async () => {});
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(() =>
    h(TooltipProvider, null, () =>
      h(DataGrid, {
        context: "table-data",
        databaseType: "postgres",
        connectionId: "demo",
        result,
        tableMeta: { tableName: "orders", primaryKeys: ["city"], columns: [{ name: "city", data_type: "varchar", is_primary_key: true, is_nullable: false, extra: null, column_default: null }] },
        onExecuteSql: execute,
      }),
    ),
  );
  app.use(pinia).use(i18n).mount(host);
  try {
    await nextTick();
    host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t("grid.headerFilterRow")}"]`)!.click();
    await nextTick();
    const input = host.querySelector<HTMLInputElement>("[data-header-filter-row] input")!;
    input.value = "杭州";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    for (const key of ["Escape", "Enter"]) {
      for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
        input.dispatchEvent(new KeyboardEvent("keydown", { key, ...composition, bubbles: true }));
        await nextTick();
        expect(input.value).toBe("杭州");
        expect(input.disabled).toBe(false);
      }
    }
    expect(execute).not.toHaveBeenCalled();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await nextTick();
    expect(input.value).toBe("");
  } finally {
    app.unmount();
    host.remove();
  }
});
