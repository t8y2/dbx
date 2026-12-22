// @vitest-environment happy-dom
import { test, expect, vi } from "vitest";
import { createApp, h, ref, computed } from "vue";
import { RecycleScroller } from "vue-virtual-scroller";
import { createGridRowModel, type DisplayRowRef } from "../../apps/desktop/src/lib/dataGrid/gridDisplayRows";
import { useDataGridRows } from "../../apps/desktop/src/composables/useDataGridRows";

test("DOM recycling and canvas reads agree through edits, anchored insertion, undo, filtering and same-length reordering", async () => {
  const root = document.createElement("div");
  document.body.appendChild(root);
  const source = ref<number | number[]>(100000);
  const version = ref(0);
  const inserted = ref(false);
  const model = computed(() => createGridRowModel({ source: source.value, filter: "all", newRowCount: inserted.value ? 1 : 0, newRowMeta: inserted.value ? [{ token: 1, placement: { anchorId: 0, position: "above" } }] : [], statusAt: () => "clean" }));
  const project = vi.fn(({ id }: DisplayRowRef) => id + "@" + version.value);
  const { displayItemAt, domRowIds, domRowAt } = useDataGridRows(model, project);
  const app = createApp({ render: () => h(RecycleScroller, { items: domRowIds.value, itemSize: 30, buffer: 120, prerender: 4 }, { default: ({ item, index }: { item: number; index: number }) => domRowAt(index, item).map((text) => h("span", { key: item }, text)) }) });
  const checkFirst = async (expected: string) => {
    expect(displayItemAt(0)).toBe(expected);
    await vi.waitFor(() => expect(root.querySelector("span")?.textContent).toBe(expected));
  };
  try {
    app.mount(root);
    await checkFirst("0@0");
    const ids = domRowIds.value;
    version.value++;
    await checkFirst("0@1");
    expect(domRowIds.value).toBe(ids);
    expect(project.mock.calls.length).toBeLessThan(100);
    inserted.value = true;
    expect(domRowAt(0, 0)).toEqual([]);
    expect(displayItemAt(1)).toBe("0@1");
    expect(domRowIds.value.slice(0, 3)).toEqual([-1, 0, 1]);
    await checkFirst("-1@1");
    inserted.value = false;
    expect(domRowAt(0, -1)).toEqual([]);
    await checkFirst("0@1");
    source.value = [7, 9, 12];
    expect(domRowAt(0, 0)).toEqual([]);
    await checkFirst("7@1");
    source.value = [0, 2, 1];
    await checkFirst("0@1");
  } finally {
    app.unmount();
    root.remove();
  }
});
