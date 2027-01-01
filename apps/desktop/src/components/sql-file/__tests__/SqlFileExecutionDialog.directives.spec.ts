// @vitest-environment happy-dom
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import SqlFileExecutionDialog from "../SqlFileExecutionDialog.vue";

vi.mock("@/composables/useSqlHighlighter", () => ({ useSqlHighlighter: () => ({ highlight: () => "" }) }));
vi.mock("@/composables/useDatabaseOptions", async (load) => ({ ...(await load<typeof import("@/composables/useDatabaseOptions")>()), fetchSqlFileTargetOptions: async () => ["app"] }));

it.each([
  ["-- @dbx connection=other\nUPDATE invoices SET paid=1;", true],
  ["SELECT 1;\n-- @dbx connection=", true],
  ["SELECT '-- @dbx connection=other';", false],
] as const)("blocks real and malformed directives in file previews before single-connection execution: %s", async (preview, blocked) => {
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "c", db_type: "mysql", name: "Current", database: "app", host: "localhost", port: 3306, username: "user", password: "" }];
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  const app = createApp(SqlFileExecutionDialog, {
    open: true,
    prefillConnectionId: "c",
    prefillDatabase: "app",
    prefillPreview: { filePath: "script.sql", fileName: "script.sql", sizeBytes: 50000, preview, canExecuteWithoutSelectedDatabase: false },
  });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false, messages: { en: {} } }));
  app.mount(document.createElement("div"));
  onTestFinished(() => {
    app.unmount();
    vi.restoreAllMocks();
  });
  await vi.waitFor(() => {
    const execute = Array.from(document.querySelectorAll("button")).find((el) => el.textContent?.trim() === "sqlFile.execute");
    expect(execute?.disabled).toBe(blocked);
    expect(document.body.textContent?.includes("multiDbExecute.scriptRequired")).toBe(blocked);
  });
});
