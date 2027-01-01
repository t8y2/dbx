// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import McpSqlApprovalDialog from "@/components/mcp/McpSqlApprovalDialog.vue";

const invoke = vi.fn();
let sqlListener: ((event: { payload: unknown }) => void) | undefined;

vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    if (name === "mcp-sql-approval") sqlListener = handler;
    return () => {};
  }),
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setFocus: async () => {} }) }));

interface SqlApprovalEvent {
  id: string;
  connection_name: string;
  database: string;
  sql: string;
  allow_timed?: boolean;
}

function emitSql(event: SqlApprovalEvent) {
  sqlListener?.({ payload: event });
}

function button(selector: string): HTMLButtonElement | undefined {
  return document.querySelector<HTMLButtonElement>(selector) ?? undefined;
}

function batchItem(id: string): Element | null {
  return document.querySelector(`[data-mcp-approval-batch-item="${id}"]`);
}

async function mountDialog() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp({ render: () => h(McpSqlApprovalDialog) });
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false, messages: { en: {} } }));
  app.mount(host);
  await vi.waitFor(() => expect(sqlListener).toBeDefined());
  return { app, host };
}

beforeEach(() => {
  invoke.mockReset().mockResolvedValue(undefined);
  sqlListener = undefined;
  document.body.innerHTML = "";
});

it("lists every pending high-risk SQL in one batch dialog and answers per-item decisions", async () => {
  const { app, host } = await mountDialog();
  emitSql({ id: "sql-1", connection_name: "prod", database: "core", sql: "ALTER TABLE a ADD COLUMN c int" });
  emitSql({ id: "sql-2", connection_name: "prod", database: "core", sql: "DROP INDEX idx_b" });
  emitSql({ id: "sql-3", connection_name: "staging", database: "sandbox", sql: "TRUNCATE TABLE c" });
  await vi.waitFor(() => expect(document.querySelector("[data-mcp-approval-batch-list]")?.children.length).toBe(3));
  expect(document.body.textContent).toContain("settings.mcpSqlApprovalBatchScope");
  expect(batchItem("sql-1")?.textContent).toContain("ALTER TABLE a ADD COLUMN c int");
  expect(batchItem("sql-2")?.textContent).toContain("DROP INDEX idx_b");
  expect(batchItem("sql-3")?.textContent).toContain("staging · sandbox");

  button('[data-mcp-approval-batch-deny="sql-2"]')!.click();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("respond_mcp_sql_approval", { id: "sql-2", decision: "deny" }));
  await nextTick();
  expect(batchItem("sql-2")).toBeNull();
  expect(batchItem("sql-1")).not.toBeNull();
  expect(batchItem("sql-3")).not.toBeNull();

  button('[data-mcp-approval-batch-allow="sql-1"]')!.click();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("respond_mcp_sql_approval", { id: "sql-1", decision: "once" }));
  app.unmount();
  host.remove();
});

it("allow all approves every pending SQL with one-shot grants and closes the dialog", async () => {
  const { app, host } = await mountDialog();
  emitSql({ id: "sql-1", connection_name: "prod", database: "core", sql: "ALTER TABLE a ADD COLUMN c int" });
  emitSql({ id: "sql-2", connection_name: "prod", database: "core", sql: "DROP INDEX idx_b" });
  await vi.waitFor(() => expect(button("[data-mcp-approval-batch-allow-all]")).toBeDefined());

  button("[data-mcp-approval-batch-allow-all]")!.click();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  expect(invoke).toHaveBeenCalledWith("respond_mcp_sql_approval", { id: "sql-1", decision: "once" });
  expect(invoke).toHaveBeenCalledWith("respond_mcp_sql_approval", { id: "sql-2", decision: "once" });
  expect(document.querySelector("[data-mcp-approval-batch-list]")).toBeNull();
  app.unmount();
  host.remove();
});

it("deny all refuses every pending SQL", async () => {
  const { app, host } = await mountDialog();
  emitSql({ id: "sql-1", connection_name: "prod", database: "core", sql: "ALTER TABLE a ADD COLUMN c int" });
  emitSql({ id: "sql-2", connection_name: "prod", database: "core", sql: "DROP INDEX idx_b" });
  await vi.waitFor(() => expect(button("[data-mcp-approval-batch-deny-all]")).toBeDefined());

  button("[data-mcp-approval-batch-deny-all]")!.click();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  expect(invoke).toHaveBeenCalledWith("respond_mcp_sql_approval", { id: "sql-1", decision: "deny" });
  expect(invoke).toHaveBeenCalledWith("respond_mcp_sql_approval", { id: "sql-2", decision: "deny" });
  app.unmount();
  host.remove();
});

it("offers the timed batch grant only when every request allows timed approvals", async () => {
  const { app, host } = await mountDialog();
  emitSql({ id: "sql-1", connection_name: "prod", database: "core", sql: "ALTER TABLE a ADD COLUMN c int", allow_timed: false });
  emitSql({ id: "sql-2", connection_name: "prod", database: "core", sql: "DROP INDEX idx_b" });
  await vi.waitFor(() => expect(button("[data-mcp-approval-batch-allow-all]")).toBeDefined());
  expect(button("[data-mcp-approval-batch-allow-all-hour]")).toBeUndefined();

  button("[data-mcp-approval-batch-allow-all]")!.click();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  // Requests without the timed policy are downgraded to one-shot grants.
  expect(invoke).toHaveBeenCalledWith("respond_mcp_sql_approval", { id: "sql-1", decision: "once" });
  expect(invoke).toHaveBeenCalledWith("respond_mcp_sql_approval", { id: "sql-2", decision: "once" });
  app.unmount();
  host.remove();
});

it("grants the timed batch decision for one hour when every request allows it", async () => {
  const { app, host } = await mountDialog();
  emitSql({ id: "sql-1", connection_name: "prod", database: "core", sql: "ALTER TABLE a ADD COLUMN c int" });
  emitSql({ id: "sql-2", connection_name: "prod", database: "core", sql: "DROP INDEX idx_b" });
  await vi.waitFor(() => expect(button("[data-mcp-approval-batch-allow-all-hour]")).toBeDefined());

  button("[data-mcp-approval-batch-allow-all-hour]")!.click();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  expect(invoke).toHaveBeenCalledWith("respond_mcp_sql_approval", { id: "sql-1", decision: "hour" });
  expect(invoke).toHaveBeenCalledWith("respond_mcp_sql_approval", { id: "sql-2", decision: "hour" });
  app.unmount();
  host.remove();
});

it("keeps the single-request view when only one SQL is pending", async () => {
  const { app, host } = await mountDialog();
  emitSql({ id: "sql-1", connection_name: "prod", database: "core", sql: "ALTER TABLE a ADD COLUMN c int" });
  await vi.waitFor(() => expect(document.body.textContent).toContain("settings.mcpSqlApprovalScope"));
  expect(document.querySelector("[data-mcp-approval-batch-list]")).toBeNull();
  expect(button("[data-mcp-approval-batch-allow-all]")).toBeUndefined();
  app.unmount();
  host.remove();
});
