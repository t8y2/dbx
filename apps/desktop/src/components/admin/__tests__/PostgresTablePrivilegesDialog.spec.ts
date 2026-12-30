// @vitest-environment happy-dom
import { createApp, h, nextTick, reactive, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import zh from "@/i18n/locales/zh-CN";
import PostgresTablePrivilegesDialog from "../PostgresTablePrivilegesDialog.vue";
import type { ConnectionConfig } from "@/types/database";

const api = vi.hoisted(() => ({ executeQuery: vi.fn(), executeMulti: vi.fn(), guard: vi.fn() }));
vi.mock("@/lib/backend/api", () => api);
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ ensureConnected: async () => {} }) }));
vi.mock("@/stores/productionSafetyStore", () => ({ useProductionSafetyStore: () => ({ cancelScope: vi.fn() }) }));
vi.mock("@/lib/database/productionExecutionGuard", () => ({ executeWithProductionSqlGuard: api.guard }));

const alice = 'qa"ops';
const bob = "O'Brien";
const roles = {
  columns: ["user", "host"],
  rows: [
    [alice, "ROLE"],
    [bob, "LOGIN"],
  ],
};
let app: App;
const checkboxes = () => Array.from(document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
function choose(value: string) {
  const box = checkboxes().find((el) => el.value === value);
  expect(box).toBeDefined();
  box!.click();
}
async function click(text: string) {
  const button = () => Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((el) => el.textContent?.trim() === text);
  await vi.waitFor(() => expect(button()?.disabled).toBe(false));
  button()!.click();
  await nextTick();
}
async function mount() {
  const props = reactive({ connection: { id: "pg", name: "示例", db_type: "postgres" } as ConnectionConfig, database: "app", schema: "biz", table: "orders", open: true });
  app = createApp({ render: () => h(PostgresTablePrivilegesDialog, props) });
  app.use(createI18n({ locale: "zh-CN", legacy: false, messages: { "zh-CN": zh } }));
  app.mount(document.createElement("div"));
  await vi.waitFor(() => expect(checkboxes().some((el) => el.value === alice)).toBe(true));
  return props;
}
beforeEach(() => {
  vi.resetAllMocks();
  api.executeQuery.mockImplementation(async (_id, _db, sql) => (sql.includes("pg_roles") ? roles : { rows: [] }));
  api.executeMulti.mockResolvedValue([]);
  api.guard.mockImplementation(({ execute }) => execute());
});
afterEach(() => app.unmount());

it("previews one quoted GRANT and confirms privileges by reading every recipient back", async () => {
  await mount();
  choose(alice);
  await nextTick();
  choose(bob);
  await nextTick();
  choose("SELECT");
  await click("授权");
  const sql = 'GRANT SELECT ON TABLE "biz"."orders" TO "qa""ops", "O\'Brien";';
  expect(document.querySelector("pre")?.textContent).toBe(sql);
  expect(api.executeMulti).not.toHaveBeenCalled();
  api.executeQuery.mockResolvedValueOnce({
    rows: [
      [alice, "DELETE,SELECT"],
      [bob, "SELECT"],
    ],
  });
  await click("授权");
  await vi.waitFor(() => expect(checkboxes().find((el) => el.value === "SELECT")?.checked).toBe(true));
  expect(api.executeMulti).toHaveBeenCalledTimes(1);
  expect(api.guard).toHaveBeenCalledWith(expect.objectContaining({ sql }));
  expect(checkboxes().find((el) => el.value === "DELETE")?.checked).toBe(false);
  expect(document.body.textContent).toContain("DELETE");
  await click("撤权");
  expect(document.querySelector("pre")?.textContent).toBe(sql.replace("GRANT", "REVOKE").replace(" TO ", " FROM "));
  await click("撤权");
  await vi.waitFor(() => expect(checkboxes().find((el) => el.value === "SELECT")?.checked).toBe(false));
});

it("does not report a partial grant as common or keep a pending action after changing tables", async () => {
  const props = await mount();
  choose(alice);
  await nextTick();
  choose(bob);
  await nextTick();
  choose("UPDATE");
  await click("授权");
  api.executeQuery.mockResolvedValueOnce({ rows: [[alice, "UPDATE"]] });
  await click("授权");
  await vi.waitFor(() => expect(checkboxes().find((el) => el.value === "UPDATE")?.checked).toBe(false));
  choose("DELETE");
  await click("授权");
  props.table = "backup";
  await nextTick();
  expect(document.querySelector("pre")).toBeNull();
  expect(api.executeMulti).toHaveBeenCalledTimes(1);
});

it.each(["throw", "execution_error"])("retains the grant error and clears the pending privileges after %s", async (mode) => {
  await mount();
  choose(alice);
  await nextTick();
  choose("UPDATE");
  await click("授权");
  if (mode === "throw") api.executeMulti.mockRejectedValueOnce(new Error("grant denied"));
  else api.executeMulti.mockResolvedValueOnce([{ execution_error: true, rows: [["grant denied"]] }]);
  await click("授权");
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain("grant denied"));
  await vi.waitFor(() => expect(checkboxes().find((el) => el.value === "UPDATE")?.checked).toBe(false));
  expect(document.querySelector("pre")).toBeNull();
  expect(checkboxes().find((el) => el.value === alice)?.checked).toBe(true);
  expect(api.executeQuery).toHaveBeenCalledTimes(3);
  expect(api.executeMulti).toHaveBeenCalledTimes(1);
});

it("retries failed readback without repeating the grant or preparing a revoke", async () => {
  await mount();
  choose(alice);
  await nextTick();
  choose("SELECT");
  await click("授权");
  api.executeQuery.mockRejectedValueOnce(new Error("readback failed"));
  await click("授权");
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain("readback failed"));
  api.executeQuery.mockResolvedValueOnce({ rows: [[alice, "SELECT,UPDATE"]] });
  await click("重试");
  await vi.waitFor(() => expect(checkboxes().find((el) => el.value === "SELECT")?.checked).toBe(false));
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(api.executeQuery).toHaveBeenCalledTimes(4);
  expect(api.executeMulti).toHaveBeenCalledTimes(1);
});
