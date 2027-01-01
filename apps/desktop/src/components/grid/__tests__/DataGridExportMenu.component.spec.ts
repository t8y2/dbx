// @vitest-environment happy-dom
import { expect, it, onTestFinished, vi } from "vitest";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { computed, createApp, h, nextTick, ref } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import { useDataGridExport } from "@/composables/useDataGridExport";
import { useSettingsStore } from "@/stores/settingsStore";
import DataGridExportMenu from "../DataGridExportMenu.vue";

const { save, write } = vi.hoisted(() => ({ save: vi.fn(), write: vi.fn() }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/export/exportPath", () => ({ promptExportSavePath: save }));
vi.mock("@/lib/export/exportReveal", () => ({ notifyExportComplete: vi.fn() }));
vi.mock("@/lib/backend/api", async (original) => ({ ...(await original<object>()), exportQueryResultCsv: write }));

async function openMenu() {
  save.mockReset().mockResolvedValue("rows.csv");
  write.mockReset();
  const root = document.body.appendChild(document.createElement("div"));
  const pinia = createPinia();
  const app = createApp({
    setup() {
      useSettingsStore().editorSettings.csvEncoding = "utf8";
      const row = { id: 1, sourceIndex: 0, data: ["中文"], isNew: false, isDeleted: false, isDirtyCol: [false], status: "clean" };
      const empty = computed(() => undefined);
      const { exportCsv } = useDataGridExport({
        columns: computed(() => ["name"]),
        displayItems: computed(() => [row]),
        sql: empty,
        tableMeta: empty,
        databaseType: computed(() => "postgres"),
        connectionId: empty,
        database: empty,
        context: computed(() => "results"),
        sourceColumns: empty,
        columnTypes: empty,
        whereInput: empty,
        orderBy: empty,
        exportBatchSize: computed(() => 1000),
        hasCellSelection: computed(() => false),
        selectedCells: computed(() => ({ columns: [], rows: [] })),
        selectedCellMatrix: computed(() => null),
        selectedRange: computed(() => null),
        contextCell: ref(null),
        contextSelectionIsSynthetic: ref(false),
        getRowItem: () => row,
        selectedRowIds: ref(new Set([1])),
        hasRowSelection: computed(() => true),
      });
      return () => h(DataGridExportMenu, { items: [{ value: "selected-csv", label: "Selected CSV" }], label: "Export", onSelect: () => exportCsv([1]) });
    },
  });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    disposePinia(pinia);
    setActivePinia(undefined);
    root.remove();
  });
  root.querySelector<HTMLButtonElement>('button[aria-label="Export"]')!.click();
  await vi.waitFor(() => expect(document.querySelector("[data-export-menu-grid]")).toBeTruthy());
  return document.querySelector("[data-export-menu-grid]")!.parentElement!;
}

it("菜单顶部不显示编码，点击 CSV 后确认才选择保存位置并写入", async () => {
  const menu = await openMenu();
  expect(menu.querySelector("select")).toBeNull();
  expect(document.querySelector('[name="csv-encoding"]')).toBeNull();
  menu.querySelector<HTMLButtonElement>('button[aria-label="Selected CSV"]')!.click();
  await vi.waitFor(() => expect(document.querySelector('[name="csv-encoding"]')).toBeTruthy());
  const radios = Array.from(document.querySelectorAll<HTMLInputElement>('[name="csv-encoding"]'));
  expect(radios.map((radio) => radio.value)).toEqual(["utf8Bom", "utf8", "gbk"]);
  expect(radios[1].checked).toBe(true);
  radios[2].click();
  expect(save).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  document.querySelector<HTMLButtonElement>('[data-slot="dialog-content"] button[type="submit"]')!.click();
  await vi.waitFor(() => expect(write).toHaveBeenCalledWith("rows.csv", ["name"], [["中文"]], expect.any(String), "", "gbk"));
  expect(save).toHaveBeenCalledOnce();
  expect(useSettingsStore().editorSettings.csvEncoding).toBe("utf8");
  expect(document.querySelector('[name="csv-encoding"]')).toBeNull();
});

it("关闭编码弹窗不会弹出保存框或写入文件", async () => {
  const menu = await openMenu();
  menu.querySelector<HTMLButtonElement>('button[aria-label="Selected CSV"]')!.click();
  await vi.waitFor(() => expect(document.querySelector('[data-slot="dialog-close"]')).toBeTruthy());
  document.querySelector<HTMLButtonElement>('[data-slot="dialog-close"]')!.click();
  await nextTick();
  expect(document.querySelector('[name="csv-encoding"]')).toBeNull();
  expect(save).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});
