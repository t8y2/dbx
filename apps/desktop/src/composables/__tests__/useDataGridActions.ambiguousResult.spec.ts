import { computed } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useQueryStore } from "@/stores/queryStore";
import { useDataGridActions } from "@/composables/useDataGridActions";
import { buildTabResultSnapshot } from "@/lib/query/results/resultSnapshot";

const toast = vi.fn();
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast }) }));
vi.mock("vue-i18n", async (importOriginal) => ({ ...(await importOriginal<typeof import("vue-i18n")>()), useI18n: () => ({ t: (key: string) => key }) }));

describe("ambiguous SQL Server result replay guards", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    toast.mockReset();
  });

  function setup() {
    const store = useQueryStore();
    const id = store.createTab("original", "db");
    const tab = store.getExecutionTab(id)!;
    const fullScript = "SELECT id, n FROM dbo.review_counter;\nUPDATE dbo.review_counter SET n = n + 1 WHERE id = 1;\nGO\nSELECT * FROM dbo.missing_review_object;";
    tab.autoCommit = false;
    tab.sql = fullScript;
    tab.resultBaseSql = fullScript;
    tab.result = {
      columns: ["id", "n"],
      rows: [[1, 2]],
      affected_rows: 0,
      execution_time_ms: 1,
      sourceStatementAmbiguous: true,
    };
    tab.results = [tab.result];
    const execute = vi.spyOn(store, "executeTabSql").mockResolvedValue(true);
    const actions = useDataGridActions(computed(() => tab));
    return { tab, execute, actions };
  }

  it("blocks page-size rerun and sorting for a result without a safe source", async () => {
    const { tab, execute, actions } = setup();
    await actions.onPaginate(tab.id, 0, 50);
    expect(execute).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith("grid.resultSourceAmbiguous", 5000);

    await actions.onSort(tab.id, "n", 1, "asc", undefined, "database");
    expect(execute).not.toHaveBeenCalled();
    expect(tab.resultSortColumn).toBeUndefined();
  });

  it("keeps the guard after restoring the result snapshot", async () => {
    const { tab, execute, actions } = setup();
    const snapshot = buildTabResultSnapshot(tab)!;
    tab.result = snapshot.result!;
    tab.results = snapshot.results;
    expect(tab.result.sourceStatementAmbiguous).toBe(true);
    await actions.onPaginate(tab.id, 0, 50);
    expect(execute).not.toHaveBeenCalled();
  });

  it("still paginates a result with a known source statement", async () => {
    const { tab, execute, actions } = setup();
    tab.result = { ...tab.result!, sourceStatement: "SELECT id, n FROM dbo.review_counter", sourceStatementAmbiguous: undefined };
    tab.results = [tab.result];
    await actions.onPaginate(tab.id, 0, 50);
    expect(execute).toHaveBeenCalledWith(tab.id, "SELECT id, n FROM dbo.review_counter", expect.objectContaining({ pagination: expect.objectContaining({ offset: 0, limit: 50 }) }));
  });
});
