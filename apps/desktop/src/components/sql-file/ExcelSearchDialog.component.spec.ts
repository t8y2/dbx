// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import ExcelSearchDialog from "./ExcelSearchDialog.vue";

const { pick, preview } = vi.hoisted(() => ({ pick: vi.fn(), preview: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: pick }));
vi.mock("@/lib/backend/api", () => ({ previewTableImportFile: preview }));

const sheet = {
  fileName: "orders.xlsx",
  columns: ["ID", "note"],
  rows: [
    ["9007199254740993", "Coffee"],
    [0, false],
    [1, null],
  ],
  sheets: ["orders", "archive"],
};

async function mount() {
  const app = createApp({ render: () => h(ExcelSearchDialog) }).use(i18n);
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());
  await nextTick();
  pick.mockReset().mockResolvedValue("orders.xlsx");
  preview.mockReset().mockResolvedValue(sheet);
  const find = (selector: string) => document.querySelector<HTMLElement>(selector)!;
  const open = () => find("[data-open-excel]").click();
  return { find, open };
}

it("opens a bounded sheet via preview only and searches without re-reading or coercing text IDs", async () => {
  const { find, open } = await mount();
  open();
  await vi.waitFor(() => expect(find("tbody").textContent).toContain("9007199254740993"));
  expect(preview).toHaveBeenCalledWith(expect.objectContaining({ filePath: "orders.xlsx", sourceFormat: "excel", previewLimit: 1000, parseOptions: expect.objectContaining({ dataStartRow: 2, lastDataRow: 1001 }) }));
  const input = find('input[type="search"]') as HTMLInputElement;
  for (const [term, text] of [
    ["COFFEE", "9007199254740993"],
    ["false", "0"],
  ]) {
    input.value = term;
    input.dispatchEvent(new Event("input"));
    await nextTick();
    expect(find("tbody").textContent).toContain(text);
    expect(document.querySelectorAll("tbody tr")).toHaveLength(1);
  }
  expect(preview).toHaveBeenCalledOnce();
  pick.mockResolvedValueOnce(null);
  open();
  await nextTick();
  expect(find("tbody").textContent).toContain("false");
});

it("changes the range, resets on sheet changes and ignores stale reads", async () => {
  const { find, open } = await mount();
  open();
  await vi.waitFor(() => expect(find("tbody")).toBeTruthy());
  let finish!: (value: typeof sheet) => void;
  preview.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
  find("[data-next-range]").click();
  await nextTick();
  expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ parseOptions: expect.objectContaining({ dataStartRow: 1002, lastDataRow: 2001 }) }));
  preview.mockResolvedValueOnce({ ...sheet, rows: [["other", "archive row"]] });
  const select = find("[data-sheet]") as HTMLSelectElement;
  select.value = "archive";
  select.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(find("tbody").textContent).toContain("archive row"));
  finish(sheet);
  await nextTick();
  expect(find("tbody").textContent).not.toContain("Coffee");
  expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ parseOptions: expect.objectContaining({ sheetName: "archive", dataStartRow: 2, lastDataRow: 1001 }) }));
});

it("clears old rows on parse failure and allows retry with a smaller range", async () => {
  const { find, open } = await mount();
  open();
  await vi.waitFor(() => expect(find("tbody")).toBeTruthy());
  preview.mockRejectedValueOnce(new Error("too many cells"));
  find("[data-next-range]").click();
  await vi.waitFor(() => expect(find('[role="alert"]').textContent).toContain("too many cells"));
  expect(document.querySelector("tbody")).toBeNull();
  const size = find("[data-window-size]") as HTMLSelectElement;
  size.value = "100";
  size.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(find("tbody")).toBeTruthy());
  expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ previewLimit: 100 }));
});

it.each([
  ["data rows", true],
  ["columns", false],
] as const)("treats an empty legacy xls range without %s as empty and can navigate back", async (missing, header) => {
  const { find, open } = await mount();
  pick.mockResolvedValueOnce("archive.XLS");
  open();
  await vi.waitFor(() => expect(find("tbody")).toBeTruthy());
  if (!header) {
    find('input[type="checkbox"]').click();
    await vi.waitFor(() => expect(preview).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(find("[data-next-range]").hasAttribute("disabled")).toBe(false));
  }
  preview.mockRejectedValueOnce(new Error(`Import file has no ${missing} in the selected row range`));
  find("[data-next-range]").click();
  await vi.waitFor(() => expect(document.body.textContent).toContain(i18n.global.t("common.noResults")));
  expect(document.querySelector("[role=alert]")).toBeNull();
  expect(document.querySelector("tbody")).toBeNull();
  expect(find("[data-sheet]").textContent).toContain("archive");
  find(`button[aria-label="${i18n.global.t("toolbar.excelPrevious")}"]`).click();
  await vi.waitFor(() => expect(find("tbody")).toBeTruthy());
});

it("fits the first window to the backend cell budget without skipping the next physical row", async () => {
  const { find, open } = await mount();
  preview.mockRejectedValueOnce(new Error("Excel preview grid is too large: 120 columns across 1001 preview rows exceed the 100000 cell limit"));
  open();
  await vi.waitFor(() => expect(find("tbody")).toBeTruthy());
  expect(preview).toHaveBeenCalledTimes(2);
  expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ previewLimit: 500, parseOptions: expect.objectContaining({ dataStartRow: 2, lastDataRow: 501 }) }));
  find("[data-next-range]").click();
  await vi.waitFor(() => expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ previewLimit: 500, parseOptions: expect.objectContaining({ dataStartRow: 502, lastDataRow: 1001 }) })));
});
