// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import { postgresListRolesSql } from "@/lib/database/databaseUserAdmin";
import { provideTabUiState } from "@/lib/tabs/tabUiState";
import DatabaseUserAdmin from "./DatabaseUserAdmin.vue";

const tableGrants = vi.hoisted(() => vi.fn());
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ ensureConnected: async () => {} }) }));
vi.mock("@/composables/useSqlHighlighter", () => ({ useSqlHighlighter: () => ({ highlight: (sql: string) => sql }) }));
vi.mock("vue-i18n", async (original) => ({ ...(await original<typeof import("vue-i18n")>()), useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/lib/backend/api", () => ({
  listDatabases: async () => [{ name: "db_a" }, { name: "db_b" }],
  listSchemas: async () => ["public"],
  listTables: async () => [{ name: "orders" }],
  executeQuery: async (_id: string, database: string, sql: string) => {
    if (database) return tableGrants(database);
    if (sql === postgresListRolesSql())
      return {
        columns: ["user", "host", "plugin"],
        rows: [
          ["reader", "ROLE", ""],
          ["writer", "ROLE", ""],
        ],
      };
    return { columns: ["line"], rows: [] };
  },
}));

const connection = { id: "pg", name: "pg", db_type: "postgres" as const, host: "localhost", port: 5432, username: "editor", password: "" };
const grants = (rows: string[][]) => ({ columns: ["schema", "table", "privilege", "grant_option"], rows });
const button = (label: string) => Array.from(document.querySelectorAll("button")).find((item) => item.textContent?.trim() === label)!;

let app: ReturnType<typeof createApp>;
afterEach(() => {
  app.unmount();
  document.body.replaceChildren();
  tableGrants.mockReset();
});

async function mountEditor(readGrants = () => Promise.resolve(grants([])), readOtherGrants?: () => Promise<ReturnType<typeof grants>>) {
  tableGrants.mockImplementation(async (database: string) => {
    if (database === "db_a") return readGrants();
    if (readOtherGrants) return readOtherGrants();
    throw new Error("CONNECT denied");
  });
  app = createApp({
    setup() {
      provideTabUiState(() => ({ snapshot: { DatabaseUserAdmin: { privilegeScope: "table" } }, update: () => {} }));
      return () => h(DatabaseUserAdmin, { connection });
    },
  });
  app.mount(document.body.appendChild(document.createElement("div")));
  await vi.waitFor(() => expect(tableGrants).toHaveBeenCalledWith("db_b"));
}

it("previews a grant on a selected PostgreSQL table even if another database denies CONNECT (#17929)", async () => {
  await mountEditor();
  button("db_a").click();
  await nextTick();
  button("userAdmin.specificTables").click();
  await nextTick();
  button("userAdmin.chooseTables").click();
  await vi.waitFor(() => expect(button("public.orders")).toBeTruthy());
  button("public.orders").click();
  await nextTick();
  expect(button("userAdmin.grant").disabled).toBe(false);
  expect(button("userAdmin.revoke").disabled).toBe(false);
  expect(document.querySelector('[role="status"][aria-label="db_b"]')?.textContent).toContain("CONNECT denied");
  button("db_b").click();
  await nextTick();
  expect(button("userAdmin.grant").disabled).toBe(true);
  expect(button("userAdmin.revoke").disabled).toBe(true);
  button("db_b").click();
  await nextTick();
  button("userAdmin.grant").click();
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"] pre')?.textContent).toContain('GRANT SELECT ON TABLE "public"."orders" TO "reader";'));
  expect(document.querySelector('[role="dialog"] pre')?.textContent).not.toContain("db_b");
});

it("preserves readable PostgreSQL grants for automatic selection and revoke previews", async () => {
  await mountEditor(async () => grants([["public", "orders", "SELECT", "NO"]]));
  expect(button("userAdmin.revoke").disabled).toBe(false);
  button("userAdmin.revoke").click();
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"] pre')?.textContent).toContain('REVOKE SELECT ON TABLE "public"."orders" FROM "reader";'));
});

it("does not carry WITH GRANT OPTION to a role with no table grants when another database denies CONNECT", async () => {
  let rows = [["public", "orders", "SELECT", "YES"]];
  await mountEditor(async () => grants(rows));
  const grantOption = () =>
    Array.from(document.querySelectorAll("label"))
      .find((label) => label.textContent?.includes("userAdmin.grantOptionHint"))
      ?.querySelector("input");
  await vi.waitFor(() => expect(grantOption()?.checked).toBe(true));

  rows = [];
  button("writerROLE").click();
  await nextTick();
  button("db_a").click();
  await vi.waitFor(() => expect(button("userAdmin.grant").disabled).toBe(false));
  expect(grantOption()?.checked).toBe(false);
  button("userAdmin.grant").click();
  await vi.waitFor(() => {
    const sql = document.querySelector('[role="dialog"] pre')?.textContent;
    expect(sql).toContain('TO "writer";');
    expect(sql).not.toContain("WITH GRANT OPTION");
  });
});

it("waits for both databases before restoring grants when the new user dialog refreshes the list", async () => {
  let finish!: (result: ReturnType<typeof grants>) => void;
  const pending = new Promise<ReturnType<typeof grants>>((resolve) => (finish = resolve));
  await mountEditor(
    async () => grants([["public", "orders", "SELECT", "NO"]]),
    () => pending,
  );
  button("userAdmin.newUser").click();
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain("db_b"));
  button("dangerDialog.cancel").click();
  await nextTick();
  expect(button("userAdmin.revoke").disabled).toBe(true);

  finish(grants([["public", "invoices", "SELECT", "NO"]]));
  await vi.waitFor(() => expect(button("userAdmin.revoke").disabled).toBe(false));
  button("userAdmin.revoke").click();
  await vi.waitFor(() => {
    const sql = document.querySelector('[role="dialog"] pre')?.textContent;
    expect(sql).toContain('REVOKE SELECT ON TABLE "public"."orders" FROM "reader";');
    expect(sql).toContain('REVOKE SELECT ON TABLE "public"."invoices" FROM "reader";');
  });
});

it("does not apply a late grant read to the next role, or treat an incomplete read as no grants", async () => {
  let finish!: (result: ReturnType<typeof grants>) => void;
  const pending = new Promise<ReturnType<typeof grants>>((resolve) => (finish = resolve));
  await mountEditor(() => pending);
  button("db_a").click();
  await nextTick();
  expect(button("userAdmin.grant").disabled).toBe(true);
  tableGrants.mockResolvedValue({ ...grants([]), truncated: true });
  button("writerROLE").click();
  await vi.waitFor(() => expect(document.querySelector('[role="status"][aria-label="db_a"]')).toBeTruthy());
  finish(grants([["public", "orders", "SELECT", "NO"]]));
  await nextTick();
  button("db_a").click();
  await nextTick();
  expect(button("userAdmin.grant").disabled).toBe(true);
  expect(button("userAdmin.revoke").disabled).toBe(true);
});
