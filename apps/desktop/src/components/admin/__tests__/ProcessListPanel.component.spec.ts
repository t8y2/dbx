// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import type { ConnectionConfig, QueryResult } from "@/types/database";
import * as api from "@/lib/backend/api";
import ProcessListPanel from "../ProcessListPanel.vue";

async function mountPanel() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useConnectionStore();
  const connection = ref({ id: "test", db_type: "mysql", name: "Orders" } as ConnectionConfig);
  store.connections = [connection.value];
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  const query = vi.spyOn(api, "executeQuery").mockImplementation(async (_id, _db, sql) => {
    if (sql === "SHOW FULL PROCESSLIST") {
      return {
        columns: ["Id", "Command", "State", "Time", "Info"],
        rows: [
          [1, "Query", "init", 0, sql],
          [2, "Sleep", null, 40, null],
          [3, "Query", "Waiting for table metadata lock", 4, "SELECT * FROM orders"],
          [4, "Query", "User sleep", 9, "SELECT SLEEP(9)"],
        ],
      } as QueryResult;
    }
    return { columns: ["id"], rows: [[1]] } as QueryResult;
  });
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(ProcessListPanel, { connection: connection.value }));
  app.use(pinia);
  app.use(i18n);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.restoreAllMocks();
  });
  app.mount(host);
  const visible = () => [...host.querySelectorAll("tbody tr")].map((row) => row.textContent);
  await vi.waitFor(() => expect(visible()).toHaveLength(4));
  return { host, query, visible, connection };
}

it("filters the current snapshot locally and removes hidden sessions from bulk selection", async () => {
  const { host, query, visible } = await mountPanel();
  host.querySelector<HTMLInputElement>("thead input")!.click();
  const active = host.querySelector<HTMLInputElement>("[data-active-sql]");
  expect(active).not.toBeNull();
  active!.click();
  await nextTick();
  expect(visible()).toMatchObject([expect.stringContaining("SLEEP"), expect.stringContaining("orders")]);
  const threshold = host.querySelector<HTMLInputElement>('input[min="0"]')!;
  threshold.value = "5";
  threshold.dispatchEvent(new Event("input"));
  await nextTick();
  expect(visible()).toEqual([expect.stringContaining("SLEEP")]);
  threshold.value = "10";
  threshold.dispatchEvent(new Event("input"));
  await nextTick();
  expect(visible()).toEqual([expect.stringContaining(i18n.global.t("grid.noSearchResults"))]);
  threshold.value = "4";
  threshold.dispatchEvent(new Event("input"));
  host.querySelector<HTMLInputElement>("[data-lock-wait]")!.click();
  await nextTick();
  expect(visible()).toEqual([expect.stringContaining("orders")]);
  expect(host.querySelector<HTMLInputElement>("tbody input")!.checked).toBe(false);
  expect(query).toHaveBeenCalledTimes(2);
});

it("keeps keyword matching, resets on connection changes and skips other profiles", async () => {
  const { host, visible, connection } = await mountPanel();
  host.querySelector<HTMLInputElement>("[data-active-sql]")!.click();
  const search = host.querySelector<HTMLInputElement>("input[placeholder]")!;
  search.value = "ORDERS";
  search.dispatchEvent(new Event("input"));
  await nextTick();
  expect(visible()).toEqual([expect.stringContaining("orders")]);
  connection.value = { ...connection.value, id: "second", driver_profile: "mysql" };
  await vi.waitFor(() => expect(visible()).toHaveLength(4));
  expect(host.querySelector<HTMLInputElement>("[data-active-sql]")!.checked).toBe(false);
  connection.value = { ...connection.value, driver_profile: "tidb" };
  await nextTick();
  expect(host.querySelector("[data-active-sql]")).toBeNull();
});

it("shows active SQL filters for the native PolarDB PostgreSQL profile", async () => {
  const { host, connection } = await mountPanel();
  connection.value = { ...connection.value, id: "polardb", db_type: "postgres", driver_profile: "polardb-postgres" };
  await nextTick();
  expect(host.querySelector("[data-active-sql]")).not.toBeNull();
});

it("inspects an idle holder on demand without dispatching management statements", async () => {
  const { host, query, connection } = await mountPanel();
  expect(query).toHaveBeenCalledTimes(2);
  const writes = vi.spyOn(api, "executeMulti").mockRejectedValue(new Error("no writes"));
  query.mockResolvedValueOnce({ columns: ["waiting_pid", "blocking_pid", "waiting_sql", "holder_current_sql"], rows: [[3, 2, "SELECT id FROM orders FOR UPDATE", null]], affected_rows: 0, execution_time_ms: 1 });
  const row = [...host.querySelectorAll("tbody tr")].find((tr) => tr.textContent.includes("Sleep"))!;
  const button = row.querySelector<HTMLButtonElement>(`button[title="${i18n.global.t("processList.oracleLockDetails")}"]`)!;
  expect(button).toBeTruthy();
  button.click();
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain("SELECT id FROM orders FOR UPDATE"));
  expect(query).toHaveBeenCalledTimes(3);
  expect(query.mock.calls[2]![2]).toContain("w.blocking_pid = 2");
  expect(writes).not.toHaveBeenCalled();
  connection.value = { ...connection.value, driver_profile: "tidb" };
  await vi.waitFor(() => expect(host.querySelectorAll("tbody tr")).toHaveLength(4));
  expect(host.querySelector(`button[title="${i18n.global.t("processList.oracleLockDetails")}"]`)).toBeNull();
});

it("shows lock metadata permission errors instead of presenting a successful empty result", async () => {
  const { host, query } = await mountPanel();
  query.mockResolvedValueOnce({ columns: ["error"], rows: [["permission denied"]], execution_error: true, affected_rows: 0, execution_time_ms: 1 });
  host.querySelector<HTMLButtonElement>(`button[title="${i18n.global.t("processList.oracleLockDetails")}"]`)!.click();
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"] .text-destructive')?.textContent).toContain("permission denied"));
  expect(query).toHaveBeenCalledTimes(3);
});

it("discards lock details arriving from a previous connection", async () => {
  const { host, query, connection } = await mountPanel();
  const pending = Promise.withResolvers<QueryResult>();
  query.mockReturnValueOnce(pending.promise);
  host.querySelector<HTMLButtonElement>(`button[title="${i18n.global.t("processList.oracleLockDetails")}"]`)!.click();
  await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(3));
  connection.value = { ...connection.value, id: "after" };
  await nextTick();
  pending.resolve({ columns: ["blocking_pid"], rows: [[887766]], affected_rows: 0, execution_time_ms: 1 });
  await pending.promise;
  await nextTick();
  expect(document.body.textContent).not.toContain("887766");
});
