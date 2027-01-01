// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { TabOutputView } from "@/types/database";
import ContentArea from "../ContentArea.vue";

async function mountResult(parallel: boolean, initial: TabOutputView = "result") {
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "demo", name: "Oracle", db_type: "oracle", database: "sales", host: "localhost", port: 1521, username: "", password: "" }];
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
  const { view, tab, result } = await mountResult(false);
  tab.result = { ...result, columns: ["id"] };
  tab.isExecuting = false;
  await nextTick();
  expect(view.value).toBe("result");
});
it("uses the summary when the selected result has neither rows nor messages", async () => {
  const { view, tab, result } = await mountResult(false);
  tab.result = { ...result, messages: [], affected_rows: 2 };
  tab.isExecuting = false;
  await nextTick();
  expect(view.value).toBe("summary");
});
