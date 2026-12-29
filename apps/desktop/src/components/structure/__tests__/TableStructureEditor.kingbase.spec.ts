// @vitest-environment happy-dom
import { createApp, h } from "vue";
import { createPinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import * as api from "@/lib/backend/api";
import type { ConnectionConfig, TableStructureEditorDraft } from "@/types/database";
import TableStructureEditor from "../TableStructureEditor.vue";

vi.mock("@/lib/sql/sqlHighlighter", async (original) => ({
  ...(await original<typeof import("@/lib/sql/sqlHighlighter")>()),
  createShikiSqlHighlighter: async () => (text: string) => text,
}));
vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listDataTypes: vi.fn(async () => []),
  buildCreateTableSql: vi.fn(async () => ({ statements: [], warnings: [] })),
}));

afterEach(() => {
  vi.clearAllMocks();
});

it.each([undefined, '"', "`"])("uses only the Kingbase target database quote (%s) for AUTO_INCREMENT", async (quote) => {
  const host = document.createElement("div");
  document.body.append(host);
  const draft: TableStructureEditorDraft = {
    activeTab: "columns",
    initialized: true,
    newTableName: "items",
    tableComment: "",
    originalTableComment: "",
    columns: [{ id: "id", name: "id", dataType: "bigint", isNullable: false, isPrimaryKey: true, defaultValue: "", comment: "", extra: {}, markedForDrop: false }],
    indexes: [],
    foreignKeys: [],
    triggers: [],
  };
  const app = createApp({ render: () => h(TooltipProvider, null, () => h(TableStructureEditor, { connectionId: "conn", database: "target", schema: "public", tableName: "", draft })) });
  const pinia = createPinia();
  app.use(pinia).use(i18n);
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "conn", name: "Local", db_type: "kingbase", database: "default" } as ConnectionConfig];
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  vi.spyOn(store, "connectionIdentifierQuote").mockImplementation((_id, database) => (database === "target" ? quote : "`"));
  vi.spyOn(store, "ensureConnectionIdentifierQuote").mockResolvedValue(quote);
  try {
    app.mount(host);
    await vi.waitFor(() => expect(api.buildCreateTableSql).toHaveBeenCalled(), { timeout: 5000 });
    const payload = () => vi.mocked(api.buildCreateTableSql).mock.lastCall![0];
    const label = [...host.querySelectorAll("label")].find((node) => node.textContent?.trim() === i18n.global.t("structureEditor.autoIncrement"));
    expect(!!label).toBe(quote === "`");
    expect(payload().identifierQuote).toBe(quote);
    if (quote === "`") {
      label!.querySelector("input")!.click();
      await vi.waitFor(() => expect(payload().columns[0]?.extra?.autoIncrement).toBe(true), { timeout: 5000 });
    }
  } finally {
    app.unmount();
    host.remove();
  }
});
