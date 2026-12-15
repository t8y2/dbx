// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, reactive } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { QueryResult, QueryTab } from "@/types/database";

vi.mock("@/components/editor/QueryEditor.vue", () => ({ __esModule: true, default: { render: () => null } }));
vi.mock("@/components/transfer/QueryResultTransferDialog.vue", () => ({ __esModule: true, default: { render: () => null } }));
vi.mock("@/components/grid/DataGrid.vue", () => ({
  __esModule: true,
  default: defineComponent({
    setup(_, { expose }) {
      expose({
        defaultCopyPreferenceLabel: "CSV",
        tableInfoToolbarCapability: { visible: true, active: false, onTrigger: () => {} },
      });
      return () => h("div", { "data-test": "data-grid" });
    },
  }),
}));
vi.mock("@/lib/tabs/tabResultCache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tabs/tabResultCache")>()),
  writeTabResultSnapshot: vi.fn().mockResolvedValue(false),
}));

import ContentArea from "../ContentArea.vue";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";

const cleanups: Array<() => void> = [];
afterEach(async () => {
  vi.useRealTimers();
  await vi.dynamicImportSettled();
  cleanups.splice(0).forEach((cleanup) => cleanup());
  document.body.replaceChildren();
  window.localStorage?.clear();
});

async function mountResultSurface(initialFullscreen: boolean) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const results: QueryResult[] = [
    { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 2, sourceQualifier: "app", sourceName: "users", sourceLabel: "app.users", sourceStatement: "SELECT * FROM users" },
    { columns: ["id"], rows: [[2]], affected_rows: 0, execution_time_ms: 3, sourceQualifier: "app", sourceName: "orders", sourceLabel: "app.orders", sourceStatement: "SELECT * FROM orders" },
  ];
  const tab = reactive<QueryTab>({
    id: "query-fullscreen-tab",
    title: "Query 1",
    connectionId: "mysql-1",
    database: "app",
    mode: "query",
    sql: "SELECT * FROM users; SELECT * FROM orders;",
    isExecuting: false,
    results,
    result: results[0],
    activeResultIndex: 0,
  });
  useQueryStore().tabs.push(tab);

  const state = reactive({
    view: "result" as "result" | "messages",
    fullscreen: initialFullscreen,
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp(
    defineComponent({
      setup: () => () =>
        h(ContentArea, {
          activeTab: tab,
          hasExecutableSql: true,
          activeOutputView: state.view,
          formatSqlRequest: null,
          compressSqlRequest: null,
          keywordCaseRequest: null,
          blockDangerousRedisCommands: false,
          resultOnly: true,
          resultFullscreen: state.fullscreen,
          "onUpdate:activeOutputView": (_tabId: string, view: string) => {
            state.view = view as typeof state.view;
          },
        }),
    }),
  );
  app.use(pinia);
  app.use(
    createI18n({
      legacy: false,
      locale: "en",
      messages: {
        en: {
          editor: {
            fullscreenResultsPane: "Fullscreen results",
            exitFullscreenResultsPane: "Exit fullscreen results",
            hideResultsPane: "Hide results",
          },
          tabs: {
            resultN: "Result {n}",
            resultSets: "Result sets",
            allResults: "All results ({count})",
            batchResultActions: "Batch actions",
          },
        },
      },
      missingWarn: false,
      fallbackWarn: false,
    }),
  );
  app.mount(host);
  cleanups.push(() => app.unmount());
  await nextTick();
  await nextTick();
  return { host, state, tab };
}

it("can hide and restore the DDL toolbar button without replacing result tabs", async () => {
  const { host } = await mountResultSurface(false);
  const settings = useSettingsStore();
  await vi.waitFor(() => expect(host.querySelector("[data-query-result-ddl]")).not.toBeNull());
  const tabs = host.querySelectorAll("[data-result-run-tab]").length;
  settings.updateEditorSettings({ showQueryResultDdlButton: false });
  await nextTick();
  expect(host.querySelector("[data-query-result-ddl]")).toBeNull();
  expect(host.querySelectorAll("[data-result-run-tab]")).toHaveLength(tabs);
  settings.updateEditorSettings({ showQueryResultDdlButton: true });
  await nextTick();
  expect(host.querySelector("[data-query-result-ddl]")).not.toBeNull();
});

it("remeasures the result toolbar when the DDL button toggles at a fixed width", async () => {
  const toolbarSelector = ".h-10.overflow-hidden";
  const ddlButtonSelector = "[data-query-result-ddl]";
  const copyButtonSelector = 'button[aria-label$=" · CSV"]';
  const copyLabelSelector = `${copyButtonSelector} span`;
  const toolbarWidth = 320;

  // happy-dom has no layout, so simulate the full toolbar overflowing only when both controls are shown.
  const clientWidth = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.matches(toolbarSelector) ? toolbarWidth : 0;
  });
  const scrollWidth = vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
    if (!this.matches(toolbarSelector)) return 0;
    return this.querySelector(ddlButtonSelector) && this.querySelector(copyLabelSelector) ? toolbarWidth + 20 : toolbarWidth;
  });
  cleanups.push(() => {
    clientWidth.mockRestore();
    scrollWidth.mockRestore();
  });

  const { host } = await mountResultSurface(false);
  const settings = useSettingsStore();
  await vi.waitFor(() => {
    expect(host.querySelector(ddlButtonSelector)).not.toBeNull();
    expect(host.querySelector(copyButtonSelector)).not.toBeNull();
    expect(host.querySelector(copyLabelSelector)).toBeNull();
  });

  settings.updateEditorSettings({ showQueryResultDdlButton: false });
  await vi.waitFor(() => {
    expect(host.querySelector(ddlButtonSelector)).toBeNull();
    expect(host.querySelector(copyLabelSelector)?.textContent).toBe("CSV");
  });

  settings.updateEditorSettings({ showQueryResultDdlButton: true });
  await vi.waitFor(() => {
    expect(host.querySelector(ddlButtonSelector)).not.toBeNull();
    expect(host.querySelector(copyLabelSelector)).toBeNull();
  });
});

function mockTabAndTooltipRects(buttons: HTMLButtonElement[], buttonTop: number) {
  return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const buttonIndex = buttons.indexOf(this as HTMLButtonElement);
    if (buttonIndex >= 0) {
      const left = 60 + buttonIndex * 110;
      return { left, right: left + 100, top: buttonTop, bottom: buttonTop + 24, width: 100, height: 24 } as DOMRect;
    }
    if (this.getAttribute("role") === "tooltip") {
      const top = Number.parseFloat(this.style.top || "0");
      const left = Number.parseFloat(this.style.left || "0");
      const width = 120;
      const height = 28;
      const surfaceTop = this.className.includes("translate-y-full") ? top - height : top;
      const surfaceLeft = this.className.includes("translate-x-1/2") ? left - width / 2 : left;
      return { left: surfaceLeft, right: surfaceLeft + width, top: surfaceTop, bottom: surfaceTop + height, width, height } as DOMRect;
    }
    return { left: 0, right: 1200, top: 0, bottom: 800, width: 1200, height: 800 } as DOMRect;
  });
}

describe("ContentArea fullscreen result-set tab tooltips (#15645)", () => {
  it("opens table-name tooltips below result tabs in fullscreen without blocking tab switching", async () => {
    vi.useFakeTimers();
    const { host, tab } = await mountResultSurface(true);
    const buttons = [...host.querySelectorAll<HTMLButtonElement>(".result-set-scroll button")];
    expect(buttons).toHaveLength(2);

    const rectSpy = mockTabAndTooltipRects(buttons, 8);
    try {
      vi.spyOn(buttons[1]!, "matches").mockImplementation((selector) => selector === ":hover");
      buttons[1]!.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      await vi.runAllTimersAsync();
      await nextTick();

      const tooltip = document.querySelector<HTMLElement>("[role=tooltip]");
      expect(tooltip).toBeTruthy();
      expect(tooltip!.textContent).toBe("app.orders");
      // Rendered directly below the fullscreen top tab bar (32 + 8) and non-blocking.
      expect(tooltip!.style.top).toBe("40px");
      expect(tooltip!.className).not.toContain("translate-y-full");
      expect(tooltip!.classList.contains("pointer-events-none")).toBe(true);
      expect(tooltip!.querySelector("[aria-hidden=true]")!.className).toContain("-top-1.25");

      // Clicking the hovered tab dismisses the tooltip and switches to the second result.
      buttons[1]!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      buttons[1]!.click();
      await nextTick();
      expect(document.querySelector("[role=tooltip]")).toBeNull();
      expect(tab.activeResultIndex).toBe(1);

      // Switching back to the first result works cleanly as well.
      buttons[0]!.click();
      await nextTick();
      expect(tab.activeResultIndex).toBe(0);
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("keeps tooltips above result tabs in split mode and switches to bottom when entering fullscreen", async () => {
    vi.useFakeTimers();
    const { host, state } = await mountResultSurface(false);
    const buttons = [...host.querySelectorAll<HTMLButtonElement>(".result-set-scroll button")];
    expect(buttons).toHaveLength(2);

    let buttonTop = 320;
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const buttonIndex = buttons.indexOf(this as HTMLButtonElement);
      if (buttonIndex >= 0) {
        const left = 60 + buttonIndex * 110;
        return { left, right: left + 100, top: buttonTop, bottom: buttonTop + 24, width: 100, height: 24 } as DOMRect;
      }
      if (this.getAttribute("role") === "tooltip") {
        const top = Number.parseFloat(this.style.top || "0");
        const left = Number.parseFloat(this.style.left || "0");
        const width = 120;
        const height = 28;
        const surfaceTop = this.className.includes("translate-y-full") ? top - height : top;
        const surfaceLeft = this.className.includes("translate-x-1/2") ? left - width / 2 : left;
        return { left: surfaceLeft, right: surfaceLeft + width, top: surfaceTop, bottom: surfaceTop + height, width, height } as DOMRect;
      }
      return { left: 0, right: 1200, top: 0, bottom: 800, width: 1200, height: 800 } as DOMRect;
    });

    try {
      vi.spyOn(buttons[1]!, "matches").mockImplementation((selector) => selector === ":hover");
      buttons[1]!.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      await vi.runAllTimersAsync();
      await nextTick();

      let tooltip = document.querySelector<HTMLElement>("[role=tooltip]");
      expect(tooltip).toBeTruthy();
      expect(tooltip!.style.top).toBe("312px");
      expect(tooltip!.className).toContain("translate-y-full");

      // Enter fullscreen (e.g. tab bar moves to y=36 beneath a production strip):
      // tooltip immediately repositions below the tab (36 + 24 + 8 = 68px).
      buttonTop = 36;
      state.fullscreen = true;
      await nextTick();
      await nextTick();

      tooltip = document.querySelector<HTMLElement>("[role=tooltip]");
      expect(tooltip).toBeTruthy();
      expect(tooltip!.style.top).toBe("68px");
      expect(tooltip!.className).not.toContain("translate-y-full");
      expect(tooltip!.classList.contains("pointer-events-none")).toBe(true);
    } finally {
      rectSpy.mockRestore();
    }
  });
});
