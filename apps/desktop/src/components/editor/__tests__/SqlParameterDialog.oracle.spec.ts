// @vitest-environment happy-dom
import { createApp, h, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, expect, it, vi } from "vitest";
import en from "@/i18n/locales/en";
import { extractSqlParameterDescriptors } from "@/lib/sql/sqlParameters";
import { rememberSqlParameterValue } from "@/lib/sql/sqlParameterHistory";
import SqlParameterDialog from "../SqlParameterDialog.vue";

const settings = vi.hoisted(() => ({ oracleParameterRules: [{ name: "Year", template: "TO_DATE({value}, 'YYYY')" }] }));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: settings }) }));
vi.mock("@/composables/useSqlHighlighter", () => ({ useSqlHighlighter: () => ({ highlight: (sql: string) => sql }) }));

let app: App | undefined;
afterEach(() => {
  app?.unmount();
  localStorage.clear();
});

async function show(databaseType: "mysql" | "oracle" | "opengauss" | "gaussdb", compatibilityMode?: string) {
  const sql = "SELECT :year";
  const parameters = extractSqlParameterDescriptors(sql, { databaseType });
  app = createApp({ render: () => h(SqlParameterDialog, { sql, parameters, databaseType, compatibilityMode, open: true }) });
  app.use(createI18n({ locale: "en", legacy: false, messages: { en } })).mount(document.createElement("div"));
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"] form input')).toBeTruthy());
  return document.querySelector<HTMLInputElement>('[role="dialog"] form input')!;
}

it("preserves numeric history matching outside Oracle", async () => {
  rememberSqlParameterValue("year", { kind: "number", value: "7" });
  rememberSqlParameterValue("year", { kind: "string", value: "abc" });
  const input = await show("mysql");
  input.value = "7";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(document.querySelector("pre")?.textContent).toBe("SELECT 7"));
});

it.each(["opengauss", "gaussdb"] as const)("keeps the captured Oracle compatibility mode in the %s preview", async (databaseType) => {
  rememberSqlParameterValue("year", { kind: "date", value: "2025-03-01" });
  await show(databaseType, "A");
  await vi.waitFor(() => expect(document.querySelector("pre")?.textContent).toBe("SELECT DATE '2025-03-01'"));
});

it("keeps the chosen Oracle rule when history and settings change during review", async () => {
  rememberSqlParameterValue("year", { kind: "number", value: "2024" });
  rememberSqlParameterValue("year", { kind: "oracle:Year", value: "2025" });
  const input = await show("oracle");
  settings.oracleParameterRules = [];
  input.value = "2024";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(document.querySelector("pre")?.textContent).toBe("SELECT TO_DATE('2024', 'YYYY')"));
});
