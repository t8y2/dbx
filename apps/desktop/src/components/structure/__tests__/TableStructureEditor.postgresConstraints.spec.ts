// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createPinia } from "pinia";
import { expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import * as api from "@/lib/backend/api";
import { createColumnDrafts, createIndexDrafts } from "@/lib/table/tableStructureEditorState";
import type { TableStructureEditorDraft } from "@/types/database";
import TableStructureEditor from "../TableStructureEditor.vue";

vi.mock("@/lib/sql/sqlHighlighter", async (original) => ({
  ...(await original<typeof import("@/lib/sql/sqlHighlighter")>()),
  createShikiSqlHighlighter: async () => (text: string) => text,
}));
vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listDataTypes: vi.fn(async () => []),
  getTablePartitionStatus: vi.fn(async () => ({ isPartitionedParent: false, isPartition: false, isForeign: false })),
  buildTableStructureChangeSql: vi.fn(async () => ({ statements: [], warnings: [] })),
  executeBatch: vi.fn(),
  executeQuery: vi.fn(),
}));

async function mount(activeTab: "constraints" | "indexes" = "constraints", schema = 'Sales."East"') {
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "pg", name: "PG", db_type: "postgres", host: "localhost", port: 5432, username: "", password: "", database_info: { productVersion: "PostgreSQL 10.23" } }];
  store.connectedIds.add("pg");
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  const query = useQueryStore(pinia);
  const index = { name: "idx", columns: ["id"], is_unique: true, is_primary: false, index_type: "btree" };
  const draft: TableStructureEditorDraft = {
    activeTab,
    initialized: true,
    newTableName: "",
    tableComment: "",
    originalTableComment: "",
    columns: createColumnDrafts([{ name: "id", data_type: "integer", is_nullable: false, is_primary_key: false, column_default: null, extra: null }], "postgres"),
    indexes: createIndexDrafts([{ ...index, name: "uq_id", constraint_backed: true }, index]),
    foreignKeys: [],
    triggers: [],
    constraints: [
      ['ck"positive', "CHECK"],
      ["uq_id", "UNIQUE"],
      ["x_range", "EXCLUDE"],
      ["opaque", "OTHER"],
    ].map(([name, constraint_type]) => ({ name, constraint_type, definition: "", columns: ["id"], ref_columns: [] })),
    loadedMetadataFacets: ["columns", "indexes", "comment", "constraints", "foreign-keys"],
  };
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({ render: () => h(TooltipProvider, null, () => h(TableStructureEditor, { connectionId: "pg", database: "shop", schema, tableName: "Order.Items", draft })) });
  app.use(pinia).use(i18n).mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.clearAllMocks();
  });
  await nextTick();
  return { host, store, query };
}

it("creates a schema-qualified restrictive draft without running a constraint change", async () => {
  const { host, query } = await mount();
  const actions = host.querySelectorAll<HTMLButtonElement>("[data-postgres-constraint-draft]");
  expect(actions.length).toBe(3);
  actions[0].click();
  expect(query.tabs).toHaveLength(1);
  expect(query.tabs[0]).toMatchObject({ connectionId: "pg", database: "shop", schema: 'Sales."East"', sql: 'ALTER TABLE ONLY "Sales.""East"""."Order.Items" DROP CONSTRAINT "ck""positive" RESTRICT;' });
  expect(api.executeQuery).not.toHaveBeenCalled();
  expect(api.executeBatch).not.toHaveBeenCalled();
});

it("routes a backing index to the constraints tab without changing the ordinary index", async () => {
  const { host, query } = await mount("indexes");
  const button = host.querySelector<HTMLButtonElement>("[data-postgres-index-constraint]")!;
  expect(button).toBeTruthy();
  button.click();
  await vi.waitFor(() => expect(host.querySelector('[data-postgres-constraint-draft="uq_id"]')).toBeTruthy());
  expect(query.tabs).toHaveLength(0);
  expect(api.executeBatch).not.toHaveBeenCalled();
});
