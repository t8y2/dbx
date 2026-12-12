import { computed, nextTick, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSqlExecution } from "../useSqlExecution";
import { useConnectionStore } from "@/stores/connectionStore";
import { useHistoryStore } from "@/stores/historyStore";
import { useProductionSafetyStore } from "@/stores/productionSafetyStore";
import { useQueryStore } from "@/stores/queryStore";
import { useReadOnlyUnlockStore } from "@/stores/readOnlyUnlockStore";
import { useSettingsStore } from "@/stores/settingsStore";
import zhCN from "@/i18n/locales/zh-CN";
import type { ConnectionConfig, QueryTab } from "@/types/database";

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast }) }));

function formatTemplate(template: string, params?: Record<string, unknown>): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(params[key] ?? `{${key}}`));
}

function translateKey(key: string, params?: Record<string, unknown>): string {
  const value = key.split(".").reduce<unknown>((current, part) => (current && typeof current === "object" ? (current as Record<string, unknown>)[part] : undefined), zhCN);
  return typeof value === "string" ? formatTemplate(value, params) : key;
}

vi.mock("vue-i18n", () => ({
  createI18n: () => ({ global: { locale: { value: "zh-CN" }, setLocaleMessage: vi.fn(), t: translateKey } }),
  useI18n: () => ({ t: translateKey }),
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

function makeConnection(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: "conn-1",
    name: "Prod MySQL",
    db_type: "mysql",
    host: "127.0.0.1",
    port: 3306,
    username: "root",
    password: "",
    ...overrides,
  };
}

function makeTab(sql: string): QueryTab {
  return {
    id: "tab-1",
    connectionId: "conn-1",
    database: "app",
    schema: undefined,
    title: "SQL",
    sql,
    mode: "query",
    isDirty: false,
    isExecuting: false,
    isCancelling: false,
    isExplaining: false,
  };
}

describe("DDL execution guard in useSqlExecution", () => {
  beforeEach(() => {
    installLocalStorage();
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  afterEach(() => vi.restoreAllMocks());

  function setup(sql: string, connectionOverrides: Partial<ConnectionConfig> = {}) {
    const tab = ref<QueryTab>(makeTab(sql));
    const config = ref<ConnectionConfig>(makeConnection(connectionOverrides));
    const queryStore = useQueryStore();
    queryStore.tabs.push(tab.value);
    vi.spyOn(useConnectionStore(), "getConfig").mockImplementation(() => config.value);
    vi.spyOn(useHistoryStore(), "add").mockResolvedValue(undefined);
    const executeCurrentSql = vi.spyOn(queryStore, "executeCurrentSql").mockResolvedValue(undefined);
    const executeTabSql = vi.spyOn(queryStore, "executeTabSql").mockResolvedValue(undefined);
    const onExecutionCancelled = vi.fn();
    const onDeferredExecutionSettled = vi.fn();
    const requestDangerConfirmation = vi.fn().mockResolvedValue(true);
    const execution = useSqlExecution({
      activeTab: computed(() => tab.value),
      activeConnection: computed(() => config.value),
      executableSql: computed(() => tab.value.sql),
      activeOutputView: ref("result"),
      onExecutionCancelled,
      onDeferredExecutionSettled,
      requestDangerConfirmation,
    });
    return { tab, config, execution, executeCurrentSql, executeTabSql, onExecutionCancelled, onDeferredExecutionSettled, requestDangerConfirmation };
  }

  it("allows DDL execution when blockDdlExecution is disabled (default)", async () => {
    const settingsStore = useSettingsStore();
    expect(settingsStore.editorSettings.blockDdlExecution).toBe(false);
    settingsStore.updateEditorSettings({ confirmDangerousSqlExecution: false });

    const { execution, executeCurrentSql } = setup("CREATE TABLE audit_items (id INT PRIMARY KEY)");
    const outcome = await execution.tryExecute();

    expect(outcome).toMatchObject({ status: "started", ok: true, tabId: "tab-1" });
    expect(executeCurrentSql).toHaveBeenCalledOnce();
    expect(execution.showDangerDialog.value).toBe(false);
    expect(toast).not.toHaveBeenCalled();
  });

  it.each([
    ["CREATE TABLE users (id INT)", ["CREATE"]],
    ["-- leading comment\nALTER TABLE users ADD COLUMN role VARCHAR(32)", ["ALTER"]],
    ["/* block comment */ DROP TABLE users", ["DROP"]],
    ["TRUNCATE TABLE sessions", ["TRUNCATE"]],
    ["RENAME TABLE old_users TO users", ["RENAME"]],
    ["SELECT 1; ALTER TABLE users ADD COLUMN age INT; DROP VIEW v_users;", ["ALTER", "DROP"]],
  ])("blocks DDL via DangerConfirmDialog block mode when blockDdlExecution is enabled (%s)", async (sql, expectedOperations) => {
    const settingsStore = useSettingsStore();
    settingsStore.updateEditorSettings({ blockDdlExecution: true, confirmDangerousSqlExecution: true });

    const { execution, executeCurrentSql, onExecutionCancelled, onDeferredExecutionSettled } = setup(sql, { read_only: true, is_production: true });
    const outcome = await execution.tryExecute(undefined, { editorViewportRequestId: 42 });

    expect(outcome).toEqual({ status: "not-started", reason: "blocked", tabId: "tab-1" });
    expect(executeCurrentSql).not.toHaveBeenCalled();
    expect(execution.showDangerDialog.value).toBe(true);
    expect(execution.dangerDialogMode.value).toBe("ddl-blocked");
    expect(execution.dangerBlockedOperations.value).toEqual(expectedOperations);
    expect(execution.dangerSql.value).toBe(sql);
    expect(useProductionSafetyStore().pending).toBeUndefined();
    expect(useReadOnlyUnlockStore().pending).toBeUndefined();
    expect(onExecutionCancelled).toHaveBeenCalledWith(42);

    // Calling onDangerConfirm while in ddl-blocked mode must only close the dialog, never execute SQL.
    await execution.onDangerConfirm();
    await nextTick();
    expect(executeCurrentSql).not.toHaveBeenCalled();
    expect(execution.showDangerDialog.value).toBe(false);
    expect(execution.dangerDialogMode.value).toBe("confirm");
    expect(execution.dangerBlockedOperations.value).toEqual([]);
    expect(onDeferredExecutionSettled).not.toHaveBeenCalled();
  });

  it.each([
    "SELECT * FROM users",
    "SHOW CREATE TABLE users",
    "EXPLAIN SELECT * FROM users",
    "SELECT 'CREATE TABLE fake (id INT)', 'DROP TABLE users' FROM dual -- ALTER TABLE users",
    "/* TRUNCATE TABLE users; RENAME TABLE a TO b; */ SELECT 1",
    "INSERT INTO audit_logs (msg) VALUES ('DROP TABLE users')",
  ])("allows non-DDL read and safe DML statements when blockDdlExecution is enabled (%s)", async (sql) => {
    const settingsStore = useSettingsStore();
    settingsStore.updateEditorSettings({ confirmDangerousSqlExecution: true, blockDdlExecution: true });

    const { execution, executeCurrentSql } = setup(sql);
    const outcome = await execution.tryExecute();

    expect(outcome).toMatchObject({ status: "started", ok: true, tabId: "tab-1" });
    expect(executeCurrentSql).toHaveBeenCalledOnce();
    expect(execution.showDangerDialog.value).toBe(false);
    expect(toast).not.toHaveBeenCalled();
  });

  it("disables nested DDL blocking when the parent confirmDangerousSqlExecution toggle is turned off", async () => {
    const settingsStore = useSettingsStore();
    settingsStore.updateEditorSettings({ confirmDangerousSqlExecution: true, blockDdlExecution: true });
    expect(settingsStore.editorSettings.blockDdlExecution).toBe(true);

    settingsStore.updateEditorSettings({ confirmDangerousSqlExecution: false });
    expect(settingsStore.editorSettings.blockDdlExecution).toBe(false);

    const { execution, executeCurrentSql } = setup("DROP TABLE users");
    const outcome = await execution.tryExecute();

    expect(outcome).toMatchObject({ status: "started", ok: true, tabId: "tab-1" });
    expect(executeCurrentSql).toHaveBeenCalledOnce();
    expect(execution.showDangerDialog.value).toBe(false);
  });

  it("still uses DangerConfirmDialog confirmation mode for destructive DML when blockDdlExecution is enabled", async () => {
    const settingsStore = useSettingsStore();
    settingsStore.updateEditorSettings({ blockDdlExecution: true, confirmDangerousSqlExecution: true });

    const { execution, executeCurrentSql } = setup("DELETE FROM temp_tokens WHERE id = 1");
    const outcome = await execution.tryExecute();

    expect(outcome).toMatchObject({ status: "deferred", reason: "danger", tabId: "tab-1" });
    expect(execution.showDangerDialog.value).toBe(true);
    expect(execution.dangerDialogMode.value).toBe("confirm");
    expect(execution.dangerBlockedOperations.value).toEqual([]);
    expect(executeCurrentSql).not.toHaveBeenCalled();
  });

  it("blocks multi-database target execution containing DDL and skips backend dispatch", async () => {
    const settingsStore = useSettingsStore();
    settingsStore.updateEditorSettings({ blockDdlExecution: true });

    const { tab, config, execution, executeTabSql, requestDangerConfirmation } = setup("SELECT 1; DROP TABLE users;");
    const result = await execution.executeTargetSql({
      tab: tab.value,
      connection: config.value,
      sql: tab.value.sql,
    });

    expect(result).toMatchObject({
      status: "skipped",
      errorMessage: translateKey("settings.ddlExecutionBlocked", { operation: "DROP" }),
    });
    expect(executeTabSql).not.toHaveBeenCalled();
    expect(requestDangerConfirmation).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledExactlyOnceWith(translateKey("settings.ddlExecutionBlocked", { operation: "DROP" }), 5000);
  });

  it("rechecks blockDdlExecution on danger dialog confirmation and switches to block dialog if enabled in the meantime", async () => {
    const settingsStore = useSettingsStore();
    settingsStore.updateEditorSettings({ blockDdlExecution: false, confirmDangerousSqlExecution: true });

    const { execution, executeCurrentSql, onDeferredExecutionSettled } = setup("DROP TABLE users");
    expect(await execution.tryExecute()).toMatchObject({ status: "deferred", reason: "danger" });
    expect(execution.dangerDialogMode.value).toBe("confirm");

    settingsStore.updateEditorSettings({ blockDdlExecution: true });
    await execution.onDangerConfirm();

    expect(executeCurrentSql).not.toHaveBeenCalled();
    expect(onDeferredExecutionSettled).toHaveBeenCalledWith({ status: "not-started", reason: "blocked", tabId: "tab-1" });
    expect(execution.showDangerDialog.value).toBe(true);
    expect(execution.dangerDialogMode.value).toBe("ddl-blocked");
    expect(execution.dangerBlockedOperations.value).toEqual(["DROP"]);
  });

  it("also blocks direct doExecute calls containing DDL when blockDdlExecution is enabled", async () => {
    const settingsStore = useSettingsStore();
    settingsStore.updateEditorSettings({ blockDdlExecution: true });

    const { execution, executeCurrentSql } = setup("ALTER TABLE users DROP COLUMN legacy");
    const outcome = await execution.doExecute("ALTER TABLE users DROP COLUMN legacy");

    expect(outcome).toEqual({ status: "not-started", reason: "blocked", tabId: "tab-1" });
    expect(executeCurrentSql).not.toHaveBeenCalled();
    expect(execution.showDangerDialog.value).toBe(true);
    expect(execution.dangerDialogMode.value).toBe("ddl-blocked");
    expect(execution.dangerBlockedOperations.value).toEqual(["ALTER"]);
  });
});
