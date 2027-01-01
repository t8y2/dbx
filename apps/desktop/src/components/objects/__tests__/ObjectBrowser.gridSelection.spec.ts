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
      props: ["items"],
      setup(props: { items: unknown[] }, { slots }: { slots: { default: (args: unknown) => unknown[] } }) {
        return () =>
          h(
            "div",
            props.items.flatMap((item) => slots.default({ item, active: true })),
          );
      },
    },
  };
});

async function mount(mode: "grid" | "compact") {
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  const settings = useSettingsStore(pinia);
  settings.editorSettings.objectBrowserViewMode = mode;
  store.connections = [{ id: "mysql", name: "demo", db_type: "mysql", host: "localhost", port: 3306, username: "", password: "" }];
  store.connectedIds.add("mysql");
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  vi.spyOn(api, "listObjects").mockResolvedValue(["item_a", "item_b", "item_c"].map((name) => ({ name, object_type: "TABLE" })));
  vi.spyOn(api, "listObjectStatistics").mockResolvedValue([]);
  vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
  const database = ref("sales");
  const host = document.createElement("div");
  const style = document.createElement("style");
  style.textContent = ".object-browser-grid-wrapper { padding: 0px }";
  document.head.append(style);
  document.body.append(host);
  const app = createApp(() => h(TooltipProvider, null, () => h(ObjectBrowser, { connection: store.connections[0]!, database: database.value })));
  app.use(pinia).use(i18n).mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    style.remove();
    vi.restoreAllMocks();
  });
  await vi.waitFor(() => expect(host.querySelectorAll(".object-browser-grid-row > div[title]")).toHaveLength(3));
  const grid = host.querySelector<HTMLElement>(".object-browser-grid-wrapper")!;
  const cards = Array.from(grid.querySelectorAll<HTMLElement>(".object-browser-grid-row > div[title]"));
  vi.spyOn(grid, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 500, 300));
  cards.forEach((card, i) => vi.spyOn(card, "getBoundingClientRect").mockReturnValue(new DOMRect(20 + i * 120, 20, 100, 60)));
  function drag(from: number, to: number, target: HTMLElement = grid) {
    target.dispatchEvent(new MouseEvent("mousedown", { clientX: from, clientY: 10, button: 0, buttons: 1, bubbles: true }));
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: to, clientY: 70, buttons: 1 }));
  }
  function release(x: number) {
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: x, clientY: 70 }));
    grid.dispatchEvent(new KeyboardEvent("keydown", { key: "c", ctrlKey: true, bubbles: true }));
  }
  return { store, grid, cards, drag, release, database };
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
  drag(10, 250);
  release(250);
  database.value = "archive";
  await nextTick();
  grid.dispatchEvent(new KeyboardEvent("keydown", { key: "v", metaKey: true, bubbles: true }));
  expect(store.transferSource).toMatchObject({ connectionId: "mysql", database: "sales", tables: ["item_a", "item_b"], targetConnectionId: "mysql", targetDatabase: "archive" });
});
