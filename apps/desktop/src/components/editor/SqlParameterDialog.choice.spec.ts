// @vitest-environment happy-dom
import { createApp, h } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { loadSqlParameterHistory } from "@/lib/sql/sqlParameterHistory";
import { extractSqlParameterDescriptors } from "@/lib/sql/sqlParameters";
import SqlParameterDialog from "./SqlParameterDialog.vue";

vi.mock("@/lib/sql/sqlParameterHistory", () => ({ loadSqlParameterHistory: vi.fn(), rememberSqlParameterValues: vi.fn() }));
vi.mock("@/composables/useSqlHighlighter", () => ({ useSqlHighlighter: () => ({ highlight: (text: string) => text }) }));

it.each(["string", "number", "boolean", "raw", "null"] as const)("uses the same MyBatis comparison for preview and submission with %s", async (kind) => {
  const sql = `<select>SELECT id FROM t <where><choose><when test='state == "1"'>x = 1</when><otherwise>x = 2</otherwise></choose></where></select>`;
  vi.mocked(loadSqlParameterHistory).mockReturnValue([{ kind, value: kind === "boolean" ? "true" : "1" }]);
  const execute = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(SqlParameterDialog, { open: true, sql, parameters: extractSqlParameterDescriptors(sql), databaseType: "mysql", onExecute: execute }));
  onTestFinished(() => {
    app.unmount();
    host.remove();
  });
  app.use(i18n).mount(host);
  const form = await vi.waitFor(() => {
    const dialog = document.querySelector<HTMLFormElement>('[role="dialog"] form');
    expect(dialog).not.toBeNull();
    return dialog!;
  });
  const submit = () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  if (kind === "string" || kind === "null") {
    const expected = "SELECT id FROM t WHERE x = " + (kind === "string" ? 1 : 2);
    expect(form.querySelector("pre")?.textContent).toBe(expected);
    submit();
    expect(execute).toHaveBeenCalledExactlyOnceWith(expected);
  } else {
    expect(form.querySelector("pre")).toBeNull();
    expect(form.querySelector('[role="alert"]')?.textContent).toBe(i18n.global.t("sqlParameters.unsupportedMyBatisChoice"));
    expect(form.querySelector<HTMLButtonElement>('[type="submit"]')!.disabled).toBe(true);
    form.querySelector<HTMLButtonElement>('[data-testid="sql-parameters-ignore"]')!.click();
    submit();
    expect(execute).not.toHaveBeenCalled();
  }
});
