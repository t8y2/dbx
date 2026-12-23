// @vitest-environment happy-dom
import { createApp, h, nextTick, ref, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TreeNode } from "@/types/database";
import type { SqlServerLoginMapping, SqlServerSecurable, SqlServerSecurables, SqlServerSecurityDetail } from "@/types/sqlServerSecurity";

const api = vi.hoisted(() => ({ getSqlServerSecurityDetail: vi.fn(), listSqlServerSecurityPermissions: vi.fn(), listSqlServerLoginMappings: vi.fn() }));
vi.mock("@/lib/backend/api", () => api);
vi.mock("vue-i18n", async (original) => {
  const { ref: makeRef } = await import("vue");
  const t = (key: string, values?: object) => (values ? `${key} ${JSON.stringify(values)}` : key);
  return { ...(await original<typeof import("vue-i18n")>()), useI18n: () => ({ t, locale: makeRef("zh-CN") }) };
});
vi.mock("@/components/ui/dialog", async () => {
  const { h: render } = await import("vue");
  const slot = (_props: unknown, { slots }: { slots: { default?: () => unknown } }) => render("div", slots.default?.() as never);
  const Dialog = (props: { open: boolean }, { slots }: { slots: { default?: () => unknown } }) => (props.open ? render("div", slots.default?.() as never) : null);
  Dialog.props = ["open"];
  return { Dialog, DialogContent: slot, DialogFooter: slot, DialogHeader: slot, DialogTitle: slot };
});

import SqlServerSecurityPropertiesDialog from "../SqlServerSecurityPropertiesDialog.vue";

let app: App | undefined;
let root: HTMLElement;
const onScript = vi.fn();

async function flush() {
  for (let index = 0; index < 8; index++) await Promise.resolve();
  await nextTick();
}

async function open(node: Partial<TreeNode>) {
  root = document.createElement("div");
  document.body.append(root);
  const dialog = ref();
  const target = { id: "n", type: "sqlserver-security-item", connectionId: "c", label: "x", ...node } as TreeNode;
  app = createApp({ render: () => h(SqlServerSecurityPropertiesDialog, { ref: dialog, node: target, connection: { id: "c", name: "local" } as never, onScript }) });
  app.mount(root);
  await dialog.value.show();
  await flush();
}

const element = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
const texts = (selector: string) => [...root.querySelectorAll(selector)].map((node) => node.textContent!.trim());
const pageIds = () => [...root.querySelectorAll<HTMLElement>("[data-page]")].map((node) => node.dataset.page);
const rowsOf = (table: string) => [...root.querySelectorAll<HTMLElement>(`[data-table="${table}"] tbody tr`)];
const detail = (value: Partial<SqlServerSecurityDetail>) => api.getSqlServerSecurityDetail.mockResolvedValue({ kind: "users", name: "x", properties: [], members: null, member_of: null, owned_schemas: null, ddl: "CREATE X;", ...value });
const securable = (value: Partial<SqlServerSecurable>): SqlServerSecurable => ({ class: 1, id: 1, class_desc: "OBJECT_OR_COLUMN", schema: "sales", name: "orders", type_desc: "USER_TABLE", permissions: [{ permission: "SELECT", grantor: "dbo", state: "grant" }], ...value });
const permissions = (value: Partial<SqlServerSecurables>): SqlServerSecurables => ({ items: [], truncated: false, limited: false, ddl: "", ...value });

const USER: Partial<TreeNode> = { label: "alice", database: "app", sqlServerSecurityKind: "users" };

describe("SqlServerSecurityPropertiesDialog", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.listSqlServerSecurityPermissions.mockResolvedValue(permissions({}));
    api.listSqlServerLoginMappings.mockResolvedValue({ items: [], limited: false });
  });
  afterEach(() => {
    app?.unmount();
    root.remove();
    vi.useRealTimers();
  });

  it("shows a user on four pages without any way to change it", async () => {
    detail({ name: "alice", properties: [{ key: "default_schema", value: "sales" }], member_of: ["db_datareader"], owned_schemas: ["sales"] });
    await open(USER);
    expect(pageIds()).toEqual(["general", "ownedSchemas", "memberOf", "securables"]);
    expect(element('[data-property="default_schema"]').textContent).toBe("sales");
    expect(element('[data-list="ownedSchemas"]').textContent).toContain("sales");
    expect(element('[data-list="memberOf"]').textContent).toContain("db_datareader");
    expect(root.querySelector('[data-action="submit"]')).toBeNull();
    expect(api.listSqlServerLoginMappings).not.toHaveBeenCalled();
  });

  it("offers the matching pages for the other kinds", async () => {
    const expected = {
      database_roles: ["general", "ownedSchemas", "members", "memberOf", "securables"],
      application_roles: ["general", "ownedSchemas", "securables"],
      server_roles: ["general", "members", "memberOf"],
      schemas: [],
      credentials: [],
    } as const;
    for (const [kind, pages] of Object.entries(expected)) {
      detail({ kind: kind as never });
      await open({ sqlServerSecurityKind: kind as never, database: "app" });
      expect(pageIds(), kind).toEqual(pages);
      app!.unmount();
      root.remove();
    }
  });

  it("explains that public has implicit members", async () => {
    detail({ kind: "server_roles", name: "public", members: [] });
    await open({ label: "public", sqlServerSecurityKind: "server_roles" });
    expect(element('[data-list="members"]').textContent).toContain("sqlServerSecurity.publicMembers");
  });

  it("lists the permissions of the selected securable", async () => {
    detail({ name: "alice" });
    const items = [
      securable({}),
      securable({
        id: 2,
        name: "prices",
        permissions: [
          { permission: "UPDATE", column: "amount", grantor: "lead", state: "deny" },
          { permission: "EXECUTE", grantor: "dbo", state: "grant_with_grant_option" },
          { permission: "SELECT", column: "cost", grantor: "dbo", state: "revoke" },
        ],
      }),
    ];
    api.listSqlServerSecurityPermissions.mockResolvedValue(permissions({ items, truncated: true, limited: true }));
    await open(USER);
    expect(api.listSqlServerSecurityPermissions).toHaveBeenCalledWith("c", "users", "alice", "app", undefined);
    expect(rowsOf("securables").map((row) => row.textContent)).toEqual(["salesorders表", "salesprices表"]);
    expect(rowsOf("permissions")).toHaveLength(1);
    expect(rowsOf("permissions")[0]!.textContent).toContain("选择");
    expect(element("[data-truncated]").textContent).toContain('"count":2');
    expect(element("[data-notice]").textContent).toBe("sqlServerSecurity.notices.limited");

    rowsOf("securables")[1]!.click();
    await nextTick();
    const [denied, delegated, revoked] = rowsOf("permissions");
    const set = (row: HTMLElement) => [...row.querySelectorAll<HTMLElement>('[data-set="true"]')].map((cell) => cell.dataset.state);
    expect(denied!.textContent).toContain("amount");
    expect(denied!.textContent).toContain("lead");
    expect(set(denied!)).toEqual(["deny"]);
    expect(set(delegated!)).toEqual(["grant", "withGrant"]);
    expect(revoked!.textContent).toContain("sqlServerSecurity.securables.revoked");
  });

  it("searches on the server and ignores an answer that arrives late", async () => {
    detail({ name: "alice" });
    await open(USER);
    vi.useFakeTimers();
    let finishFirst: (value: SqlServerSecurables) => void = () => {};
    api.listSqlServerSecurityPermissions.mockImplementationOnce(() => new Promise((resolve) => (finishFirst = resolve)));
    api.listSqlServerSecurityPermissions.mockResolvedValueOnce(permissions({ items: [securable({ name: "second" })] }));
    const input = element<HTMLInputElement>('[data-field="securable-search"]');
    for (const value of ["o", "or"]) {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await nextTick();
      await vi.advanceTimersByTimeAsync(400);
    }
    finishFirst(permissions({ items: [securable({ name: "first" })] }));
    await flush();
    expect(api.listSqlServerSecurityPermissions).toHaveBeenLastCalledWith("c", "users", "alice", "app", "or");
    expect(rowsOf("securables").map((row) => row.textContent)).toEqual(["salessecond表"]);
  });

  it("scripts the whole principal, not the current search, once permissions are read", async () => {
    detail({ name: "alice", ddl: "CREATE USER [alice];" });
    let finish: (value: SqlServerSecurables) => void = () => {};
    api.listSqlServerSecurityPermissions.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    await open(USER);
    expect(element<HTMLButtonElement>('[data-action="script"]').disabled).toBe(true);
    finish(permissions({ ddl: "GRANT CONNECT TO [alice];" }));
    await flush();
    api.listSqlServerSecurityPermissions.mockResolvedValueOnce(permissions({ ddl: "" }));
    const input = element<HTMLInputElement>('[data-field="securable-search"]');
    input.value = "nothing";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
    element('[data-action="script"]').click();
    await flush();
    expect(onScript).toHaveBeenCalledWith("CREATE USER [alice];\n\nGRANT CONNECT TO [alice];\n", expect.stringContaining("alice"));
    expect(root.querySelector("[data-page]")).toBeNull();
  });

  it("shows the mappings, server roles and status of a login", async () => {
    detail({
      kind: "logins",
      name: "app_login",
      member_of: ["dbcreator"],
      properties: [
        { key: "type", value: "SQL_LOGIN" },
        { key: "disabled", value: true },
        { key: "connect_denied", value: false },
      ],
    });
    const items: SqlServerLoginMapping[] = [
      { database: "archive", status: "offline", roles: [] },
      { database: "broken", status: "failed", error: "not supported", roles: [] },
      { database: "master", status: "unmapped", roles: [] },
      { database: "shop", status: "mapped", user: "shop_user", default_schema: "sales", roles: ["db_owner"] },
    ];
    api.listSqlServerLoginMappings.mockResolvedValue({ items, limited: false });
    await open({ label: "app_login", sqlServerSecurityKind: "logins" });
    expect(pageIds()).toEqual(["general", "memberOf", "mappings", "status"]);
    expect(api.listSqlServerLoginMappings).toHaveBeenCalledWith("c", "app_login");
    expect(api.listSqlServerSecurityPermissions).not.toHaveBeenCalled();
    expect(rowsOf("mappings").map((row) => row.dataset.status)).toEqual(["mapped", "offline", "failed", "unmapped"]);
    expect(rowsOf("mappings")[0]!.textContent).toContain("shop_user");
    expect(rowsOf("mappings")[2]!.textContent).toContain("not supported");
    expect(element("[data-mapping-roles]").textContent).toContain("db_owner");
    expect(texts('[data-property="disabled"]')).toEqual(["sqlServerSecurity.properties.disabled"]);
    expect(texts('[data-property="connect_denied"]')).toEqual(["sqlServerSecurity.securables.grant"]);
    rowsOf("mappings")[3]!.click();
    await nextTick();
    expect(root.querySelector("[data-mapping-roles]")).toBeNull();
  });

  it("shows a failed request and offers no script", async () => {
    api.getSqlServerSecurityDetail.mockRejectedValue(new Error("no longer exists"));
    await open(USER);
    expect(element('[role="alert"]').textContent).toBe("no longer exists");
    expect(element<HTMLButtonElement>('[data-action="script"]').disabled).toBe(true);
    expect(api.listSqlServerSecurityPermissions).not.toHaveBeenCalled();
  });

  it("keeps the properties and marks the script when only the permissions fail", async () => {
    detail({ name: "alice" });
    api.listSqlServerSecurityPermissions.mockRejectedValue(new Error("busy"));
    await open(USER);
    expect(element('[data-property="name"]').textContent).toBe("alice");
    expect(root.textContent).toContain("busy");
    element('[data-action="script"]').click();
    expect(onScript.mock.calls[0]![0]).toContain("could not be read");
  });
});
