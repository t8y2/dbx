// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { TabOutputView } from "@/types/database";
import ContentArea from "../ContentArea.vue";

// 只验证结果区选中了哪个面板，不让网格预加载跨过组件测试的卸载时机。
vi.mock("@/components/grid/DataGrid.vue", () => ({
  __esModule: true,
  default: { template: "<div data-grid-root />" },
}));

async function mountResult(parallel: boolean, initial: TabOutputView = "result", dbType: "oracle" | "redis" | "elasticsearch" = "oracle") {
  const installedPlugins = vi.spyOn(api, "listPlugins").mockResolvedValue([]);
  onTestFinished(() => {
    installedPlugins.mockRestore();
  });
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "demo", name: dbType, db_type: dbType, database: "sales", host: "localhost", port: 1521, username: "", password: "" }];
  const query = useQueryStore(pinia);
  useSettingsStore(pinia).editorSettings.nonTabularOutput = "messages";
  const id = query.createTab("demo", "sales", "monthly report", "query", "APP");
  const tab = query.tabs.find((item) => item.id === id)!;
  tab.sql = "BEGIN NULL; END;";
  tab.isExecuting = true;
  tab.activeResultRunId = "selected";
  tab.executingResultRunId = parallel ? null : "selected";
  const result = { columns: [], rows: [], affected_rows: 0, execution_time_ms: 23, messages: [{ severity: "INFO", message: "sample complete" }] };
  tab.resultOutput = { selectedViewWhileRunning: initial, statementCount: 1 };
  if (parallel) {
    tab.result = result;
    tab.resultRuns = [{ id: "selected", title: "Run 1", sql: tab.sql, sequence: 1, createdAt: 1, result }];
    tab.pendingResultRun = { id: "busy", title: "Run 2", sql: "SELECT 1 FROM dual", sequence: 2, createdAt: 2, parallel: true };
  }
  const view = ref<TabOutputView>(initial);
  const root = document.createElement("div");
  const select = vi.fn((tabId: string, next: TabOutputView) => {
    if (tabId === id) view.value = next;
  });
  const app = createApp({
    render: () =>
      h(TooltipProvider, {}, () =>
        h(ContentArea, {
          activeTab: tab,
          activeConnection: store.connections[0],
          hasExecutableSql: true,
          activeOutputView: view.value,
          formatSqlRequest: null,
          compressSqlRequest: null,
          keywordCaseRequest: null,
          blockDangerousRedisCommands: true,
          resultOnly: true,
          "onUpdate:activeOutputView": select,
        }),
      ),
  });
  app.use(pinia).use(i18n);
  app.mount(root);
  onTestFinished(() => app.unmount());
  await nextTick();
  return { root, view, tab, result, select };
}

it("switches a completed message-only result away from a blank grid while another result is running", async () => {
  const { root, view, tab } = await mountResult(true);
  expect(view.value).toBe("messages");
  expect(root.textContent).toContain("sample complete");
  expect(tab.pendingResultRun?.id).toBe("busy");
});
it("keeps a manually selected data view during loading, then follows the actual non-tabular output", async () => {
  const { view, tab, result } = await mountResult(false);
  expect(view.value).toBe("result");
  tab.result = result;
  tab.isExecuting = false;
  await nextTick();
  expect(view.value).toBe("messages");
});
it("preserves a selected summary for a completed non-tabular run", async () => {
  const { view, select } = await mountResult(true, "summary");
  expect(view.value).toBe("summary");
  expect(select).not.toHaveBeenCalled();
});

it("does not switch away from a tabular result even when it has zero rows", async () => {
  const { root, view, tab, result } = await mountResult(false);
  tab.result = { ...result, columns: ["id"] };
  tab.isExecuting = false;
  await vi.dynamicImportSettled();
  await nextTick();
  expect(view.value).toBe("result");
  expect(root.querySelector("[data-grid-root]")).not.toBeNull();
});
it("uses the summary when the selected result has neither rows nor messages", async () => {
  const { view, tab, result } = await mountResult(false);
  tab.result = { ...result, messages: [], affected_rows: 2 };
  tab.isExecuting = false;
  await nextTick();
  expect(view.value).toBe("summary");
});

it("keeps a Redis console response visible even when it has no grid columns", async () => {
  const { root, tab, result, view, select } = await mountResult(false, "result", "redis");
  tab.uiState = { ...tab.uiState, redisResultViewMode: "console" };
  tab.sql = "PING";
  tab.result = { ...result, redis_console_output: "PONG", sourceStatement: tab.sql };
  tab.isExecuting = false;
  await nextTick();
  await vi.dynamicImportSettled();
  expect(root.querySelector("[data-redis-query-console]")?.textContent).toContain("PONG");
  expect(view.value).toBe("result");
  expect(select).not.toHaveBeenCalledWith(tab.id, "messages");
});

it("keeps an Elasticsearch REST response in its JSON panel", async () => {
  const { root, tab, result, view, select } = await mountResult(false, "result", "elasticsearch");
  tab.sql = "GET /_cluster/health";
  tab.result = { ...result, columns: ["status", "response"], rows: [[200, '{"status":"green"}']], sourceStatement: tab.sql };
  tab.isExecuting = false;
  await nextTick();
  await vi.dynamicImportSettled();
  expect(root.querySelector("[data-elasticsearch-json-response-root]")?.textContent).toContain("HTTP 200");
  expect(view.value).toBe("result");
  expect(select).not.toHaveBeenCalledWith(tab.id, "messages");
});
