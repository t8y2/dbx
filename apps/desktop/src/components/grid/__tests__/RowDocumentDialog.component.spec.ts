// @vitest-environment happy-dom
import { createApp, h, nextTick, ref, shallowRef } from "vue";
import { createI18n, type DefineLocaleMessage } from "vue-i18n";
import { expect, it, onTestFinished, vi } from "vitest";
import zh from "@/i18n/locales/zh-CN";
import { saveTextFile } from "@/lib/export/saveTextFile";
import RowDocumentDialog from "../RowDocumentDialog.vue";

vi.mock("@/lib/export/saveTextFile", async (load) => ({ ...(await load<typeof import("@/lib/export/saveTextFile")>()), saveTextFile: vi.fn() }));

function mountDocument() {
  const source = ref({ columns: ["customer"], rows: [["selected value"]] });
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(RowDocumentDialog, { connectionId: "test-doc", source: source.value })).use(createI18n({ legacy: false, locale: "zh", messages: { zh: zh as DefineLocaleMessage } }));
  const key = "dbx-document-templates:test-doc";
  app.mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    localStorage.removeItem(key);
    vi.resetAllMocks();
  });
  const button = (title: string) => [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")].find((b) => b.textContent?.trim() === title)!;
  return { source, key, button };
}

it("keeps templates local to their connection, omits row values and invalidates stale previews", async () => {
  const { source, key, button } = mountDocument();
  await nextTick();
  const iframe = () => document.querySelector<HTMLIFrameElement>("[role=dialog] iframe");
  expect(iframe()?.getAttribute("sandbox")).toBe("");
  expect(iframe()?.getAttribute("srcdoc")).toContain("selected value");
  const name = document.querySelector<HTMLInputElement>("[role=dialog] input:not([type=file])")!;
  name.value = "Sample";
  name.dispatchEvent(new Event("input"));
  await nextTick();
  button(zh.common.save).click();
  await nextTick();
  expect(localStorage.getItem(key)).toContain("Sample");
  expect(localStorage.getItem(key)).not.toContain("selected value");
  const file = iframe()!.getAttribute("srcdoc");
  vi.mocked(saveTextFile).mockResolvedValueOnce(false);
  button(zh.grid.exportHtml).click();
  await nextTick();
  expect(saveTextFile).toHaveBeenCalledWith(file, expect.stringMatching(/\.html$/), "HTML", "html");
  source.value = { columns: ["replacement"], rows: [["other"]] };
  await nextTick();
  expect(iframe()).toBeNull();
  expect(button(zh.grid.exportHtml).disabled).toBe(true);
  button(zh.cellTransform.htmlPreview).click();
  await nextTick();
  expect(iframe()).toBeNull();
  expect(document.querySelector("[role=alert]")?.textContent).toContain(zh.rowDocument.invalid);
  button(zh.common.delete).click();
  await nextTick();
  expect(localStorage.getItem(key)).toContain("Sample");
  button(zh.common.confirm + " · " + zh.common.delete).click();
  await nextTick();
  expect(localStorage.getItem(key)).toBe("[]");
});

it("retains another window's update and shows export errors", async () => {
  const { key, button } = mountDocument();
  await nextTick();
  localStorage.setItem(key, "[]");
  const name = document.querySelector<HTMLInputElement>("[role=dialog] input:not([type=file])")!;
  name.value = "Conflicting";
  name.dispatchEvent(new Event("input"));
  await nextTick();
  button(zh.common.save).click();
  await nextTick();
  expect(localStorage.getItem(key)).toBe("[]");
  expect(document.querySelector("[role=alert]")?.textContent).toContain(zh.rowDocument.storageError);
  vi.mocked(saveTextFile).mockRejectedValueOnce(new Error("disk unavailable"));
  button(zh.grid.exportHtml).click();
  await vi.waitFor(() => expect(document.querySelector("[role=alert]")?.textContent).toContain("disk unavailable"));
});

it("invalidates a loaded selection after masking its column or switching the source table", async () => {
  const { createPinia, setActivePinia } = await import("pinia");
  const { useConnectionStore } = await import("@/stores/connectionStore");
  const { useSettingsStore } = await import("@/stores/settingsStore");
  const { TooltipProvider } = await import("@/components/ui/tooltip");
  const { default: DataGrid } = await import("../DataGrid.vue");
  const api = await import("@/lib/backend/api");
  vi.spyOn(api, "listIndexes").mockResolvedValue([]);
  vi.spyOn(api, "listForeignKeys").mockResolvedValue([]);
  vi.spyOn(api, "listPlugins").mockResolvedValue([]);
  const pinia = createPinia();
  setActivePinia(pinia);
  useConnectionStore(pinia).connections.push({ id: "doc", name: "example", db_type: "mysql", database: "shop", host: "", port: 0, username: "", password: "" });
  const settings = useSettingsStore(pinia).editorSettings;
  settings.dataGridRenderMode = "dom";
  const result = ref({
    columns: ["name", "amount"],
    column_types: ["VARCHAR", "INT"],
    rows: [
      ["sample", 125],
      ["unselected", 330],
    ],
    affected_rows: 0,
    execution_time_ms: 1,
  });
  const table = ref("orders");
  const grid = shallowRef<InstanceType<typeof DataGrid>>();
  const app = createApp(() =>
    h(TooltipProvider, null, () => h(DataGrid, { ref: grid, context: "table-data", connectionId: "doc", database: "shop", databaseType: "mysql", result: result.value, tableMeta: { tableName: table.value, database: "shop", primaryKeys: [], columns: [] }, editable: false })),
  );
  const host = document.body.appendChild(document.createElement("div"));
  app
    .use(pinia)
    .use(createI18n({ legacy: false, locale: "zh", messages: { zh: zh as DefineLocaleMessage } }))
    .mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    setActivePinia(undefined);
    vi.restoreAllMocks();
  });
  await nextTick();
  const state = (grid.value!.$ as unknown as { setupState: { formatterKeyForColumn: (index: number) => string; documentSource?: { columns: string[]; rows: unknown[][] } } }).setupState;
  const row = host.querySelector<HTMLElement>(".data-grid-row-number")!;
  row.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
  grid.value!.selectExportMenuItem("selected-document");
  expect(state.documentSource?.columns).toEqual(["name", "amount"]);
  expect(state.documentSource?.rows).toEqual([["sample", "125"]]);
  settings.columnFormatters[state.formatterKeyForColumn(0)] = { kind: "mask", prefix: 0, suffix: 0 };
  await nextTick();
  expect(state.documentSource?.columns).toEqual(["amount"]);
  expect(state.documentSource?.rows).toEqual([["125"]]);
  settings.columnFormatters[state.formatterKeyForColumn(1)] = { kind: "mask", prefix: 0, suffix: 0 };
  await nextTick();
  expect(state.documentSource).toBeUndefined();
  delete settings.columnFormatters[state.formatterKeyForColumn(1)];
  await nextTick();
  expect(state.documentSource).toBeUndefined();
  grid.value!.selectExportMenuItem("selected-document");
  expect(state.documentSource?.columns).toEqual(["amount"]);
  table.value = "other";
  await nextTick();
  expect(state.documentSource).toBeUndefined();
}, 20000);
