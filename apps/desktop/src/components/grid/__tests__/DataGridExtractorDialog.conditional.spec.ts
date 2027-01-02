// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, vi } from "vitest";
import { normalizeDataGridExtractorOptions } from "@/lib/dataGrid/dataGridCopyExtractor";
import DataGridExtractorDialog from "../DataGridExtractorDialog.vue";

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (name: string) => name }) }));
vi.mock("@/components/ui/dialog", () => ({ Dialog: "div", DialogContent: "div", DialogHeader: "div", DialogTitle: "h2", DialogFooter: "footer" }));

it("exports conditional SQL to a file only with a supported primary key and leaves the clipboard alone", async () => {
  const key = ref(true);
  const copy = vi.fn();
  const exportConditionalInsert = vi.fn().mockResolvedValue(false);
  const host = document.createElement("div");
  const app = createApp(() =>
    h(DataGridExtractorDialog, {
      open: true,
      mode: "copy",
      preference: "sql-inserts",
      databaseType: "postgres",
      hasPrimaryKey: key.value,
      visibleCopyExtractors: ["sql-inserts"],
      items: [{ value: "sql-inserts", label: "INSERT" }],
      visibleItems: [{ value: "sql-inserts", label: "INSERT" }],
      options: normalizeDataGridExtractorOptions({ sql: { insertMode: "if-missing" } }),
      preview: vi.fn(),
      canCopy: () => true,
      copy,
      exportConditionalInsert,
    }),
  );
  app.mount(host);
  const button = () => Array.from(host.querySelectorAll("footer button")).find((el) => el.textContent === "grid.export") as HTMLButtonElement | undefined;
  try {
    button()!.click();
    expect(exportConditionalInsert).toHaveBeenCalledWith(expect.objectContaining({ sql: expect.objectContaining({ insertMode: "if-missing" }) }));
    expect(copy).not.toHaveBeenCalled();
    key.value = false;
    await nextTick();
    expect(button()).toBeUndefined();
  } finally {
    app.unmount();
  }
});
