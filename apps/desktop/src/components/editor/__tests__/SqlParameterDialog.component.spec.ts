// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import { TooltipProvider } from "reka-ui";
import { expect, it, vi } from "vitest";
import { extractSqlParameterDescriptors } from "@/lib/sql/sqlParameters";
import SqlParameterDialog from "../SqlParameterDialog.vue";

const highlight = vi.hoisted(() => vi.fn((sql: string) => sql));
vi.mock("@/composables/useSqlHighlighter", () => ({ useSqlHighlighter: () => ({ highlight }) }));

it.each([1, 1500])("参数预览仅对短SQL高亮，提交保留全文（%i行）", async (count) => {
  const sql = "SELECT @startDate, @endDate\n" + "UNION ALL SELECT 1, 2\n".repeat(count) + "ORDER BY 1";
  const parameters = extractSqlParameterDescriptors(sql, { databaseType: "mysql" });
  const onExecute = vi.fn();
  const app = createApp({ render: () => h(TooltipProvider, {}, { default: () => h(SqlParameterDialog, { open: true, databaseType: "mysql", parameters, sql, onExecute }) }) });
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false }));
  const host = document.createElement("div");
  document.body.append(host);
  highlight.mockClear();
  localStorage.clear();
  try {
    app.mount(host);
    await vi.waitFor(() => expect(document.querySelector("pre")?.textContent).toContain("ORDER BY 1"));
    expect(highlight.mock.calls.length > 0).toBe(count === 1);
    const input = document.querySelector<HTMLInputElement>("input[data-form-type]")!;
    input.value = count === 1 ? "2026" : "<em>2026</em>";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    const expected = sql.replace("@startDate", "'" + input.value + "'").replace("@endDate", "''");
    expect(document.querySelector("pre")?.textContent).toBe(expected);
    document.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(onExecute).toHaveBeenCalledWith(expected);
  } finally {
    app.unmount();
    host.remove();
    localStorage.clear();
  }
});
