// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, vi } from "vitest";
import i18n from "@/i18n";
import DataGridColumnConditions, { type ColumnCondition } from "./DataGridColumnConditions.vue";

it("shows all values, routes row actions to the original source and reorders by keyboard", async () => {
  const host = document.createElement("div");
  const rows: ColumnCondition[] = [
    { columnName: "city", columnIndex: 0, mode: "server", labels: ["Beijing", "Xiamen", "Shanghai", "Nanjing"], paused: false },
    { columnName: "city", columnIndex: 0, mode: "local", labels: ["Boston"], paused: false },
  ];
  const onToggle = vi.fn(),
    onEdit = vi.fn(),
    onRemove = vi.fn();
  const locked = ref(false),
    compact = ref(false);
  const app = createApp({ render: () => h(DataGridColumnConditions, { rows, compact: compact.value, serverLocked: locked.value, onToggle, onEdit, onRemove }) });
  app.use(i18n).mount(host);
  try {
    const row = () => host.querySelector<HTMLElement>("[data-column]")!;
    expect(row().querySelector("summary")?.textContent).not.toContain("Nanjing");
    expect(row().querySelector("details")?.textContent).toContain("Nanjing");
    row()
      .querySelector("input")!
      .dispatchEvent(new Event("change", { bubbles: true }));
    expect(onToggle).toHaveBeenCalledWith(rows[0]);
    locked.value = true;
    await nextTick();
    expect(row().querySelector("input")!.disabled).toBe(true);
    row()
      .querySelector("button")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await nextTick();
    expect(row().textContent).toContain("Boston");
    row().querySelectorAll("button")[1].click();
    expect(onEdit).toHaveBeenCalledWith(rows[1]);
    compact.value = true;
    await nextTick();
    row().querySelectorAll("button")[1].click();
    expect(onRemove).toHaveBeenCalledWith(rows[1]);
  } finally {
    app.unmount();
  }
});

it("uses the selection count without computing all local labels until the panel opens", async () => {
  const host = document.createElement("div");
  const compact = ref(true);
  const labels = vi.fn(() => ["A", "B", "C", "D"]);
  const rows: ColumnCondition[] = [
    {
      columnName: "city",
      columnIndex: 0,
      mode: "local",
      count: 4,
      paused: false,
      get labels() {
        return labels();
      },
    },
  ];
  const app = createApp(() => h(DataGridColumnConditions, { rows, compact: compact.value }));
  app.use(i18n).mount(host);
  try {
    expect(host.textContent).toContain("city IN (4)");
    expect(labels).not.toHaveBeenCalled();
    compact.value = false;
    await nextTick();
    expect(host.querySelector("details")?.textContent).toContain("D");
  } finally {
    app.unmount();
  }
});
