// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import * as clipboard from "@/lib/common/clipboard";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import ObjectBrowser from "../ObjectBrowser.vue";

vi.mock("vue-virtual-scroller", async () => {
  const { h } = await import("vue");
  return {
    RecycleScroller: {
      props: ["items", "itemSize"],
      setup(props: { items: unknown[]; itemSize: number }, { slots }: { slots: { default: (args: unknown) => unknown[] } }) {
        return () =>
          h(
            "div",
            { "data-item-size": props.itemSize },
            props.items.flatMap((item) => slots.default({ item, active: true })),
          );
      },
    },
  };
});

const longTableName = "yearly_customer_order_fulfillment_summary";

async function mount(mode: "grid" | "compact") {
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  const settings = useSettingsStore(pinia);
  settings.editorSettings.objectBrowserViewMode = mode;
  store.connections = [{ id: "mysql", name: "demo", db_type: "mysql", host: "localhost", port: 3306, username: "", password: "" }];
  store.connectedIds.add("mysql");
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  vi.spyOn(api, "listObjects").mockResolvedValue([
    { name: "item_a", object_type: "TABLE" },
    { name: "item_b", object_type: "TABLE" },
    { name: "view_a", object_type: "VIEW" },
    { name: "view_b", object_type: "MATERIALIZED_VIEW" },
    { name: longTableName, object_type: "TABLE" },
  ]);
  vi.spyOn(api, "listObjectStatistics").mockResolvedValue([]);
  vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
  const database = ref("sales");
  const host = document.createElement("div");
  const style = document.createElement("style");
  style.textContent = ".object-browser-grid-wrapper { padding: 0px }";
  document.head.append(style);
  document.body.append(host);
  const app = createApp(() => h(TooltipProvider, null, () => h(ObjectBrowser, { connection: store.connections[0]!, database: database.value, initialObjectFilter: "all" })));
  app.use(pinia).use(i18n).mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    style.remove();
    vi.restoreAllMocks();
  });
  await vi.waitFor(() => expect(host.querySelectorAll("[data-object-card]")).toHaveLength(5));
  const grid = host.querySelector<HTMLElement>(".object-browser-grid-wrapper")!;
  const cards = Array.from(grid.querySelectorAll<HTMLElement>("[data-object-card]"));
  vi.spyOn(grid, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 640, 300));
  cards.forEach((card, i) => vi.spyOn(card, "getBoundingClientRect").mockReturnValue(new DOMRect(20 + i * 120, 20, 100, 60)));
  function drag(from: number, to: number, target: HTMLElement = grid) {
    target.dispatchEvent(new MouseEvent("mousedown", { clientX: from, clientY: 10, button: 0, buttons: 1, bubbles: true }));
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: to, clientY: 70, buttons: 1 }));
  }
  function release(x: number) {
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: x, clientY: 70 }));
    grid.dispatchEvent(new KeyboardEvent("keydown", { key: "c", ctrlKey: true, bubbles: true }));
  }
  async function search(query: string) {
    const input = host.querySelector<HTMLInputElement>("[data-object-search-input]")!;
    input.value = query;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
  }
  return { store, grid, cards, drag, release, database, search };
}

it.each(["grid", "compact"] as const)("copies just the tables inside a backwards drag in %s view", async (mode) => {
  const { store, drag, release } = await mount(mode);
  drag(250, 10);
  release(10);
  expect(store.treeClipboard).toMatchObject({
    kind: "table-copy",
    tables: [
      { database: "sales", tableName: "item_a" },
      { database: "sales", tableName: "item_b" },
    ],
  });
});

it.each(["grid", "compact"] as const)("preserves the selected table when only views remain in %s view", async (mode) => {
  const { store, grid, cards, drag, release, search } = await mount(mode);
  cards[0]!.dispatchEvent(new MouseEvent("click", { ctrlKey: true, bubbles: true }));
  await search("view_");
  expect(grid.querySelectorAll("[data-object-card]")).toHaveLength(2);
  expect(grid.querySelector("[data-grid-table-id]")).toBeNull();
  drag(10, 250);
  await nextTick();
  expect(grid.querySelector("[data-grid-selection-box]")).toBeNull();
  release(250);
  expect(store.treeClipboard).toMatchObject({ kind: "table-copy", tables: [{ database: "sales", tableName: "item_a" }] });
});

it("keeps the virtual row step in sync with wrapped names and restores single-line rows after filtering", async () => {
  const { grid, search } = await mount("grid");
  function expectRowLayout(height: number) {
    const scroller = grid.querySelector<HTMLElement>(".object-browser-grid-scroller")!;
    const rows = scroller.querySelectorAll<HTMLElement>(".object-browser-grid-row");
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.style.height).toBe(`${height}px`);
      expect(Number(scroller.dataset.itemSize)).toBe(height + parseFloat(row.style.columnGap));
    }
  }
  const longName = Array.from(grid.querySelectorAll<HTMLElement>("[data-object-table-focus]")).find((label) => label.textContent?.trim() === longTableName)!;
  expect(longName.classList).toContain("line-clamp-3");
  expect(longName.classList).toContain("break-all");
  expect(longName.classList).toContain("h-[54px]");
  expect(longName.classList).not.toContain("truncate");
  expectRowLayout(154);

  await search("item_");
  const shortNames = grid.querySelectorAll<HTMLElement>("[data-object-table-focus]");
  expect(shortNames).toHaveLength(2);
  for (const label of shortNames) {
    expect(label.classList).toContain("truncate");
    expect(label.classList).not.toContain("line-clamp-3");
  }
  expectRowLayout(118);

  await search("");
  expectRowLayout(154);
});

it.each(["blur", "Escape", "scroll", "switch", "card"] as const)("does not copy a cancelled grid drag after %s", async (reason) => {
  const { store, grid, drag, release, database, cards } = await mount("grid");
  drag(10, 250, reason === "card" ? cards[0] : grid);
  if (reason === "Escape") window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  if (reason === "blur") window.dispatchEvent(new Event("blur"));
  if (reason === "scroll") grid.dispatchEvent(new Event("scroll"));
  if (reason === "switch") database.value = "archive";
  await nextTick();
  expect(grid.querySelector("[data-grid-selection-box]")).toBeNull();
  release(250);
  expect(clipboard.copyToClipboard).not.toHaveBeenCalled();
  expect(store.treeClipboard).toBeNull();
});

it("passes only the two captured source names to the transfer dialog in a different database", async () => {
  const { store, grid, drag, release, database } = await mount("compact");
  drag(10, 490);
  release(490);
  database.value = "archive";
  await nextTick();
  grid.dispatchEvent(new KeyboardEvent("keydown", { key: "v", metaKey: true, bubbles: true }));
  expect(store.transferSource).toMatchObject({ connectionId: "mysql", database: "sales", tables: ["item_a", "item_b"], targetConnectionId: "mysql", targetDatabase: "archive" });
});
