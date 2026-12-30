// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, vi } from "vitest";
import { normalizeDataGridExtractorOptions } from "@/lib/dataGrid/dataGridCopyExtractor";
import DataGridExtractorDialog from "../DataGridExtractorDialog.vue";

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (name: string) => name }) }));
vi.mock("@/components/ui/dialog", () => ({ Dialog: "div", DialogContent: "div", DialogHeader: "div", DialogTitle: "h2", DialogFooter: "footer" }));

it("offers quoting decimal literals for Vastbase INSERTs and forwards the checked option to Copy", async () => {
  const databaseType = ref<"postgres" | "vastbase">("postgres");
  const copy = vi.fn().mockResolvedValue(true);
  const host = document.createElement("div");
  const app = createApp(() =>
    h(DataGridExtractorDialog, {
      open: true,
      mode: "copy",
      preference: "sql-inserts",
      databaseType: databaseType.value,
      visibleCopyExtractors: ["sql-inserts"],
      items: [{ value: "sql-inserts", label: "INSERT" }],
      visibleItems: [{ value: "sql-inserts", label: "INSERT" }],
      options: normalizeDataGridExtractorOptions({}),
      preview: vi.fn(),
      canCopy: (format: string) => format === "sql-inserts",
      copy,
    }),
  );
  document.body.appendChild(host);
  app.mount(host);
  try {
    expect(host.textContent).not.toContain("grid.copyQuoteVastbaseNumeric");
    databaseType.value = "vastbase";
    await nextTick();
    const label = Array.from(host.querySelectorAll("label")).find((element) => element.textContent?.trim() === "grid.copyQuoteVastbaseNumeric");
    const checkbox = label?.querySelector("input");
    expect(checkbox?.checked).toBe(false);
    checkbox!.click();
    expect(checkbox?.checked).toBe(true);
    await nextTick();
    host.querySelector<HTMLButtonElement>("footer button:last-child")!.click();
    expect(copy).toHaveBeenCalledWith("sql-inserts", expect.objectContaining({ sql: expect.objectContaining({ quoteVastbaseNumeric: true }) }));
  } finally {
    app.unmount();
    host.remove();
  }
});
