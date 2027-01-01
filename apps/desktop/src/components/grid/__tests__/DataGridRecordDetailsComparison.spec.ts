// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { buildDataGridRowDetail, selectedDetailRows } from "@/lib/dataGrid/dataGridDetail";
import DataGridRowComparison from "../DataGridRowComparison.vue";

describe("compare selected records", () => {
  it("keeps visible rows in display order, and ignores unrelated, single or hidden rows", () => {
    const visible = [8, 2, 7];
    const selected = new Set([7, -2, 8]);
    const indexOf = (id: number) => visible.indexOf(id);
    expect(selectedDetailRows(7, selected, indexOf)).toEqual([8, 7]);
    expect(selectedDetailRows(-2, selected, indexOf)).toEqual([]);
    expect(selectedDetailRows(2, selected, indexOf)).toEqual([]);
    expect(selectedDetailRows(7, new Set([7, -2]), indexOf)).toEqual([]);
  });

  it("compares by physical column even for duplicate names, bounds work, and resets after selection changes", async () => {
    const ids = ref(Array.from({ length: 5000 }, (_, i) => 5000 - i));
    const detailFor = vi.fn((id: number) =>
      buildDataGridRowDetail({
        rowIndex: 5000 - id,
        rowId: id,
        columns: ["value", "value", "hidden"],
        columnIndexes: [1, 0],
        row: [id, id === 5000 ? null : "X" + id, "secret"],
        displayValue: (value) => String(value),
      }),
    );
    const host = document.createElement("div");
    document.body.append(host);
    const app = createApp(() => h(DataGridRowComparison, { rowIds: ids.value, detailFor, search: "", copyField: vi.fn() }));
    app.use(i18n).mount(host);
    try {
      expect(detailFor.mock.calls.length).toBeLessThan(10);
      expect(host.querySelectorAll("tbody tr")).toHaveLength(2);
      expect(host.querySelector("tbody tr")?.textContent).toContain("X4999");
      expect(host.querySelector("tbody tr:last-child")?.textContent).toContain("5000");
      expect(host.textContent).not.toContain("secret");
      host.querySelector<HTMLButtonElement>("[data-next-rows]")!.click();
      await nextTick();
      expect(host.textContent).not.toContain("X4999");
      expect(host.querySelector("tbody tr:last-child")?.textContent).toContain("5000");
      ids.value = [5, 4];
      await nextTick();
      expect(host.textContent).toContain("X4");
      expect(host.querySelectorAll("tbody tr:first-child td")).toHaveLength(2);
    } finally {
      app.unmount();
      host.remove();
    }
  });
});
