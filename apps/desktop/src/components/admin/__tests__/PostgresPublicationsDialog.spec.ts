// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import { supportsPostgresPublications } from "@/lib/table/tableStructureCapabilities";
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

it.each([
  ["add", 'ALTER PUBLICATION "other" ADD TABLE ONLY "A""B"."Bill\'s";'],
  ["drop", 'DROP PUBLICATION "pub""demo";'],
  ["rename", 'ALTER PUBLICATION "pub""demo" RENAME TO "renamed";'],
])("opens a new tab for %s while keeping the read query as the only execution", async (action, sql) => {
  const { query, read } = await mount();
  await vi.waitFor(() => expect(document.querySelector("[data-publication-name]")).toBeTruthy());
  const input = document.querySelector<HTMLInputElement>("[data-publication-name]")!;
  input.value = "renamed";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  document.querySelector<HTMLButtonElement>(`[data-publication-${action}]`)!.click();
  expect(query.tabs.at(-1)?.sql).toBe(sql);
  expect(read).toHaveBeenCalledOnce();
});

it("never offers DDL for a read-only connection", async () => {
  const { query } = await mount(true);
  await vi.waitFor(() => expect(document.querySelectorAll("[data-publication]")).toHaveLength(3));
  expect(document.querySelector("[data-publication-create], [data-publication] button")).toBeNull();
  expect(query.tabs).toHaveLength(0);
});

it("does not offer a stale action when the target is gone or changed", async () => {
  const { store, query } = await mount();
  await vi.waitFor(() => expect(document.querySelector("[data-publication-drop]")).toBeTruthy());
  const drop = document.querySelector<HTMLButtonElement>("[data-publication-drop]")!;
  store.connections[0]!.read_only = true;
  drop.click();
  expect(query.tabs).toHaveLength(0);
});

it("preserves the metadata error and does not offer a fallback", async () => {
  await mount(false, Promise.resolve({ ...result, rows: [["no permission"]], execution_error: true }));
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain("no permission"));
  expect(document.querySelector("[data-publication-create], [data-publication] button")).toBeNull();
});

it("rejects an overlong UTF-8 identifier and keeps multi-table publications out of whole-publication actions", async () => {
  await mount(false, Promise.resolve({ ...result, rows: [["shared", "TABLE", "INSERT", 0]] }));
  await vi.waitFor(() => expect(document.querySelector("[data-publication-name]")).toBeTruthy());
  const input = document.querySelector<HTMLInputElement>("[data-publication-name]")!;
  input.value = "群".repeat(22);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  expect(document.querySelector<HTMLButtonElement>("[data-publication-create]")!.disabled).toBe(true);
  expect(document.querySelector("[data-publication] button")).toBeNull();
});

it("ignores a metadata response delivered after closing", async () => {
  const pending = Promise.withResolvers<QueryResult>();
  const { open, query } = await mount(false, pending.promise);
  open.value = false;
  await nextTick();
  pending.resolve(result);
  await pending.promise;
  await nextTick();
  expect(document.querySelector("[data-publication]")).toBeNull();
  expect(query.tabs).toHaveLength(0);
});

it.each([
  [undefined, undefined, false],
  ["postgres", "unknown", false],
  ["postgres", "PostgreSQL 14.18 on x86_64", false],
  ["polardb-postgres", "14.9", false],
  ["polardb-postgres", "PostgreSQL 15.7", true],
  ["opentenbase", "PostgreSQL 15.7", false],
  ["postgres", "15", true],
  [undefined, "PostgreSQL 16.16 on aarch64", true],
] as const)("checks the profile %s and version %s before requesting publications", (profile, version, supported) => {
  expect(supportsPostgresPublications("postgres", profile, version)).toBe(supported);
});

it("explains when the current table is not eligible and offers no draft", async () => {
  await mount(false, Promise.resolve({ ...result, rows: [] }));
  await vi.waitFor(() => expect(document.body.textContent).toContain(i18n.global.t("grid.postgresPublicationUnavailable")));
  expect(document.querySelector("[data-publication-create]")).toBeNull();
});

it("allows an eligible table in a database without publications", async () => {
  await mount(false, Promise.resolve({ ...result, rows: [[null, "", "", 0]] }));
  await vi.waitFor(() => expect(document.querySelector("[data-publication-create]")).toBeTruthy());
  expect(document.body.textContent).toContain(i18n.global.t("common.noResults"));
  expect(document.body.textContent).not.toContain(i18n.global.t("grid.postgresPublicationUnavailable"));
});
