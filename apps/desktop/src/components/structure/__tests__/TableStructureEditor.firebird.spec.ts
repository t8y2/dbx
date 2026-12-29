// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createPinia } from "pinia";
import { expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import * as api from "@/lib/backend/api";
import { createColumnDrafts } from "@/lib/table/tableStructureEditorState";
import { executableStatementRanges } from "@/lib/sql/sqlStatementRanges";
import type { ConnectionConfig, TableStructureEditorDraft } from "@/types/database";
import TableStructureEditor from "../TableStructureEditor.vue";

vi.mock("@/lib/sql/sqlHighlighter", async (original) => ({
  ...(await original<typeof import("@/lib/sql/sqlHighlighter")>()),
  createShikiSqlHighlighter: async () => (text: string) => text,
}));
vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  getColumns: vi.fn(async () => []),
  listIndexes: vi.fn(async () => []),
  listForeignKeys: vi.fn(async () => []),
  getTableComment: vi.fn(async () => null),
  listDataTypes: vi.fn(async () => []),
  listTriggers: vi.fn(async () => []),
  executeQuery: vi.fn(async () => ({ columns: [], rows: [] })),
}));

async function mountTriggers(db_type: ConnectionConfig["db_type"], read_only = false, tableName = ' Mixed"Case') {
  vi.mocked(api.executeQuery).mockClear();
  const host = document.createElement("div");
  document.body.append(host);
  const draft: TableStructureEditorDraft = {
    initialized: true,
    activeTab: "triggers",
    newTableName: "",
    tableComment: "",
    originalTableComment: "",
    columns: createColumnDrafts([{ name: "ID", data_type: "INTEGER", is_nullable: false, is_primary_key: true, column_default: null, extra: null }], db_type),
    indexes: [],
    foreignKeys: [],
    triggers: [],
    loadedMetadataFacets: ["columns", "triggers", "indexes", "comment"],
  };
  const app = createApp({ render: () => h(TooltipProvider, null, () => h(TableStructureEditor, { connectionId: "demo", database: "demo.fdb", tableName, draft, initialTab: "triggers" })) });
  const pinia = createPinia();
  app.use(pinia).use(i18n);
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "demo", name: "Demo", host: "localhost", port: 3050, username: "", password: "", db_type, read_only, driver_profile: db_type === "jdbc" ? "firebird" : undefined }];
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  const queries = useQueryStore(pinia);
  const existing = queries.createTab("demo", "demo.fdb", undefined, "query", undefined, "SELECT 1");
  app.mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
  });
  const button = () => host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t("structureEditor.addTrigger")}"]`);
  await vi.waitFor(() => expect(button()).toBeTruthy());
  return { host, button: button()!, queries, existing };
}

it.each(["firebird", "jdbc"] as const)("opens an unsaved create-only trigger for %s without running it or changing the existing query", async (type) => {
  const { button, queries, existing } = await mountTriggers(type);
  expect(button.disabled).toBe(false);
  button.click();
  await nextTick();
  expect(queries.tabs.find((t) => t.id === existing)?.sql).toBe("SELECT 1");
  expect(queries.tabs).toHaveLength(2);
  const tab = queries.tabs.find((t) => t.id === queries.activeTabId)!;
  expect(tab).toMatchObject({ connectionId: "demo", database: "demo.fdb", mode: "query", originalSql: "", isExecuting: false });
  expect(tab.sql).toContain('CREATE TRIGGER "new_trigger" FOR " Mixed""Case"');
  expect(executableStatementRanges(tab.sql, "firebird")).toHaveLength(1);
  expect(api.executeQuery).not.toHaveBeenCalled();
});
it("keeps separators and doubled quotes inside the single table identifier", async () => {
  const { button, queries } = await mountTriggers("firebird", false, 'a.b"; c');
  button.click();
  const sql = queries.tabs.find((t) => t.id === queries.activeTabId)!.sql;
  expect(sql).toContain('FOR "a.b""; c"');
  expect(executableStatementRanges(sql, "firebird")).toHaveLength(1);
});

it("keeps read-only and unsupported connections disabled", async () => {
  for (const type of ["firebird", "postgres"] as const) {
    const { button, queries } = await mountTriggers(type, type === "firebird");
    expect(button.disabled).toBe(true);
    button.click();
    expect(queries.tabs).toHaveLength(1);
  }
});

it("only opens a Firebird SQL draft from this editor's non-repeated add shortcut", async () => {
  const { button, queries } = await mountTriggers("firebird");
  const add = (target: HTMLElement, repeat = false) => target.dispatchEvent(new KeyboardEvent("keydown", { key: "n", ctrlKey: true, bubbles: true, cancelable: true, repeat }));
  add(document.body);
  add(button, true);
  expect(queries.tabs).toHaveLength(1);
  add(button);
  await nextTick();
  expect(queries.tabs).toHaveLength(2);
  expect(queries.tabs.find((tab) => tab.id === queries.activeTabId)?.sql).toContain("CREATE TRIGGER");
});

it("preserves inline MySQL trigger creation", async () => {
  const { host, button, queries } = await mountTriggers("mysql");
  expect(button.disabled).toBe(false);
  button.click();
  await nextTick();
  expect(host.querySelector(`button[title="${i18n.global.t("structureEditor.triggerName")}"]`)).toBeTruthy();
  expect(queries.tabs).toHaveLength(1);
});
