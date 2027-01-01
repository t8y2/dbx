// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createPinia } from "pinia";
import { expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import * as api from "@/lib/backend/api";
import { createColumnDrafts } from "@/lib/table/tableStructureEditorState";
import type { ConnectionConfig, TableStructureEditorDraft } from "@/types/database";
import TableStructureEditor from "../TableStructureEditor.vue";

vi.mock("@/lib/sql/sqlHighlighter", async (original) => ({
  ...(await original<typeof import("@/lib/sql/sqlHighlighter")>()),
  createShikiSqlHighlighter: async () => (text: string) => text,
}));
vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listDataTypes: vi.fn(async () => []),
  listIndexes: vi.fn(async () => []),
  listConstraints: vi.fn(async () => []),
  getTablePartitionStatus: vi.fn(async () => ({ isPartitionedParent: false, isPartition: false, isForeign: false })),
  getTableComment: vi.fn(async () => null),
  executeQuery: vi.fn(async () => ({ columns: [], rows: [] })),
  executeScript: vi.fn(),
}));

async function openEditors(targetNames: string[]) {
  const request = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("[]"));
  onTestFinished(() => {
    request.mockRestore();
  });
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "db", name: "Local", db_type: "mysql", database: "demo" } as ConnectionConfig];
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  async function mount(tableName: string, names: string[]) {
    const draft: TableStructureEditorDraft = {
      activeTab: "columns",
      initialized: true,
      newTableName: "",
      tableComment: "",
      originalTableComment: "",
      indexes: [],
      foreignKeys: [],
      triggers: [],
      loadedMetadataFacets: ["columns", "indexes", "comment"],
      columns: createColumnDrafts(
        names.map((name, i) => ({ name, data_type: "INT", is_nullable: false, is_primary_key: i === 0, column_default: null, extra: i === 0 ? "auto_increment" : null, comment: name + " field" })),
        "mysql",
      ),
    };
    const host = document.createElement("div");
    document.body.append(host);
    const app = createApp({ render: () => h(TooltipProvider, {}, () => h(TableStructureEditor, { connectionId: "db", database: "demo", tableName, originTabId: tableName, draft })) })
      .use(pinia)
      .use(i18n);
    app.mount(host);
    onTestFinished(() => {
      app.unmount();
      host.remove();
    });
    const row = (index: number) => host.querySelector<HTMLElement>(`[data-column-row-index="${index}"][data-column-row-active="true"]`)!;
    const name = (index: number) => row(index)?.querySelector<HTMLInputElement>("[data-column-name-input]")?.value;
    await vi.waitFor(() => expect(name(0)).toBe(names[0]));
    return { row, name, paste: () => host.querySelector<HTMLButtonElement>("[data-append-copied-fields]") };
  }
  const source = await mount("orders", ["id", "quantity", "cost"]);
  const target = await mount("summary", targetNames);
  source.row(1).click();
  source.row(0).dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
  await nextTick();
  source.row(0).dispatchEvent(new MouseEvent("contextmenu", { button: 2, bubbles: true, cancelable: true }));
  const copy = () => Array.from(document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")).find((button) => button.textContent.includes(i18n.global.t("structureEditor.copyFieldsAcross", { count: 2 })));
  await vi.waitFor(() => expect(copy()).toBeDefined());
  copy()!.click();
  await nextTick();
  return { source, target, store };
}

it("appends selected fields in source order as independent drafts without sending DDL", async () => {
  const { source, target, store } = await openEditors(["region", "year"]);
  expect(source.paste()).toBeNull();
  const copied = store.copiedStructureFields!.columns;
  expect(copied[0]).toMatchObject({ name: "id", isPrimaryKey: false, comment: "id field" });
  expect(copied[0].extra.autoIncrement).toBeUndefined();
  expect(copied[0].original).toBeUndefined();
  target.row(0).click();
  await nextTick();
  target.paste()!.click();
  await vi.waitFor(() => expect(target.name(3)).toBe("quantity"));
  expect([0, 1, 2, 3].map(target.name)).toEqual(["region", "year", "id", "quantity"]);
  expect([0, 1, 2].map(source.name)).toEqual(["id", "quantity", "cost"]);
  expect(target.row(2).dataset.newColumnRow).toBe("true");
  expect(target.row(2).querySelector('[data-index-kind="primary"]')).toBeNull();
  for (const [, , sql] of vi.mocked(api.executeQuery).mock.calls) expect(sql).toMatch(/^(SELECT|SHOW) /i);
  expect(api.executeScript).not.toHaveBeenCalled();
});

it("rejects a case-insensitive conflict without appending the first field", async () => {
  const { target } = await openEditors(["QUANTITY"]);
  target.paste()!.click();
  await nextTick();
  expect(target.name(0)).toBe("QUANTITY");
  expect(target.row(1)).toBeNull();
});

it("disables appending when the target becomes read-only or switches to a different dialect", async () => {
  const { target, store } = await openEditors(["other"]);
  expect(target.paste()).toBeTruthy();
  store.connections[0]!.read_only = true;
  await nextTick();
  expect(target.paste()).toBeNull();
  store.connections[0]!.read_only = false;
  store.connections[0]!.db_type = "postgres";
  await nextTick();
  expect(target.paste()).toBeNull();
  expect(api.executeScript).not.toHaveBeenCalled();
});
