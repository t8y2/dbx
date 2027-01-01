// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import { buildColumnFormatterKey } from "@/lib/dataGrid/columnFormatter";
import { mongoDocumentsToQueryResult } from "@/lib/mongo/mongoShellCommand";
import { useSettingsStore } from "@/stores/settingsStore";
import DataGrid from "../DataGrid.vue";

async function mountGrid(value: unknown, collection = false) {
  const update = vi.spyOn(api, "mongoUpdateDocument");
  const updateMany = vi.spyOn(api, "mongoUpdateDocuments");
  vi.spyOn(api, "listIndexes").mockResolvedValue([]);
  vi.spyOn(api, "listForeignKeys").mockResolvedValue([]);
  vi.spyOn(api, "listPlugins").mockResolvedValue([]);
  const pinia = createPinia();
  setActivePinia(pinia);
  const settings = useSettingsStore(pinia).editorSettings;
  Object.assign(settings, { dataGridRenderMode: "dom", dataGridQuickEntry: false });
  const result = shallowRef(
    mongoDocumentsToQueryResult(
      [
        { name: "first", detail: "ignored" },
        { name: "second", detail: value },
      ],
      1,
      2,
    ),
  );
  const save = vi.fn(async () => {});
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() =>
    h(TooltipProvider, null, () =>
      h(DataGrid, {
        result: result.value,
        connectionId: "db",
        database: "sales",
        databaseType: "mongodb",
        context: "results",
        tableMeta: collection ? { database: "sales", tableName: "orders", primaryKeys: ["name"], columns: [] } : undefined,
        customSaveHandler: collection ? { save } : undefined,
        mongoCollectionGrid: collection,
        editable: collection,
      }),
    ),
  );
  app.use(pinia).use(i18n).mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.restoreAllMocks();
  });
  await nextTick();
  const cell = () => host.querySelector<HTMLElement>('[data-row-index="1"] [data-visible-col-index="1"]')!;
  expect(cell()).toBeTruthy();
  async function open() {
    cell().dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await nextTick();
  }
  function mask() {
    const key = buildColumnFormatterKey({ connectionId: "db", database: "sales", tableName: "orders", column: "detail" });
    settings.columnFormatters[key] = { kind: "mask", prefix: 1, suffix: 1 };
  }
  return { open, result, update, updateMany, save, cell, mask };
}

const dialog = () => document.querySelector<HTMLElement>("[data-grid-mongo-cell]");

it("shows the clicked query object in a collapsible tree without exposing other fields", async () => {
  const { open, result } = await mountGrid({ customer: { name: "Mira" } });
  await open();
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("Mira"));
  expect(dialog()?.textContent).toContain("detail");
  expect(dialog()?.textContent).not.toContain("second");
  expect(dialog()?.textContent).not.toContain("dbx:mongo");
  dialog()!.querySelector<HTMLButtonElement>(".json-tree-toggle")!.click();
  await nextTick();
  expect(dialog()?.textContent).not.toContain("Mira");
  result.value = mongoDocumentsToQueryResult([], 1, 0);
  await nextTick();
  expect(dialog()).toBeNull();
});

it("previews a collection array without changing the BSON values or issuing writes", async () => {
  const { open, result, update, updateMany } = await mountGrid([{ code: "AP-1" }, { code: "AP-2" }], true);
  const before = result.value.rows[1]![1];
  await open();
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("AP-2"));
  expect(result.value.rows[1]![1]).toBe(before);
  expect(update).not.toHaveBeenCalled();
  expect(updateMany).not.toHaveBeenCalled();
});

it("hides the current tree and blocks further previews after masking a column", async () => {
  const { open, mask, cell } = await mountGrid({ recipient: "sample-hidden" }, true);
  await open();
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("sample-hidden"));
  mask();
  await nextTick();
  expect(dialog()).toBeNull();
  await vi.waitFor(() => expect(cell().textContent).not.toContain("sample-hidden"));
  await open();
  expect(dialog()).toBeNull();
  expect(cell().querySelector("textarea")).toBeNull();
});
