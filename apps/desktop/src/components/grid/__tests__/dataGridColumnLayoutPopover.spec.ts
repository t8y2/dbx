// @vitest-environment happy-dom

import { createApp, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { DataGridColumnLayoutOption } from "@/composables/useDataGridColumnLayout";
import type { DataGridColumnLayoutHandle } from "../dataGridColumnLayoutPopover";
import { DATA_GRID_COLUMN_LAYOUT_ROW_HEIGHT, DATA_GRID_COLUMN_LAYOUT_VIEWPORT_HEIGHT, dataGridColumnLayoutDropTarget, dataGridColumnLayoutVirtualWindow } from "../dataGridColumnLayoutPopover";

vi.mock("@/components/ui/popover", async () => {
  const { defineComponent, h, onMounted } = await import("vue");
  const passthrough = defineComponent({
    setup(_props, { slots }) {
      return () => h("div", slots.default?.());
    },
  });
  const popover = defineComponent({
    props: { open: Boolean },
    emits: ["update:open"],
    setup(_props, { emit, slots }) {
      onMounted(() => emit("update:open", true));
      return () => h("div", { "data-test-popover-root": "" }, [h("button", { class: "test-close-popover", onClick: () => emit("update:open", false) }), slots.default?.()]);
    },
  });
  return { Popover: popover, PopoverContent: passthrough, PopoverTrigger: passthrough };
});

vi.mock("@/components/ui/button", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    Button: defineComponent({
      inheritAttrs: false,
      setup(_props, { attrs, slots }) {
        return () => h("button", attrs, slots.default?.());
      },
    }),
  };
});

import DataGridColumnLayoutPopover from "../DataGridColumnLayoutPopover.vue";

const mountedApps: Array<{ app: App; host: HTMLElement }> = [];

function columnLayoutOptions(itemCount: number, hiddenIndexes: readonly number[] = []): DataGridColumnLayoutOption[] {
  const hidden = new Set(hiddenIndexes);
  return Array.from({ length: itemCount }, (_, index) => ({
    key: `column-${index}`,
    column: `column_${index}`,
    name: `column_${index}`,
    index,
    visible: !hidden.has(index),
    displayPosition: index,
  }));
}

function createGrid(itemCount: number, optionsOverride: Partial<DataGridColumnLayoutHandle> = {}, hiddenIndexes: readonly number[] = []) {
  const options = columnLayoutOptions(itemCount, hiddenIndexes);
  const toggleColumnVisibility = vi.fn();
  const moveDisplayableColumn = vi.fn();
  const autoFitAllColumns = vi.fn();
  const resetColumnWidths = vi.fn();
  const hideColumns = vi.fn();
  const showColumns = vi.fn();
  const invertColumnVisibility = vi.fn();
  const grid: DataGridColumnLayoutHandle = {
    visibleColumnCount: itemCount - hiddenIndexes.length,
    displayableColumnCount: itemCount,
    hiddenColumnCount: hiddenIndexes.length,
    orderedColumnLayoutOptions: options,
    filteredColumnLayoutOptions: (search) => {
      const normalizedSearch = search.trim().toLowerCase();
      return normalizedSearch ? options.filter((option) => option.column.toLowerCase().includes(normalizedSearch)) : options;
    },
    toggleColumnVisibility,
    hideColumns,
    showColumns,
    showAllColumns: vi.fn(),
    invertColumnVisibility,
    hasCustomColumnOrder: false,
    moveDisplayableColumn,
    resetColumnOrder: vi.fn(),
    autoFitAllColumns,
    resetColumnWidths,
    hasUserSizedColumns: true,
    ...optionsOverride,
  };
  return { grid, moveDisplayableColumn, toggleColumnVisibility, autoFitAllColumns, resetColumnWidths, hideColumns, showColumns, invertColumnVisibility };
}

// https://github.com/t8y2/dbx/issues/9813
describe("column layout popover auto fit", () => {
  it("applies a valid pixel width only to visible search matches", async () => {
    const setColumnWidths = vi.fn();
    const gridState = createGrid(4, { setColumnWidths }, [1]);
    const { host } = await mountPopover(4, [1], gridState);
    const search = host.querySelector<HTMLInputElement>('input[placeholder="Search columns..."]')!;
    search.value = "column_";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    const width = host.querySelector<HTMLInputElement>("[data-column-explicit-width]")!;
    const form = width.closest("form")!;
    const submit = () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    for (const input of ["", "59", "84.5", "1201"]) {
      width.value = input;
      width.dispatchEvent(new Event("input", { bubbles: true }));
      await nextTick();
      expect(form.querySelector("button")?.disabled).toBe(true);
      submit();
    }
    expect(setColumnWidths).not.toHaveBeenCalled();
    search.value = "column_2";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    width.value = "96";
    width.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    submit();
    expect(setColumnWidths).toHaveBeenCalledWith([2], 96);
    search.value = "column_";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    submit();
    expect(setColumnWidths).toHaveBeenLastCalledWith([0, 2, 3], 96);
  });

  it("offers an auto fit action that fits every visible column", async () => {
    const { host, autoFitAllColumns } = await mountPopover(3);

    expect(host.textContent).toContain("Column Width");
    const autoFitButton = host.querySelector<HTMLButtonElement>("[data-column-auto-fit-all]")!;
    expect(autoFitButton).not.toBeNull();
    expect(autoFitButton.textContent?.trim()).toBe("Fit columns to content");

    autoFitButton.click();
    expect(autoFitAllColumns).toHaveBeenCalledTimes(1);
  });

  it("hides the auto fit action for grids that cannot resize columns", async () => {
    const gridState = createGrid(2);
    delete (gridState.grid as { autoFitAllColumns?: unknown }).autoFitAllColumns;
    const host = document.createElement("div");
    document.body.append(host);
    const app = createApp(DataGridColumnLayoutPopover, { grid: gridState.grid });
    app.use(i18n);
    app.mount(host);
    mountedApps.push({ app, host });
    await nextTick();
    await nextTick();

    expect(host.querySelector("[data-column-auto-fit-all]")).toBeNull();
  });

  it("offers a clear remembered column widths action that clears user-sized columns", async () => {
    const { host, resetColumnWidths } = await mountPopover(3);

    const resetButton = host.querySelector<HTMLButtonElement>("[data-column-reset-widths]")!;
    expect(resetButton).not.toBeNull();
    expect(resetButton.textContent?.trim()).toBe("Clear remembered column widths");
    expect(resetButton.disabled).toBe(false);

    resetButton.click();
    expect(resetColumnWidths).toHaveBeenCalledTimes(1);
  });

  it("disables clear remembered column widths button when hasUserSizedColumns is false", async () => {
    const gridState = createGrid(3, { hasUserSizedColumns: false });
    const host = document.createElement("div");
    document.body.append(host);
    const app = createApp(DataGridColumnLayoutPopover, { grid: gridState.grid });
    app.use(i18n);
    app.mount(host);
    mountedApps.push({ app, host });
    await nextTick();
    await nextTick();

    const resetButton = host.querySelector<HTMLButtonElement>("[data-column-reset-widths]")!;
    expect(resetButton).not.toBeNull();
    expect(resetButton.disabled).toBe(true);
  });
});

async function mountPopover(itemCount = 4, hiddenIndexes: readonly number[] = [], gridState = createGrid(itemCount, {}, hiddenIndexes)) {
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(DataGridColumnLayoutPopover, { grid: gridState.grid });
  app.use(i18n);
  app.mount(host);
  mountedApps.push({ app, host });
  await nextTick();
  await nextTick();
  return { ...gridState, host, app };
}

it("keeps comments off the column label and does not toggle visibility from the comment button", async () => {
  const gridState = createGrid(2);
  const options = gridState.grid.orderedColumnLayoutOptions;
  options[0].column = "account_preferences_email_notification_frequency";
  const commentText = "The cadence for email notifications";
  options[0].comment = commentText;
  const { host, toggleColumnVisibility } = await mountPopover(2, [], gridState);

  const row = host.querySelector("[data-column-layout-row]")!;
  const toggle = row.querySelector<HTMLButtonElement>("[data-column-visibility-toggle]")!;
  expect(toggle.textContent?.trim()).toBe(options[0].column);
  expect(toggle.querySelector("[title]")?.getAttribute("title")).toBe(options[0].column);
  expect(row.textContent).not.toContain(commentText);
  const comment = row.querySelector<HTMLButtonElement>('button[aria-label^="Comment:"]')!;
  expect(comment.getAttribute("aria-label")).toBe(`Comment: ${commentText}`);
  comment.click();
  expect(toggleColumnVisibility).not.toHaveBeenCalled();
  toggle.click();
  expect(toggleColumnVisibility).toHaveBeenCalledWith(0);
});

function configureList(host: HTMLElement, itemCount: number) {
  const list = host.querySelector<HTMLElement>("[data-column-layout-list]")!;
  Object.defineProperties(list, {
    clientHeight: { configurable: true, value: 288 },
    scrollHeight: { configurable: true, value: itemCount * DATA_GRID_COLUMN_LAYOUT_ROW_HEIGHT },
  });
  list.getBoundingClientRect = () => ({
    left: 0,
    right: 288,
    top: 0,
    bottom: 288,
    width: 288,
    height: 288,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  return list;
}

function dispatchPointer(target: EventTarget, type: string, options: { pointerId?: number; clientX?: number; clientY: number }) {
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      button: 0,
      pointerId: options.pointerId ?? 1,
      clientX: options.clientX ?? 20,
      clientY: options.clientY,
    }),
  );
}

beforeEach(() => {
  i18n.global.locale.value = "en";
});

afterEach(() => {
  for (const { app, host } of mountedApps.splice(0)) {
    app.unmount();
    host.remove();
  }
  document.body.innerHTML = "";
  document.body.style.userSelect = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("data grid column layout popover", () => {
  it("is available from the query result toolbar and keeps a labelled compact trigger", async () => {
    const gridState = createGrid(4);
    const host = document.createElement("div");
    document.body.append(host);
    const app = createApp(DataGridColumnLayoutPopover, { grid: gridState.grid, compact: true });
    app.use(i18n);
    app.mount(host);
    mountedApps.push({ app, host });
    await nextTick();

    const trigger = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.getAttribute("aria-label") === i18n.global.t("grid.columnVisibility"));
    expect(trigger?.className).toContain("w-6");
    expect(trigger?.textContent?.trim()).toBe("");
  });

  it("renders only the visible field window plus a bounded buffer", () => {
    const window = dataGridColumnLayoutVirtualWindow({
      itemCount: 500,
      scrollTop: 1400,
      viewportHeight: 280,
    });

    expect(window).toEqual({
      start: 44,
      end: 66,
      offsetTop: 44 * DATA_GRID_COLUMN_LAYOUT_ROW_HEIGHT,
      totalHeight: 500 * DATA_GRID_COLUMN_LAYOUT_ROW_HEIGHT,
    });
  });

  it("clamps the virtual field window at the list boundaries", () => {
    expect(dataGridColumnLayoutVirtualWindow({ itemCount: 4, scrollTop: 9999 })).toMatchObject({
      start: 0,
      end: 4,
      totalHeight: 4 * DATA_GRID_COLUMN_LAYOUT_ROW_HEIGHT,
    });
  });

  it("maps row halves to symmetric insertion positions", () => {
    expect(dataGridColumnLayoutDropTarget({ clientY: 2, listTop: 0, scrollTop: 0, itemCount: 4, fromDisplayPosition: 2 })).toEqual({
      insertionIndex: 0,
      toDisplayPosition: 0,
    });
    expect(dataGridColumnLayoutDropTarget({ clientY: 50, listTop: 0, scrollTop: 0, itemCount: 4, fromDisplayPosition: 0 })).toEqual({
      insertionIndex: 2,
      toDisplayPosition: 1,
    });
  });

  it("separates the drag handle from the visibility toggle", async () => {
    const { host, toggleColumnVisibility } = await mountPopover(3);
    const handles = host.querySelectorAll<HTMLButtonElement>("[data-column-drag-handle]");
    const visibilityToggles = host.querySelectorAll<HTMLButtonElement>("[data-column-visibility-toggle]");
    const rows = host.querySelectorAll<HTMLElement>("[data-column-layout-row]");

    expect(handles[0]?.className).toContain("cursor-move");
    expect(rows[0]?.className).not.toContain("cursor-grab");
    handles[1]?.click();
    expect(toggleColumnVisibility).not.toHaveBeenCalled();

    visibilityToggles[1]?.click();
    expect(toggleColumnVisibility).toHaveBeenCalledOnce();
    expect(toggleColumnVisibility).toHaveBeenCalledWith(1);
  });

  it("starts after five pixels, shows an insertion line, and commits once without toggling visibility", async () => {
    const { host, moveDisplayableColumn, toggleColumnVisibility } = await mountPopover(4);
    configureList(host, 4);
    const handle = host.querySelector<HTMLButtonElement>("[data-column-drag-handle]")!;

    dispatchPointer(handle, "pointerdown", { clientY: 14 });
    dispatchPointer(window, "pointermove", { clientY: 18 });
    await nextTick();
    expect(host.querySelector("[data-column-drop-indicator]")).toBeNull();
    expect(document.body.querySelector("[data-column-drag-preview]")).toBeNull();

    dispatchPointer(window, "pointermove", { clientY: 50 });
    await nextTick();
    const dragPreview = document.body.querySelector<HTMLElement>("[data-column-drag-preview]")!;
    const initialPreviewTransform = dragPreview.style.transform;
    expect(host.querySelector<HTMLElement>("[data-column-drop-indicator]")?.style.top).toBe(`${2 * DATA_GRID_COLUMN_LAYOUT_ROW_HEIGHT}px`);
    expect(dragPreview.textContent).toContain("column_0");
    expect(initialPreviewTransform).toBe("translate3d(0px, 36px, 0)");
    expect(host.querySelector<HTMLElement>('[data-display-position="1"]')?.style.transform).toBe(`translateY(-${DATA_GRID_COLUMN_LAYOUT_ROW_HEIGHT}px)`);
    expect(document.body.style.userSelect).toBe("none");

    dispatchPointer(window, "pointermove", { clientX: 36, clientY: 52 });
    await nextTick();
    expect(dragPreview.style.transform).not.toBe(initialPreviewTransform);
    expect(dragPreview.style.transform).toBe("translate3d(16px, 38px, 0)");

    dispatchPointer(window, "pointerup", { clientX: 36, clientY: 52 });
    dispatchPointer(window, "pointerup", { clientX: 36, clientY: 52 });
    await nextTick();
    expect(moveDisplayableColumn).toHaveBeenCalledOnce();
    expect(moveDisplayableColumn).toHaveBeenCalledWith(0, 1);
    expect(toggleColumnVisibility).not.toHaveBeenCalled();
    expect(document.body.querySelector("[data-column-drag-preview]")).toBeNull();
    expect(document.body.style.userSelect).toBe("");
  });

  it("cancels without committing and disables handles while searching", async () => {
    const { host, moveDisplayableColumn } = await mountPopover(4);
    configureList(host, 4);
    const handle = host.querySelector<HTMLButtonElement>("[data-column-drag-handle]")!;

    dispatchPointer(handle, "pointerdown", { clientY: 14 });
    dispatchPointer(window, "pointermove", { clientY: 50 });
    dispatchPointer(window, "pointercancel", { clientY: 50 });
    dispatchPointer(window, "pointerup", { clientY: 50 });
    expect(moveDisplayableColumn).not.toHaveBeenCalled();

    const search = host.querySelector<HTMLInputElement>("input")!;
    search.value = "column_1";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    const filteredHandle = host.querySelector<HTMLButtonElement>("[data-column-drag-handle]")!;
    expect(filteredHandle.disabled).toBe(true);
    dispatchPointer(filteredHandle, "pointerdown", { clientY: 14 });
    dispatchPointer(window, "pointermove", { clientY: 50 });
    dispatchPointer(window, "pointerup", { clientY: 50 });
    expect(moveDisplayableColumn).not.toHaveBeenCalled();
  });

  it("clears active drag state when the popover closes", async () => {
    const { host, moveDisplayableColumn } = await mountPopover(4);
    configureList(host, 4);
    const handle = host.querySelector<HTMLButtonElement>("[data-column-drag-handle]")!;

    dispatchPointer(handle, "pointerdown", { clientY: 14 });
    dispatchPointer(window, "pointermove", { clientY: 50 });
    await nextTick();
    expect(host.querySelector("[data-column-drop-indicator]")).not.toBeNull();

    host.querySelector<HTMLButtonElement>(".test-close-popover")?.click();
    await nextTick();
    expect(host.querySelector("[data-column-drop-indicator]")).toBeNull();
    expect(document.body.querySelector("[data-column-drag-preview]")).toBeNull();
    dispatchPointer(window, "pointerup", { clientY: 50 });
    expect(moveDisplayableColumn).not.toHaveBeenCalled();
  });

  it("cancels active dragging on Escape and window blur", async () => {
    const { host, moveDisplayableColumn } = await mountPopover(4);
    configureList(host, 4);
    const handle = host.querySelector<HTMLButtonElement>("[data-column-drag-handle]")!;

    dispatchPointer(handle, "pointerdown", { pointerId: 3, clientY: 14 });
    dispatchPointer(window, "pointermove", { pointerId: 3, clientY: 50 });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    dispatchPointer(window, "pointerup", { pointerId: 3, clientY: 50 });

    dispatchPointer(handle, "pointerdown", { pointerId: 4, clientY: 14 });
    dispatchPointer(window, "pointermove", { pointerId: 4, clientY: 50 });
    window.dispatchEvent(new Event("blur"));
    dispatchPointer(window, "pointerup", { pointerId: 4, clientY: 50 });

    expect(moveDisplayableColumn).not.toHaveBeenCalled();
    expect(host.querySelector("[data-column-drop-indicator]")).toBeNull();
    expect(document.body.querySelector("[data-column-drag-preview]")).toBeNull();
    expect(document.body.style.userSelect).toBe("");
  });

  it("auto-scrolls virtualized fields and commits beyond the initial viewport", async () => {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn((callback: FrameRequestCallback) => {
        const frameId = nextFrameId++;
        frames.set(frameId, callback);
        return frameId;
      }),
    );
    vi.stubGlobal(
      "cancelAnimationFrame",
      vi.fn((frameId: number) => frames.delete(frameId)),
    );
    const { host, moveDisplayableColumn } = await mountPopover(120);
    const list = configureList(host, 120);
    const handle = host.querySelector<HTMLButtonElement>("[data-column-drag-handle]")!;

    dispatchPointer(handle, "pointerdown", { pointerId: 7, clientY: 14 });
    dispatchPointer(window, "pointermove", { pointerId: 7, clientY: 286 });
    for (let frameIndex = 0; frameIndex < 30; frameIndex += 1) {
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((callback) => callback(frameIndex));
    }
    await nextTick();

    expect(list.scrollTop).toBeGreaterThan(DATA_GRID_COLUMN_LAYOUT_VIEWPORT_HEIGHT);
    expect(host.querySelector('[data-display-position="0"]')).toBeNull();
    expect(document.body.querySelector("[data-column-drag-preview]")?.textContent).toContain("column_0");
    dispatchPointer(window, "pointerup", { pointerId: 7, clientY: 286 });
    expect(moveDisplayableColumn).toHaveBeenCalledOnce();
    expect(moveDisplayableColumn.mock.calls[0]?.[1]).toBeGreaterThan(10);
  });
});

async function setColumnSearch(host: HTMLElement, value: string) {
  const search = host.querySelector<HTMLInputElement>("input")!;
  search.value = value;
  search.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
}

// https://github.com/t8y2/dbx/issues/16087
describe("search-scoped column batch actions", () => {
  it("inverts only the fields matching the search", async () => {
    const { host, invertColumnVisibility } = await mountPopover(4);
    await setColumnSearch(host, "column_1");

    host.querySelector<HTMLButtonElement>("[data-column-invert]")!.click();
    expect(invertColumnVisibility).toHaveBeenCalledOnce();
    expect(invertColumnVisibility).toHaveBeenCalledWith([1]);
  });

  it("keeps the global invert when no search is active", async () => {
    const { host, invertColumnVisibility } = await mountPopover(4);

    host.querySelector<HTMLButtonElement>("[data-column-invert]")!.click();
    expect(invertColumnVisibility).toHaveBeenCalledOnce();
    expect(invertColumnVisibility).toHaveBeenCalledWith();
  });

  it("select-all shows every matched field when some are hidden", async () => {
    const { host, showColumns, hideColumns } = await mountPopover(4, [1, 2]);
    await setColumnSearch(host, "column_");

    host.querySelector<HTMLButtonElement>("[data-column-select-all]")!.click();
    expect(showColumns).toHaveBeenCalledOnce();
    expect(showColumns).toHaveBeenCalledWith([0, 1, 2, 3]);
    expect(hideColumns).not.toHaveBeenCalled();
  });

  it("select-all hides every matched field when all are visible", async () => {
    const { host, showColumns, hideColumns } = await mountPopover(4);
    await setColumnSearch(host, "column_");

    host.querySelector<HTMLButtonElement>("[data-column-select-all]")!.click();
    expect(hideColumns).toHaveBeenCalledOnce();
    expect(hideColumns).toHaveBeenCalledWith([0, 1, 2, 3]);
    expect(showColumns).not.toHaveBeenCalled();
  });

  it("uses the full matched set for virtualized field lists", async () => {
    const { host, hideColumns } = await mountPopover(120);
    await setColumnSearch(host, "column_1");

    const selectAll = host.querySelector<HTMLButtonElement>("[data-column-select-all]")!;
    expect(selectAll.textContent).toContain("31/31");
    selectAll.click();

    const indexes = hideColumns.mock.calls[0]?.[0] as number[];
    expect(indexes).toHaveLength(31); // column_1, column_10..19, column_100..119
    expect(indexes).toContain(119);
  });

  it("disables the batch actions when the search matches nothing", async () => {
    const { host } = await mountPopover(4);
    await setColumnSearch(host, "zzz");

    expect(host.querySelector<HTMLButtonElement>("[data-column-select-all]")!.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>("[data-column-invert]")!.disabled).toBe(true);
  });

  it("disables the batch actions when the only visible column is the sole match", async () => {
    const { host } = await mountPopover(3, [0, 1]);
    await setColumnSearch(host, "column_2");

    expect(host.querySelector<HTMLButtonElement>("[data-column-select-all]")!.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>("[data-column-invert]")!.disabled).toBe(true);
  });

  it("marks a partially selected match set as mixed", async () => {
    const { host } = await mountPopover(4, [2]);
    await setColumnSearch(host, "column_");

    const selectAll = host.querySelector<HTMLButtonElement>("[data-column-select-all]")!;
    expect(selectAll.getAttribute("aria-pressed")).toBe("mixed");
    expect(selectAll.textContent).toContain("3/4");
  });
});
