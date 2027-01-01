// @vitest-environment happy-dom
import { createApp, nextTick } from "vue";
import { expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { useSidebarTreeExportRuntime } from "@/composables/useSidebarTreeExportRuntime";

const { startTableExport } = vi.hoisted(() => ({ startTableExport: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/backend/api", () => ({ startTableExport }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
vi.mock("@/composables/useExportTracker", () => ({ useExportTracker: () => ({ addTask: () => ({ exportId: "export" }) }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

it("keeps each Kingbase schema for same-name tables when the export dialog requests qualified INSERTs", async () => {
  const connectionStore = { getConfig: () => ({ db_type: "kingbase" }), connectionIdentifierQuote: () => '"', ensureConnected: vi.fn() };
  const settingsStore = { editorSettings: { generateSqlIncludeDatabaseName: false, dataGridExtractorOptions: { sql: { primaryKeyMode: "include" } } } };
  const selectedTables = () => ["Audit", "Archive"].map((schema) => ({ id: schema, connectionId: "c", database: "db", label: "users", schema }));
  let runtime: ReturnType<typeof useSidebarTreeExportRuntime>;
  const app = createApp({
    setup() {
      runtime = useSidebarTreeExportRuntime({ selectedTables, connectionStore: connectionStore as never, settingsStore: settingsStore as never });
      return () => null;
    },
  });
  app.use(i18n);
  app.mount(document.createElement("div"));
  try {
    const pending = runtime!.exportData("sql");
    await nextTick();
    const checkbox = document.querySelector<HTMLInputElement>("[data-sql-include-schema]")!;
    expect(checkbox.checked).toBe(false);
    checkbox.click();
    await nextTick();
    document.querySelector<HTMLButtonElement>("[data-sql-insert-mode-confirm]")!.click();
    await pending;
    expect(startTableExport.mock.calls.map(([request]) => [request.schema, request.tableName, request.omitDatabaseQualifier])).toEqual([
      ["Audit", "users", false],
      ["Archive", "users", false],
    ]);
    expect(settingsStore.editorSettings.generateSqlIncludeDatabaseName).toBe(false);
  } finally {
    app.unmount();
  }
});
