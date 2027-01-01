// @vitest-environment happy-dom
import { createApp, h, nextTick, shallowRef } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import * as renderer from "@/lib/dataGrid/canvasDataGridRenderer";
import { useSettingsStore } from "@/stores/settingsStore";
import type { QueryResult } from "@/types/database";
import DataGrid from "../DataGrid.vue";

it("restores both scroll offsets when a prefix append switches the DOM grid to canvas", async () => {
  vi.spyOn(api, "listPlugins").mockResolvedValue([]);
  // 缩小切换阈值，覆盖真实的滚动容器卸载和挂载，无需在单测中创建几十万行。
  vi.spyOn(renderer, "resolveDataGridRenderMode").mockImplementation((preferred, count) => (count > 50 ? "canvas" : preferred));
  const pinia = createPinia();
  setActivePinia(pinia);
  const settings = useSettingsStore(pinia).editorSettings;
  settings.dataGridRenderMode = "dom";
  const rows = Array.from({ length: 50 }, (_, i) => [i]);
  const result = shallowRef<QueryResult>({ columns: ["id"], rows, affected_rows: 0, execution_time_ms: 1 });
  const app = createApp(() => h(TooltipProvider, null, () => h(DataGrid, { context: "results", result: result.value })));
  const host = document.body.appendChild(document.createElement("div"));
  app.use(pinia).use(i18n).mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.restoreAllMocks();
  });
  await nextTick();
  const initial = host.querySelector<HTMLElement>(".data-grid-scroller")!;
  initial.scrollTop = 707;
  initial.scrollLeft = 84;
  result.value = { ...result.value, rows: [...rows, [50]], appended_from_row_count: 50 };
  await nextTick();
  await nextTick();
  const canvas = host.querySelector<HTMLElement>(".canvas-grid-scroller")!;
  expect(canvas).not.toBe(initial);
  expect(canvas.scrollTop).toBe(707);
  expect(canvas.scrollLeft).toBe(84);
  result.value = { columns: ["other"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 };
  await nextTick();
  await nextTick();
  const replacement = host.querySelector<HTMLElement>(".data-grid-scroller")!;
  expect(replacement.classList.contains("canvas-grid-scroller")).toBe(false);
  expect(replacement.scrollTop).toBe(0);
  expect(replacement.scrollLeft).toBe(0);
  expect(settings.dataGridRenderMode).toBe("dom");
});
