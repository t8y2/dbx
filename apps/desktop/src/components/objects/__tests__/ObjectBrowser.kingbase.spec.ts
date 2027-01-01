// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, nextTick } from "vue";
import { expect, it, vi } from "vitest";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import type { ObjectBrowserRow } from "@/lib/table/objectBrowserRows";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import ObjectBrowser from "../ObjectBrowser.vue";

it.each([
  { saved: false, includeSchema: true },
  { saved: true, includeSchema: false },
])("applies includeSchema=$includeSchema only to the current Kingbase object export", async ({ saved, includeSchema }) => {
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "kb", db_type: "kingbase", name: "Kingbase", host: "localhost", port: 54321, username: "user", password: "" }];
  const settings = useSettingsStore(pinia).editorSettings;
  settings.generateSqlIncludeDatabaseName = saved;
  vi.spyOn(api, "listSchemas").mockResolvedValue(["Audit", "Archive"]);
  vi.spyOn(api, "listObjects").mockResolvedValue([]);
  const start = vi.spyOn(api, "startTableExport").mockImplementation(async ({ exportId, tableName }) => ({ exportId, tableName, rowsExported: 1, totalRows: 1, status: "Done" }));
  const app = createApp(ObjectBrowser, { connection: store.connections[0], database: "db", schema: "Archive" }).use(pinia).use(i18n);
  try {
    const browser = app.mount(document.createElement("div"));
    const { setupState } = browser.$ as unknown as { setupState: { exportData: (row: ObjectBrowserRow, format: "sql") => Promise<void> } };
    const pending = setupState.exportData({ id: "users", name: "users", displayName: "users", type: "TABLE", schema: "Audit" }, "sql");
    await nextTick();
    const checkbox = document.querySelector<HTMLInputElement>("[data-sql-include-schema]")!;
    expect(checkbox.closest("label")?.textContent).toContain("Audit");
    expect(checkbox.checked).toBe(saved);
    checkbox.click();
    await nextTick();
    expect(checkbox.checked).toBe(includeSchema);
    document.querySelector<HTMLButtonElement>("[data-sql-insert-mode-confirm]")!.click();
    await pending;
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0][0]).toMatchObject({ format: "sql", schema: "Audit", tableName: "users", omitDatabaseQualifier: !includeSchema });
    expect(settings.generateSqlIncludeDatabaseName).toBe(saved);
  } finally {
    app.unmount();
    vi.restoreAllMocks();
  }
});
