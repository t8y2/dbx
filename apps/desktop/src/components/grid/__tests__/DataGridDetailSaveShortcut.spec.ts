// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { buildDataGridCellDetail } from "@/lib/dataGrid/dataGridDetail";
import { isGridSaveShortcutTarget, saveShortcutSurface } from "@/lib/editor/keyboardShortcuts";
import DataGridCellDetailDialog from "../DataGridCellDetailDialog.vue";
import DataGridDetailDialogs from "../DataGridDetailDialogs.vue";

it.each(["cell", "row", "column"])("keeps SQL save out of the portaled %s detail dialog", async (kind) => {
  const host = document.createElement("div");
  host.dataset.gridRoot = "";
  document.body.append(host);
  const field = buildDataGridCellDetail({ rowIndex: 0, rowId: 1, row: ["demo"], columns: ["name"], columnIndex: 0, displayValue: String, isEditable: false })!;
  const common = { typeColorClass: () => "", openImagePreview: vi.fn() };
  const app = createApp({
    render: () =>
      kind === "cell"
        ? h(DataGridCellDetailDialog, { ...common, open: true, detail: field, copyText: vi.fn(), canDownloadBinaryValue: () => false, downloadBinaryValue: vi.fn(), canImportBinaryValue: () => false, importBinaryValue: vi.fn() })
        : h(DataGridDetailDialogs, {
            ...common,
            rowOpen: kind === "row",
            columnOpen: kind === "column",
            rowDetail: kind === "row" ? { rowNumber: 1, rowId: 1, fields: [field] } : null,
            columnDetail: kind === "column" ? { column: "name", colIndex: 0, type: "text", comment: "", fields: [field] } : null,
            copyRowDetailFieldValue: vi.fn(),
            copyColumnDetailFieldValue: vi.fn(),
            copyRowDetailJson: vi.fn(),
            copyRowDetailTsv: vi.fn(),
            copyColumnDetailJson: vi.fn(),
            copyColumnDetailTsv: vi.fn(),
            copyColumnDetailColumnName: vi.fn(),
          }),
  });
  app.use(createPinia()).use(i18n).mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
  });
  const dialog = await vi.waitFor(() => {
    const element = document.querySelector('[role="dialog"]');
    if (!element?.querySelector("pre")) throw new Error("Waiting for the detail preview");
    return element;
  });
  expect(host.contains(dialog)).toBe(false);
  for (const target of [dialog, ...dialog.querySelectorAll("button, pre, input")]) {
    expect(saveShortcutSurface({ activeTabMode: "query", gridFocused: isGridSaveShortcutTarget(target) })).toBe("none");
  }
  expect(isGridSaveShortcutTarget(document.body)).toBe(false);
});
