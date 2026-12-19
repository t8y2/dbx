import { computed, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useSqlExecution } from "../useSqlExecution";

import { useHistoryStore } from "@/stores/historyStore";
import { useQueryStore } from "@/stores/queryStore";

import * as objectMetadataCache from "@/lib/metadata/objectMetadataCache";
import type { ConnectionConfig, QueryTab } from "@/types/database";

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast }) }));

vi.mock("vue-i18n", () => ({
  createI18n: () => ({ global: { locale: { value: "en" }, setLocaleMessage: vi.fn(), t: (key: string) => key } }),
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock("@/lib/backend/api", () => ({
  saveEditorSettings: vi.fn(),
  saveHistory: vi.fn(),
  unlockConnectionWrites: vi.fn(),
  lockConnectionWrites: vi.fn(),
  connectionWriteUnlockState: vi.fn().mockResolvedValue(0),
}));

vi.mock("@/lib/metadata/objectMetadataCache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/metadata/objectMetadataCache")>();
  return { ...actual, invalidateObjectMetadataCache: vi.fn() };
});

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

function connection(dbType: ConnectionConfig["db_type"]): ConnectionConfig {
  return {
    id: "conn-1",
    name: "Local",
    db_type: dbType,
    host: "localhost",
    port: 3306,
    username: "root",
    password: "",
  };
}

function queryTab(database = ""): QueryTab {
  return {
    id: "tab-1",
    connectionId: "conn-1",
    database,
    schema: undefined,
    title: "SQL",
    sql: "",
    mode: "query",
    isDirty: false,
    isExecuting: false,
    isCancelling: false,
    isExplaining: false,
  };
}

describe("useSqlExecution", () => {
  beforeEach(() => {
    installLocalStorage();
    setActivePinia(createPinia());
    vi.mocked(objectMetadataCache.invalidateObjectMetadataCache).mockClear();
  });

  it("preserves the scope of an explicit Explain snapshot", async () => {
    const sql = "SELECT :id";
    const fullSql = sql + "; SELECT :other";
    const execution = useSqlExecution({
      activeTab: computed(() => ({ ...queryTab("app"), sql: fullSql })),
      activeConnection: computed(() => connection("mysql")),
      executableSql: computed(() => fullSql),
      activeOutputView: ref("result"),
    });
    await execution.tryExplain({ fullSql, selectedSql: sql, selectionFrom: 0, selectionTo: sql.length, cursorPos: 0, executionScope: "selection" });
    expect(execution.showSqlParameterDialog.value).toBe(true);
    expect(execution.sqlParameterSourceSql.value).toBe(sql);
    expect(execution.sqlParameterExecutionScope.value).toBe("selection");
  });

  it("captures disjoint editor selections for both multi-database execution and Explain", async () => {
    const fullSql = "SELECT :one;\nSELECT :skipped;\nSELECT :two;";
    const selectedSql = "SELECT :one;\nSELECT :two;";
    const tab = { ...queryTab("app"), sql: fullSql };
    const captureExecutionSnapshot = vi.fn(() => ({ fullSql, selectedSql, cursorPos: 20, selectionFrom: 0, selectionTo: fullSql.length, disjointSelection: true as const, executionScope: "selection" as const }));
    const execution = useSqlExecution({
      activeTab: computed(() => tab),
      activeConnection: computed(() => connection("mysql")),
      executableSql: computed(() => fullSql),
      captureExecutionSnapshot,
      activeOutputView: ref("result"),
    });
    const onReady = vi.fn();
    expect(await execution.prepareMultiExecute(onReady)).toBe(true);
    expect(captureExecutionSnapshot).toHaveBeenCalledExactlyOnceWith(tab.id);
    expect(execution.sqlParameterSourceSql.value).toBe(selectedSql);
    expect(execution.sqlParameterExecutionScope.value).toBe("selection");
    await execution.onSqlParametersConfirm("SELECT 1;\nSELECT 2;");
    expect(onReady).toHaveBeenCalledWith("SELECT 1;\nSELECT 2;", undefined);
    await execution.tryExplain();
    expect(captureExecutionSnapshot).toHaveBeenCalledTimes(2);
    expect(execution.sqlParameterSourceSql.value).toBe(selectedSql);
    expect(execution.sqlParameterExecutionScope.value).toBe("selection");
  });

  it.each(["selection", "cursor", "all"] as const)("keeps the resolved %s scope for Explain and multi-database requests", async (executionScope) => {
    const sql = "SELECT :id";
    const tab = queryTab("app");
    tab.sql = sql;
    const execution = useSqlExecution({
      activeTab: computed(() => tab),
      activeConnection: computed(() => connection("mysql")),
      executableSql: computed(() => tab.sql),
      resolveExecutableSql: async () => ({ sql, executionScope }),
      activeOutputView: ref("result"),
    });
    const onReady = vi.fn();
    expect(await execution.prepareMultiExecute(onReady)).toBe(true);
    expect(execution.sqlParameterExecutionScope.value).toBe(executionScope);
    expect(execution.sqlParameterSourceSql.value).toBe(sql);
    expect(onReady).not.toHaveBeenCalled();
    await execution.onSqlParametersConfirm("SELECT 7");
    expect(onReady).toHaveBeenCalledWith("SELECT 7", undefined);

    await execution.tryExplain();
    expect(execution.showSqlParameterDialog.value).toBe(true);
    expect(execution.sqlParameterSourceSql.value).toBe(sql);
    expect(execution.sqlParameterExecutionScope.value).toBe(executionScope);
  });

  it("refuses a second parameterized run while a parameter request is pending", async () => {
    const firstSql = "SELECT * FROM users WHERE id = :id";
    const secondSql = "SELECT * FROM orders WHERE id = :id";
    const activeTab = ref<QueryTab | undefined>({ ...queryTab("app"), sql: firstSql });
    const activeConnection = ref<ConnectionConfig | undefined>(connection("mysql"));
    const activeOutputView = ref<"result" | "summary" | "explain" | "chart">("result");
    const queryStore = useQueryStore();
    const executeCurrentSql = vi.spyOn(queryStore, "executeCurrentSql").mockImplementation(async () => {
      if (activeTab.value) activeTab.value.result = { columns: ["id"], rows: [[7]], affected_rows: 0, execution_time_ms: 1 };
    });
    vi.spyOn(useHistoryStore(), "add").mockResolvedValue(undefined);
    const onDeferredExecutionSettled = vi.fn();
    const onExecutionCancelled = vi.fn();
    toast.mockClear();

    const execution = useSqlExecution({
      activeTab: computed(() => activeTab.value),
      activeConnection: computed(() => activeConnection.value),
      executableSql: computed(() => activeTab.value?.sql ?? ""),
      activeOutputView,
      onDeferredExecutionSettled,
      onExecutionCancelled,
    });

    const fullSql = firstSql + ";\n" + secondSql;
    const selection = { fullSql, selectedSql: firstSql, selectionFrom: 0, selectionTo: firstSql.length, cursorPos: firstSql.length, executionScope: "selection" as const };
    const blank = await execution.tryExecute({ ...selection, selectedSql: "\n", selectionFrom: firstSql.length + 1, selectionTo: firstSql.length + 2 });
    expect(blank).toMatchObject({ status: "not-started", reason: "empty-sql" });
    expect(execution.showSqlParameterDialog.value).toBe(false);
    await execution.tryExecute(selection, { editorViewportRequestId: 11 });
    expect(execution.showSqlParameterDialog.value).toBe(true);
    expect(execution.sqlParameterExecutionScope.value).toBe("selection");
    expect(execution.sqlParameterSourceSql.value).toBe(firstSql);
    expect(onDeferredExecutionSettled).not.toHaveBeenCalled();

    // The editor stays editable while the modeless dialog is open, but a
    // second parameterized run must not replace the parked request.
    activeTab.value!.sql = secondSql;
    const outcome = await execution.tryExecute(undefined, { editorViewportRequestId: 12 });

    expect(outcome).toEqual({ status: "not-started", reason: "blocked", tabId: "tab-1" });
    expect(execution.showSqlParameterDialog.value).toBe(true);
    expect(execution.sqlParameterExecutionScope.value).toBe("selection");
    expect(execution.sqlParameterSourceSql.value).toBe(firstSql);
    expect(onDeferredExecutionSettled).not.toHaveBeenCalled();
    expect(onExecutionCancelled).not.toHaveBeenCalledWith(11);
    expect(onExecutionCancelled).toHaveBeenCalledWith(12);
    expect(executeCurrentSql).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith("sqlParameters.requestPending", 5000);

    // The parked request is still the one pending and executes normally.
    await execution.onSqlParametersConfirm("SELECT * FROM users WHERE id = 7");
    expect(executeCurrentSql).toHaveBeenCalledWith("SELECT * FROM users WHERE id = 7", expect.objectContaining({ tabId: "tab-1" }));
    expect(onDeferredExecutionSettled).toHaveBeenCalledTimes(1);
    expect(onDeferredExecutionSettled).toHaveBeenCalledWith(expect.objectContaining({ status: "started", ok: true }));
  });
});
