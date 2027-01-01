// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import type { QueryResult } from "@/types/database";
import PostgresPublicationsDialog from "../PostgresPublicationsDialog.vue";

const result: QueryResult = {
  columns: ["publication", "scope", "changes", "single_table"],
  rows: [
    ['pub"demo', "TABLE", "INSERT, UPDATE", 1],
    ["all", "ALL TABLES", "INSERT, UPDATE, DELETE", 0],
    ["other", "", "INSERT", 0],
  ],
  affected_rows: 0,
  execution_time_ms: 1,
};

async function mount(readOnly = false, response = Promise.resolve(result)) {
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  const query = useQueryStore(pinia);
  store.connections = [{ id: "pg", name: "pg", db_type: "postgres", read_only: readOnly, host: "localhost", port: 5432, username: "", password: "" }];
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  const read = vi.spyOn(api, "executeQuery").mockReturnValue(response);
  const open = ref(true);
  const app = createApp(() => h(PostgresPublicationsDialog, { open: open.value, "onUpdate:open": (value: boolean) => (open.value = value), connection: store.connections[0]!, database: "sales", schema: 'A"B', table: "Bill's" }));
  app.use(pinia).use(i18n).mount(document.createElement("div"));
  onTestFinished(() => {
    app.unmount();
    vi.restoreAllMocks();
  });
  await nextTick();
  return { query, read, open, store };
}

it("loads publication metadata only and opens a quoted draft without executing DDL", async () => {
  const { read, query } = await mount();
  await vi.waitFor(() => expect(document.querySelectorAll("[data-publication]")).toHaveLength(3));
  expect(read.mock.calls[0]!.slice(0, 2)).toEqual(["pg", "sales"]);
  const sql = read.mock.calls[0]![2];
  expect(sql).toContain("pg_catalog.pg_publication");
  expect(sql).toContain("E'Bill''s'");
  expect(sql).not.toMatch(/pg_subscription|conninfo/);
  const input = document.querySelector<HTMLInputElement>("[data-publication-name]")!;
  input.value = 'pub"selected';
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  document.querySelector<HTMLButtonElement>("[data-publication-create]")!.click();
  expect(query.tabs.at(-1)).toMatchObject({ connectionId: "pg", database: "sales", schema: 'A"B', sql: 'CREATE PUBLICATION "pub""selected" FOR TABLE ONLY "A""B"."Bill\'s";' });
  expect(read).toHaveBeenCalledOnce();
});

it("keeps all-tables publications read-only, even with a table in view", async () => {
  const { query } = await mount();
  await vi.waitFor(() => expect(document.querySelectorAll("[data-publication]")).toHaveLength(3));
  const all = document.querySelectorAll("[data-publication]")[1]!;
  expect(all.textContent).toContain("ALL TABLES");
  expect(all.querySelector("button")).toBeNull();
  expect(query.tabs).toHaveLength(0);
});
