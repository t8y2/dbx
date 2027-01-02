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

const readLocalChecks = vi.hoisted(() => vi.fn(async () => [['ck"positive']]));

vi.mock("@/lib/sql/sqlHighlighter", async (original) => ({
  ...(await original<typeof import("@/lib/sql/sqlHighlighter")>()),
  createShikiSqlHighlighter: async () => (text: string) => text,
}));
vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listDataTypes: vi.fn(async () => []),
  getTableOwner: vi.fn(async () => "owner"),
  getTablePartitionStatus: vi.fn(async () => ({ isPartitionedParent: false, isPartition: false, isForeign: false })),
  buildTableStructureChangeSql: vi.fn(async () => ({ statements: [], warnings: [] })),
  executeBatch: vi.fn(),
  executeQuery: vi.fn(async (_id: string, _database: string, sql: string) => ({ columns: ["conname"], rows: sql.includes("pg_catalog.pg_constraint") ? await readLocalChecks() : [], affected_rows: 0, execution_time_ms: 0 })),
}));

vi.mock("@/lib/metadata/objectMetadataCache", async (original) => ({
  ...(await original<typeof import("@/lib/metadata/objectMetadataCache")>()),
  loadObjectMetadataFacet: async (_request: unknown, _facet: string, load: () => Promise<unknown>) => ({ value: await load(), cacheStatus: "remote" }),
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
      ["parent_only", "CHECK"],
      ["parent_and_child", "CHECK"],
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
  await vi.waitFor(() => expect(host.querySelector('[data-postgres-constraint-draft^="ck"]')).toBeTruthy());
  expect(host.querySelector('[data-postgres-constraint-draft="parent_only"]')).toBeNull();
  expect(host.querySelector('[data-postgres-constraint-draft="parent_and_child"]')).toBeNull();
  const actions = host.querySelectorAll<HTMLButtonElement>("[data-postgres-constraint-draft]");
  expect(actions.length).toBe(3);
  actions[0].click();
  expect(query.tabs).toHaveLength(1);
  expect(query.tabs[0]).toMatchObject({ connectionId: "pg", database: "shop", schema: 'Sales."East"', sql: 'ALTER TABLE ONLY "Sales.""East"""."Order.Items" DROP CONSTRAINT "ck""positive" RESTRICT;' });
  const metadata = vi.mocked(api.executeQuery).mock.calls.filter(([, , sql]) => !sql.includes("pg_catalog.pg_roles"));
  expect(metadata).toHaveLength(1);
  expect(metadata[0]!.slice(0, 2)).toEqual(["pg", "shop"]);
  expect(metadata[0]![2]).toContain("conislocal");
  expect(metadata[0]![2]).toContain("coninhcount = 0");
  expect(metadata[0]![2]).toContain('"Sales.""East"""."Order.Items"');
  expect(metadata[0]![2]).toMatch(/^SELECT /);
  expect(api.executeBatch).not.toHaveBeenCalled();
});

it("routes a backing index to the constraints tab without changing the ordinary index", async () => {
  const { host, query } = await mount("indexes");
  const button = host.querySelector<HTMLButtonElement>("[data-postgres-index-constraint]")!;
  expect(button).toBeTruthy();
  expect(vi.mocked(api.executeQuery).mock.calls.some(([, , sql]) => sql.includes("pg_catalog.pg_constraint"))).toBe(false);
  const independent = host.querySelector<HTMLTableRowElement>('[data-index-row-id="existing:idx"]');
  expect(independent?.querySelector<HTMLButtonElement>("td:last-child button")?.disabled).toBe(false);
  expect(independent?.querySelector("[data-postgres-index-constraint]")).toBeNull();
  button.click();
  await vi.waitFor(() => expect(host.querySelector('[data-postgres-constraint-draft="uq_id"]')).toBeTruthy());
  expect(query.tabs).toHaveLength(0);
  expect(api.executeBatch).not.toHaveBeenCalled();
});

it("doesn't open a stale removal draft after read-only is enabled", async () => {
  const { host, store, query } = await mount();
  const action = host.querySelector<HTMLButtonElement>("[data-postgres-constraint-draft]")!;
  store.connections[0].read_only = true;
  action.click();
  await nextTick();
  expect(host.querySelector("[data-postgres-constraint-draft]")).toBeNull();
  expect(query.tabs).toHaveLength(0);
});

it.each(["pg_catalog", "information_schema", ""])("never guesses a writable target in schema %s", async (schema) => {
  const { host } = await mount("constraints", schema);
  expect(host.querySelector("[data-postgres-constraint-draft]")).toBeNull();
});

it("stops exposing the PostgreSQL statement for a non-native profile", async () => {
  const { host, store, query } = await mount();
  store.connections[0].driver_profile = "opentenbase";
  await nextTick();
  expect(host.querySelector("[data-postgres-constraint-draft]")).toBeNull();
  expect(query.tabs).toHaveLength(0);
});

it("keeps an existing query intact when drafting a UNIQUE constraint removal", async () => {
  const { host, query } = await mount("constraints", "public");
  const existing = query.createTab("pg", "shop", undefined, "query", "public", "SELECT 1;");
  host.querySelector<HTMLButtonElement>('[data-postgres-constraint-draft="uq_id"]')!.click();
  expect(query.tabs.find((tab) => tab.id === existing)?.sql).toBe("SELECT 1;");
  expect(query.tabs.find((tab) => tab.id !== existing)?.sql).toBe('ALTER TABLE ONLY "public"."Order.Items" DROP CONSTRAINT "uq_id" RESTRICT;');
  expect(api.executeBatch).not.toHaveBeenCalled();
});

it("keeps all definitions and independent actions visible when CHECK ownership cannot be read", async () => {
  readLocalChecks.mockRejectedValueOnce(new Error("permission denied"));
  const { host, query } = await mount("constraints", "team's\\east");
  await vi.waitFor(() => expect(readLocalChecks).toHaveBeenCalledTimes(1));
  const sql = vi.mocked(api.executeQuery).mock.calls.find(([, , text]) => text.includes("pg_catalog.pg_constraint"))![2];
  expect(sql).toContain(String.raw`E'"team''s\\east"."Order.Items"'::pg_catalog.regclass`);
  expect(host.textContent).toContain("parent_only");
  expect(host.querySelector('[data-postgres-constraint-draft^="ck"]')).toBeNull();
  expect(host.querySelector('[data-postgres-constraint-draft="uq_id"]')).toBeTruthy();
  expect(query.tabs).toHaveLength(0);
});

it("does not reuse an earlier connection's CHECK list after reconnecting", async () => {
  let resolve!: (rows: string[][]) => void;
  readLocalChecks.mockReturnValueOnce(new Promise((done) => (resolve = done))).mockResolvedValueOnce([]);
  const { host, store } = await mount();
  await vi.waitFor(() => expect(readLocalChecks).toHaveBeenCalledTimes(1));
  expect(host.querySelector('[data-postgres-constraint-draft^="ck"]')).toBeNull();
  store.connectedIds.delete("pg");
  await nextTick();
  store.connectedIds.add("pg");
  await vi.waitFor(() => expect(readLocalChecks).toHaveBeenCalledTimes(2));
  resolve([['ck"positive']]);
  await nextTick();
  await nextTick();
  expect(host.querySelector('[data-postgres-constraint-draft^="ck"]')).toBeNull();
});
