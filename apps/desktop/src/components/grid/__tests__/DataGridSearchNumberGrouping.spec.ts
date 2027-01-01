// @vitest-environment happy-dom

import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick } from "vue";
import { afterEach, expect, it } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { clearDataGridSearchStates, createDataGridSearchScopeKey, saveDataGridSearchState } from "@/lib/dataGrid/dataGridSearchStatePersistence";
import { useSettingsStore } from "@/stores/settingsStore";
import type { QueryResult } from "@/types/database";
import DataGrid from "../DataGrid.vue";

afterEach(() => clearDataGridSearchStates());

it.each([
  ["1234", 1],
  ["1,234", 1],
  ["123", 2],
])("finds %s in a column shown with thousands separators (#18171)", async (query, expected) => {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore().updateEditorSettings({ dataGridRenderMode: "canvas", globalNumberGrouping: true });
  const result: QueryResult = { columns: ["id"], column_types: ["INTEGER"], rows: [[1234], [5123], [77]], affected_rows: 0, execution_time_ms: 1 };
  saveDataGridSearchState("grid", { scopeKey: createDataGridSearchScopeKey(result.columns), searchText: query, deferredSearchText: query, overlayVisible: true, currentMatchIndex: 0, searchTarget: "data" });
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(() => h(TooltipProvider, null, () => h(DataGrid, { context: "results", databaseType: "sqlite", result, cacheKey: "grid" })));
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  try {
    await nextTick();
    expect(host.querySelector("[data-grid-search-count]")?.textContent).toBe(`1/${expected}`);
  } finally {
    app.unmount();
    host.remove();
  }
});
