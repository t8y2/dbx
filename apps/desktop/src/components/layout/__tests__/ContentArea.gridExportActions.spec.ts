// @vitest-environment happy-dom

import { createPinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, reactive, type App } from "vue";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { ConnectionConfig, QueryTab } from "@/types/database";
import ContentArea from "../ContentArea.vue";

vi.mock("@/components/editor/QueryEditor.vue", () => ({ default: { render: () => null } }));
vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  loadOpenTabsState: vi.fn(async () => null),
  saveOpenTabsState: vi.fn(async () => undefined),
  listPlugins: vi.fn(async () => []),
}));

const connection: ConnectionConfig = { id: "pg", name: "Postgres", db_type: "postgres", host: "localhost", port: 5432, username: "", password: "" };
const mounted: Array<{ app: App; host: HTMLElement }> = [];
const exportSelector = 'button[aria-label="Export"]';
const loadAllSelector = 'button[aria-label="Load all and go to the last row"]';

afterEach(() => {
  for (const { app, host } of mounted.splice(0)) {
    app.unmount();
    host.remove();
  }
  localStorage.clear();
});

async function mountGrid(mode: "data" | "query") {
  await import("@/components/grid/DataGrid.vue");
  const pinia = createPinia();
  const connections = useConnectionStore(pinia);
  connections.connections = [connection];
  const store = useQueryStore(pinia);
  const settings = useSettingsStore(pinia);
  settings.updateEditorSettings({ dataGridRenderMode: "canvas" });
  const sql = "SELECT id FROM orders";
  const tab = reactive<QueryTab>({
    id: "orders",
    title: "orders",
    connectionId: connection.id,
    database: "app",
    mode,
    sql,
    isExecuting: false,
    result: { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, has_more: true },
    resultPageSql: sql,
    resultPageLimit: 1,
  });
  store.tabs = [tab];
  store.groups = [{ id: "main", tabIds: [tab.id], activeTabId: tab.id }];
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    render: () =>
      h(TooltipProvider, null, {
        default: () =>
          h(ContentArea, {
            activeTab: tab,
            activeConnection: connection,
            activeOutputView: "result",
            executableSql: sql,
            hasExecutableSql: true,
            formatSqlRequest: null,
            compressSqlRequest: null,
            keywordCaseRequest: null,
            selectedSql: "",
            cursorPos: 0,
            blockDangerousRedisCommands: false,
            resultOnly: mode === "query",
          }),
      }),
  });
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  mounted.push({ app, host });
  const toolbarSelector = mode === "data" ? "[data-toolbar-row]" : "[data-query-result-toolbar-actions]";
  await vi.waitFor(() => expect(host.querySelector(toolbarSelector)?.querySelector(exportSelector)).toBeTruthy());
  return { host, toolbarSelector, settings, tab };
}

describe.each(["data", "query"] as const)("ContentArea %s grid export actions", (mode) => {
  it("shows each action once and follows the two position preferences independently", async () => {
    const { host, toolbarSelector, settings, tab } = await mountGrid(mode);
    const buttons = (selector: string) => [...host.querySelectorAll<HTMLButtonElement>(selector)];
    for (const [exportAtTop, loadAtTop] of [
      [true, true],
      [true, false],
      [false, true],
      [false, false],
    ]) {
      settings.updateEditorSettings({ dataGridExportInToolbar: exportAtTop, dataGridLoadAllInToolbar: loadAtTop });
      await nextTick();
      expect(buttons(exportSelector)).toHaveLength(1);
      expect(buttons(loadAllSelector)).toHaveLength(1);
      expect(Boolean(buttons(exportSelector)[0]?.closest(toolbarSelector))).toBe(exportAtTop);
      expect(Boolean(buttons(loadAllSelector)[0]?.closest(toolbarSelector))).toBe(loadAtTop);
    }

    settings.updateEditorSettings({ dataGridExportInToolbar: true, dataGridLoadAllInToolbar: true, dataGridHideToolbarLabels: true });
    tab.isExecuting = true;
    await nextTick();
    expect(buttons(exportSelector)[0]?.textContent?.trim()).toBe("");
    expect(buttons(loadAllSelector)[0]?.textContent?.trim()).toBe("");
    expect(buttons(loadAllSelector)[0]?.disabled).toBe(true);
  });
});
