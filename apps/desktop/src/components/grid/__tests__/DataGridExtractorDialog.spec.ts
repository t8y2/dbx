// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, vi } from "vitest";
import { normalizeDataGridExtractorOptions } from "@/lib/dataGrid/dataGridCopyExtractor";
import DataGridExtractorDialog from "../DataGridExtractorDialog.vue";

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (name: string) => name }) }));
vi.mock("@/components/ui/dialog", () => ({ Dialog: "div", DialogContent: "div", DialogHeader: "div", DialogTitle: "h2", DialogFooter: "footer" }));

it.each(["sql-inserts", "sql-deletes-inserts"] as const)("offers quoting decimal literals for Vastbase %s and forwards the checked option to Copy", async (extractor) => {
  const databaseType = ref<"postgres" | "vastbase">("postgres");
  const copy = vi.fn().mockResolvedValue(true);
  const host = document.createElement("div");
  const app = createApp(() =>
    h(DataGridExtractorDialog, {
      open: true,
      mode: "copy",
      preference: extractor,
      databaseType: databaseType.value,
      visibleCopyExtractors: [extractor],
      items: [{ value: extractor, label: "INSERT" }],
      visibleItems: [{ value: extractor, label: "INSERT" }],
      options: normalizeDataGridExtractorOptions({}),
      preview: vi.fn(),
      canCopy: (format: string) => format === extractor,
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
    expect(copy).toHaveBeenCalledWith(extractor, expect.objectContaining({ sql: expect.objectContaining({ quoteVastbaseNumeric: true }) }));
  } finally {
    app.unmount();
    host.remove();
  }
});
