// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import { expect, it, onTestFinished, vi } from "vitest";
import en from "@/i18n/locales/en";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import type { ConnectionConfig } from "@/types/database";
import AiGeneratedSqlReviewDialog from "../AiGeneratedSqlReviewDialog.vue";

vi.mock("@/lib/backend/api");

async function review(blocks: string[], overrides: Partial<ConnectionConfig> = {}, schema = "ledger") {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useConnectionStore(pinia);
  const queries = useQueryStore(pinia);
  const target = { connectionId: "finance", database: "sample", schema };
  const profile: ConnectionConfig = { id: "finance", name: "Accounting", host: "example.test", port: 5432, db_type: "postgres", database: "sample", username: "", password: "", ...overrides };
  store.connections = [profile, { ...profile, id: "sales", name: "Sales" }];
  const original = queries.createTab("sales", "other", "Original", "query", "drafts", "SELECT 888");
  const close = vi.fn();
  const execute = vi.fn();
  const app = createApp({ render: () => h(AiGeneratedSqlReviewDialog, { blocks, target, onClose: close, onExecute: execute }) });
  app.use(pinia).use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(document.createElement("div"));
  onTestFinished(() => {
    app.unmount();
    setActivePinia(undefined);
  });
  await nextTick();
  const button = (label: string) => Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === label)!;
  const current = () => queries.tabs.find((item) => item.id === queries.activeTabId)!;
  return { button, close, execute, current, queries, store, original };
}

it("opens one new unexecuted draft for the bound connection and keeps it on cancel", async () => {
  const { button, execute, current, queries, close, original } = await review(["SELECT 1"]);
  expect(current()).toMatchObject({ connectionId: "finance", database: "sample", schema: "ledger", sql: "SELECT 1" });
  expect(current().schemaQualifiesSql).toBeUndefined();
  expect(queries.isTabDirty(current())).toBe(true);
  expect(queries.tabs.find((tab) => tab.id === original)).toMatchObject({ connectionId: "sales", sql: "SELECT 888" });
  button(en.common.cancel).click();
  button(en.ai.executeSql).click();
  expect(execute).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
  expect(queries.tabs).toHaveLength(2);
});

it.each(["AuditLedger", ""])("passes only the reviewed SQL Server schema %j to the execution service after approval", async (schema) => {
  const sql = "SELECT COUNT(*) FROM reports";
  const { button, current, execute, queries, store } = await review([sql], { db_type: "sqlserver" }, schema);
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  vi.mocked(api.prepareQueryPaginationExecutionPlan).mockImplementation(async ({ sql }) => ({ sqlToExecute: sql, useAgentResultSession: false }));
  vi.mocked(api.getColumns).mockResolvedValue([]);
  vi.mocked(api.listIndexes).mockResolvedValue([]);
  vi.mocked(api.analyzeEditableQueryEditability).mockResolvedValue({ editable: false, reason: "aggregation" });
  vi.mocked(api.executeMulti).mockClear();
  vi.mocked(api.executeMulti).mockResolvedValue([{ columns: ["count"], rows: [[1]], affected_rows: 1, execution_time_ms: 1 }]);
  execute.mockImplementation((text: string, tabId: string) => queries.executeTabSql(tabId, text));
  expect(current().schemaQualifiesSql).toBe(schema ? true : undefined);
  expect(execute).not.toHaveBeenCalled();
  button(en.ai.executeSql).click();
  expect(execute).toHaveBeenCalledWith(sql, current().id);
  await execute.mock.results[0]!.value;
  expect(api.executeMulti).toHaveBeenCalledOnce();
  expect(api.executeMulti).toHaveBeenCalledWith("finance", "sample", sql, schema || undefined, expect.any(String), expect.any(Object));
});

it.each([
  ["ledger", false],
  ["ledger", undefined],
  ["", true],
] as const)("invalidates approval for SQL Server schema %j when only qualification changes to %s", async (schema, qualifies) => {
  const { button, current, execute, close } = await review(["SELECT * FROM reports"], { db_type: "sqlserver" }, schema);
  const confirm = button(en.ai.executeSql);
  expect(confirm.disabled).toBe(false);
  current().schemaQualifiesSql = qualifies;
  confirm.click();
  await nextTick();
  expect(confirm.disabled).toBe(true);
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(en.settings.aiSqlReviewChanged);
  expect(execute).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});

it("requires a block selection before staging and one explicit approval before execution", async () => {
  const { button, execute, current, queries } = await review(["SELECT 1", "SELECT 2"]);
  expect(queries.tabs).toHaveLength(1);
  const choose = document.querySelector<HTMLSelectElement>("select")!;
  choose.selectedIndex = 1;
  choose.dispatchEvent(new Event("change"));
  await nextTick();
  button(en.contextMenu.newQuery).click();
  await nextTick();
  expect(current().sql).toBe("SELECT 2");
  expect(execute).not.toHaveBeenCalled();
  const confirm = button(en.ai.executeSql);
  confirm.click();
  confirm.click();
  expect(execute).toHaveBeenCalledOnce();
  expect(execute).toHaveBeenCalledWith("SELECT 2", current().id);
  expect(queries.tabs).toHaveLength(2);
});

it.each(["sql", "schema", "connection", "profile", "database", "session", "tab"])("invalidates a pending approval after a %s change", async (kind) => {
  const { button, execute, current, queries, store, original } = await review(["SELECT 1"]);
  const tab = current();
  if (kind === "sql") tab.sql = "SELECT 0";
  if (kind === "schema") tab.schema = "changed";
  if (kind === "connection") tab.connectionId = "sales";
  if (kind === "profile") store.connections[0]!.host = "other.example.test";
  if (kind === "database") tab.database = "other";
  if (kind === "session") tab.txnSessionId = "manual-session";
  if (kind === "tab") queries.switchTab(original);
  await nextTick();
  expect(button(en.ai.executeSql).disabled).toBe(true);
  button(en.ai.executeSql).click();
  expect(execute).not.toHaveBeenCalled();
});

it.each([
  ["UPDATE reports SET rank = 1 WHERE id = 4", { read_only: true }],
  ["UPDATE reports SET rank = 1 WHERE id = 4", { is_production: true }],
  ["TRUNCATE TABLE reports", {}],
  ["UPDATE reports SET rank = 1 WHERE id = 4", { db_type: "sqlserver", read_only: true }],
  ["UPDATE reports SET rank = 1 WHERE id = 4", { db_type: "sqlserver", is_production: true }],
  ["TRUNCATE TABLE reports", { db_type: "sqlserver" }],
] as const)("keeps restricted text in the editor without submitting it: %s %j", async (sql, config) => {
  const { button, current, execute } = await review([sql], config);
  expect(current().sql).toBe(sql);
  expect(button(en.ai.executeSql).disabled).toBe(true);
  expect(execute).not.toHaveBeenCalled();
});
