// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createApp, h } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import MultiSourceMergeView from "../MultiSourceMergeView.vue";

const { exportQueryResultXlsx } = vi.hoisted(() => ({ exportQueryResultXlsx: vi.fn() }));

vi.mock("@/lib/backend/api", () => ({ exportQueryResultXlsx }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

// The suite runs in Asia/Shanghai, where this instant is already 02:47 on the next day.
beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-27T18:47:09Z") }));
afterEach(() => {
  vi.useRealTimers();
  exportQueryResultXlsx.mockReset();
});

it.each([
  [en.multiDbExecute.exportCurrentPage, "dbx-merged-result_page_2026-12-28-02-47-09.xlsx"],
  [en.multiDbExecute.exportAllRows, "dbx-merged-result_all_2026-12-28-02-47-09.xlsx"],
])("names the workbook in local time for %s", async (label, fileName) => {
  const root = document.createElement("div");
  const items = [{ key: "a", label: "A", result: { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 } }];
  const app = createApp({ render: () => h(MultiSourceMergeView, { items }) });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(root);
  onTestFinished(() => app.unmount());

  const button = Array.from(root.querySelectorAll("button")).find((el) => el.textContent?.trim() === label);
  expect(button).toBeTruthy();
  button!.click();
  await vi.waitFor(() => expect(exportQueryResultXlsx).toHaveBeenCalled());
  expect(exportQueryResultXlsx.mock.calls[0]![0]).toBe(fileName);
});
